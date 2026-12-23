import { withProject } from '@alpi/db'
import {
  CompiledQuery,
  type KyselyPlugin,
  PostgresQueryCompiler,
  type RootOperationNode,
  sql,
} from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../app.ts'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'

// Защита от возврата медленных запросов менеджера (тикет crm-build/24) на настоящем PostgreSQL.
//
// Правило видимости контактов когда-то перебирало для каждого контакта все сделки менеджера: на
// тысячах записей незаметно, на 220 тысячах сделок список не отвечал. Время от машины зависит,
// поэтому тест считает не секунды, а строки: каждую команду SQL экрана он повторяет через EXPLAIN
// ANALYZE и складывает строки, прочитанные всеми узлами плана. Их должно быть не больше, чем
// несколько проходов по данным проекта; перебор «контакты × сделки» превышает предел в десятки раз.

const CONTACTS = 3_000
const DEALS = 4_000
const PARTICIPANTS = 1_000
const TASKS = 3_000
/** Предел прочитанных строк одного запроса: четыре прохода по всем записям проекта. */
const MAX_ROWS = 4 * (CONTACTS + DEALS + PARTICIPANTS + TASKS)

interface PlanNode {
  'Actual Rows': number
  'Actual Loops': number
  'Rows Removed by Filter'?: number
  'Rows Removed by Join Filter'?: number
  'Rows Removed by Index Recheck'?: number
  Plans?: PlanNode[]
}

/** Строки, прочитанные узлом плана и всеми под ним (числа узла — на один проход). */
const rowsRead = (node: PlanNode): number =>
  node['Actual Loops'] *
    (node['Actual Rows'] +
      (node['Rows Removed by Filter'] ?? 0) +
      (node['Rows Removed by Join Filter'] ?? 0) +
      (node['Rows Removed by Index Recheck'] ?? 0)) +
  (node.Plans ?? []).reduce((sum, child) => sum + rowsRead(child), 0)

describe('запросы менеджера не растут как «контакты × сделки»', () => {
  let h: ApiHarness
  let manager: SignedInUser
  let projectId: string
  let pipelineId: string
  let stageId: string
  let dealId: string
  let app: ReturnType<typeof createApp>
  /** Команды SQL последнего запроса к API. */
  let commands: { sql: string; parameters: readonly unknown[] }[] = []

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_read_volume')
    const admin = await h.signIn('owner')
    manager = await h.signIn()
    const other = await h.signIn()
    projectId = (await h.createProject(admin, 'Обсяг')).id
    await h.addMember(projectId, manager.id, 'manager')
    await h.addMember(projectId, other.id, 'manager')
    const insert = async (query: ReturnType<typeof sql<{ id: string }>>) =>
      (await query.execute(h.owner)).rows[0]?.id as string
    pipelineId = await insert(sql`
      insert into pipeline (project_id, code, name, position)
      values (${projectId}, 'volume', 'Воронка', 50) returning id`)
    stageId = await insert(sql`
      insert into stage (project_id, pipeline_id, name, position)
      values (${projectId}, ${pipelineId}, 'Новий', 1) returning id`)
    const typeId = await insert(sql`
      insert into task_type (project_id, name, icon, sort)
      values (${projectId}, 'Дзвінок (обсяг)', 'call', 100) returning id`)
    await h.owner.transaction().execute(async (trx) => {
      // События и проверки при вставке не нужны: проверяется чтение.
      await sql`set local session_replication_role = replica`.execute(trx)
      await sql`
        insert into contact (project_id, first_name, last_name, created_at, created_by)
        select ${projectId}, (array['Олена', 'Іван', 'Марія', 'Петро'])[1 + n % 4],
          (array['Коваленко', 'Бойко', 'Ткачук', 'Шевченко', 'Мельник'])[1 + n % 5] || ' ' || n,
          now() - n * interval '1 minute', ${other.id}
        from generate_series(1, ${CONTACTS}::int) n`.execute(trx)
      // Телефон — один на двоих, и эти пары уже найдены ночным поиском дублей.
      await sql`
        insert into contact_phone (project_id, contact_id, phone, is_primary)
        select ${projectId}, id, '+38050' || lpad((n / 2)::text, 7, '0'), true
        from (select id, row_number() over (order by created_at) as n from contact
          where project_id = ${projectId}) people
      `.execute(trx)
      await sql`
        insert into duplicate_pair (project_id, entity_type, a_id, b_id, reason)
        select ${projectId}, 'contact', a.contact_id, b.contact_id, 'phone'
        from contact_phone a join contact_phone b using (project_id, phone)
        where project_id = ${projectId} and a.contact_id < b.contact_id
      `.execute(trx)
      // Сделки по кругу контактов: 40 % — менеджера, 10 % — общей очереди, остальные — чужие.
      await sql`
        with people as (
          select id, row_number() over (order by created_at) as n from contact
          where project_id = ${projectId}
        )
        insert into deal (project_id, title, pipeline_id, stage_id, status, won_at, amount, owner_id,
          primary_contact_id, stage_changed_at, created_at)
        select ${projectId}, 'Угода ' || g, ${pipelineId}, ${stageId},
          case when g <= 1500 then 'open' else 'won' end, case when g > 1500 then now() end, 0,
          case when g % 10 < 4 then ${manager.id} when g % 10 < 9 then ${other.id} end,
          people.id, now() - g * interval '1 minute', now() - g * interval '1 minute'
        from generate_series(1, ${DEALS}::int) g join people on people.n = 1 + g % ${CONTACTS}::int
      `.execute(trx)
      await sql`
        with deals as (
          select id, row_number() over (order by created_at) as n from deal
          where project_id = ${projectId}
        ), people as (
          select id, row_number() over (order by created_at desc) as n from contact
          where project_id = ${projectId}
        )
        insert into deal_participant (project_id, deal_id, contact_id)
        select ${projectId}, deals.id, people.id from deals join people using (n)
        where n <= ${PARTICIPANTS}::int
      `.execute(trx)
      await sql`
        with deals as (
          select id, primary_contact_id, row_number() over (order by created_at) as n from deal
          where project_id = ${projectId}
        ), added as (
          insert into task (project_id, type_id, subject, start_date, end_date, owner_id, created_by,
            deal_id, done_at)
          select ${projectId}, ${typeId}, 'Задача ' || n, date '2026-12-01' + (n % 30)::int,
            date '2026-12-01' + (n % 30)::int, ${manager.id}, ${manager.id}, id,
            case when n % 3 = 0 then now() end
          from deals where n <= ${TASKS}::int
          returning id, deal_id
        )
        insert into task_contact (project_id, task_id, contact_id)
        select ${projectId}, added.id, deals.primary_contact_id
        from added join deals on deals.id = added.deal_id
      `.execute(trx)
    })
    // Статистика, как у живой базы: без неё план выбирается наугад.
    await sql`vacuum analyze`.execute(h.owner)
    dealId = await insert(sql`
      select id from deal where project_id = ${projectId} and owner_id = ${manager.id} limit 1`)

    const compiler = new PostgresQueryCompiler()
    // transformQuery видит и подзапросы, а transformResult — только выполненную команду целиком.
    const compiled = new Map<string, { sql: string; parameters: readonly unknown[] }>()
    const record: KyselyPlugin = {
      transformQuery({ node, queryId }): RootOperationNode {
        const { sql: text, parameters } = compiler.compileQuery(node, queryId)
        compiled.set(queryId.queryId, { sql: text, parameters })
        return node
      },
      async transformResult({ queryId, result }) {
        const command = compiled.get(queryId.queryId)
        if (command) commands.push(command)
        return result
      },
    }
    app = createApp({ auth: h.auth, db: h.appDb.withPlugin(record) })
  }, 120_000)

  afterAll(async () => {
    await h?.stop()
  })

  /** Запрос менеджера к API и строки, прочитанные самой тяжёлой его командой. */
  async function heaviest(path: string): Promise<{ rows: number; text: string; body: unknown }> {
    commands = []
    const res = await manager.call(app, 'GET', path, { project: projectId })
    const body: unknown = await res.json()
    expect(res.status, JSON.stringify(body)).toBe(200)
    const asked = commands.filter(({ sql: text }) => /^\s*(select|with)\b.*\bfrom\b/is.test(text))
    expect(asked.length).toBeGreaterThan(0)
    let worst = { rows: 0, text: '' }
    await withProject(h.appDb, projectId, async (trx) => {
      for (const { sql: text, parameters } of asked) {
        const { rows } = await trx.executeQuery<{ 'QUERY PLAN': { Plan: PlanNode }[] }>(
          CompiledQuery.raw(`explain (analyze, format json) ${text}`, [...parameters]),
        )
        const plan = rows[0]?.['QUERY PLAN'][0]?.Plan
        if (!plan) throw new Error('нет плана')
        const read = rowsRead(plan)
        if (read > worst.rows) worst = { rows: read, text }
      }
    })
    return { ...worst, body }
  }

  const filter = (condition: unknown) => encodeURIComponent(JSON.stringify({ and: [condition] }))
  const byName = filter({ field: 'contact.name', op: 'contains', value: 'Ковал' })
  const deals = '/v1/deals?status=any&archived=any&limit=50'
  const REQUESTS: Record<string, () => string> = {
    'контакты: страница': () => '/v1/contacts/list?sort=createdAt:desc&limit=50',
    'контакты: по имени': () => '/v1/contacts/list?sort=name:asc&limit=50',
    'контакты: фильтр по имени': () =>
      `/v1/contacts/list?filter=${filter({ field: 'name', op: 'contains', value: 'Ковал' })}`,
    'контакты: счётчик': () => '/v1/contacts/count',
    'канбан: колонка': () => `/v1/deals?view=kanban&pipeline=${pipelineId}&stage=${stageId}`,
    'сделки: страница': () => deals,
    'сделки: сортировка по контакту': () => `${deals}&sort=contact:asc`,
    'сделки: фильтр по контакту': () => `${deals}&filter=${byName}`,
    'сделки: счётчик с фильтром по контакту': () =>
      `/v1/deals/count?status=any&archived=any&filter=${byName}`,
    'сделки: итоги с фильтром по контакту': () =>
      `/v1/deals/totals?status=any&archived=any&filter=${byName}`,
    'задачи: страница с названиями': () => '/v1/tasks?done=false&limit=200&include=names',
    'задачи: с выполненными': () => '/v1/tasks?done=all&limit=200',
    'поиск: частая фамилия': () => `/v1/search?q=${encodeURIComponent('Коваленко')}`,
    'поиск: фамилия с опечаткой': () => `/v1/search?q=${encodeURIComponent('Ковалнко')}`,
    'поиск: две буквы': () => `/v1/search?q=${encodeURIComponent('ко')}`,
    'поиск: часть телефона': () => '/v1/search?q=0500000',
    'дубли: счётчик': () => '/v1/duplicates/count',
    'дубли: страница': () => '/v1/duplicates?type=contact',
    'карточка: лента сделки': () => `/v1/deals/${dealId}/timeline`,
  }

  for (const [name, path] of Object.entries(REQUESTS)) {
    it(name, async () => {
      const { rows, text } = await heaviest(path())
      expect(rows, text).toBeLessThan(MAX_ROWS)
    })
  }

  it('проверка не пустая: менеджер видит часть контактов, а не все и не ноль', async () => {
    const { body } = await heaviest('/v1/contacts/count')
    const { count } = body as { count: number }
    expect(count).toBeGreaterThan(CONTACTS / 4)
    expect(count).toBeLessThan(CONTACTS)
  })
})
