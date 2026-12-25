import { withProject } from '@alpi/db'
import { fullPermissions } from '@alpi/shared'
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
import { createRole } from '../testing/api-key.ts'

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
const ORGANIZATIONS = 600
/** Предел прочитанных строк одного запроса: четыре прохода по всем записям проекта. */
const MAX_ROWS = 4 * (CONTACTS + DEALS + PARTICIPANTS + TASKS)
/** Предел запроса с двумя условиями по связанным записям: каждое — ещё один такой проход. */
const MAX_PAIR_ROWS = 2 * MAX_ROWS

interface PlanNode {
  'Actual Rows': number
  'Actual Loops': number
  'Rows Removed by Filter'?: number
  'Rows Removed by Join Filter'?: number
  'Rows Removed by Index Recheck'?: number
  'Shared Hit Blocks': number
  'Shared Read Blocks': number
  Plans?: PlanNode[]
}

/** Страницы базы, прочитанные узлом плана и всеми под ним (у верхнего узла — весь запрос). */
const pagesRead = (node: PlanNode): number => node['Shared Hit Blocks'] + node['Shared Read Blocks']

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
  /** Владелец проекта: у него есть право выгрузки. */
  let admin: SignedInUser
  let manager: SignedInUser
  /** Тимлид: в его команде — менеджер. */
  let lead: SignedInUser
  /** Все сделки, но только свои контакты: у почти каждой сделки контакт проверяется отдельно. */
  let mixed: SignedInUser
  let projectId: string
  let pipelineId: string
  let stageId: string
  let dealId: string
  let app: ReturnType<typeof createApp>
  /** Команды SQL последнего запроса к API. */
  let commands: { sql: string; parameters: readonly unknown[] }[] = []

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_read_volume')
    admin = await h.signIn('owner')
    manager = await h.signIn()
    const other = await h.signIn()
    projectId = (await h.createProject(admin, 'Обсяг')).id
    await h.addMember(projectId, manager.id, 'manager')
    await h.addMember(projectId, other.id, 'manager')
    lead = await h.signIn()
    await h.addMember(projectId, lead.id, 'teamlead')
    mixed = await h.signIn()
    await h.addMember(projectId, mixed.id)
    const permissions = fullPermissions()
    permissions.scopes.contacts.read = 'own'
    await h.owner
      .updateTable('project_member')
      .set({ role_id: await createRole(h, projectId, permissions) })
      .where('project_id', '=', projectId)
      .where('user_id', '=', mixed.id)
      .execute()
    await h.owner.transaction().execute(async (trx) => {
      const team = await trx
        .insertInto('team')
        .values({ project_id: projectId, name: 'Команда', lead_user_id: lead.id })
        .returning('id')
        .executeTakeFirstOrThrow()
      await trx
        .insertInto('team_member')
        .values(
          [lead.id, manager.id].map((userId) => ({
            project_id: projectId,
            team_id: team.id,
            user_id: userId,
          })),
        )
        .execute()
    })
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
        insert into contact_phone (project_id, contact_id, phone, phone_key, is_primary)
        select ${projectId}, id, phone, phone, true
        from (select id, '+38050' || lpad((n / 2)::text, 7, '0') as phone from (select id, row_number() over (order by created_at) as n from contact
          where project_id = ${projectId}) numbered) people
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
      // Организации — у людей, сделок и задач; метка — у каждой третьей сделки.
      await sql`
        insert into organization (project_id, name)
        select ${projectId}, (array['ТОВ', 'ФОП'])[1 + n % 2] || ' ' || n
        from generate_series(1, ${ORGANIZATIONS}::int) n`.execute(trx)
      for (const table of ['contact', 'deal', 'task']) {
        await sql`
          with rows as (
            select id, row_number() over (order by id) as n from ${sql.table(table)}
            where project_id = ${projectId}
          ), companies as (
            select id, row_number() over (order by id) as n from organization
            where project_id = ${projectId}
          )
          update ${sql.table(table)} as t set organization_id = companies.id
          from rows join companies on companies.n = 1 + rows.n % ${ORGANIZATIONS}::int
          where t.id = rows.id and rows.n % 4 > 0
        `.execute(trx)
      }
      await sql`
        with label as (
          insert into deal_label (project_id, name, color) values (${projectId}, 'VIP', 'red')
          returning id
        )
        insert into deal_label_link (project_id, deal_id, label_id, created_by)
        select ${projectId}, deal.id, label.id, ${manager.id}
        from label, (select id, row_number() over (order by id) as n from deal
          where project_id = ${projectId}) deal
        where n % 3 = 0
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

  /** Запрос человека к API и строки (страницы — `pages`), прочитанные самой тяжёлой его командой. */
  async function heaviest(
    path: string,
    person = manager,
  ): Promise<{ rows: number; pages: number; text: string; body: unknown }> {
    commands = []
    const res = await person.call(app, 'GET', path, { project: projectId })
    const body: unknown = await res.json()
    expect(res.status, JSON.stringify(body)).toBe(200)
    const asked = commands.filter(({ sql: text }) => /^\s*(select|with)\b.*\bfrom\b/is.test(text))
    expect(asked.length).toBeGreaterThan(0)
    let worst = { rows: 0, text: '' }
    let pages = 0
    await withProject(h.appDb, projectId, async (trx) => {
      for (const { sql: text, parameters } of asked) {
        const { rows } = await trx.executeQuery<{ 'QUERY PLAN': { Plan: PlanNode }[] }>(
          CompiledQuery.raw(`explain (analyze, buffers, format json) ${text}`, [...parameters]),
        )
        const plan = rows[0]?.['QUERY PLAN'][0]?.Plan
        if (!plan) throw new Error('нет плана')
        pages = Math.max(pages, pagesRead(plan))
        const read = rowsRead(plan)
        if (read > worst.rows) worst = { rows: read, text }
      }
    })
    return { ...worst, pages, body }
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

  // Условия по связанным записям парами: по одному они быстры, а план пары база выбирает заново.
  // Три условия «имя человека» АБО другое не отвечали за 10 секунд: сколько людей найдёт
  // «містить …», база не знает и перебирала все пары «связь задачи — человек».
  const PERSON = [
    { field: 'contact.name', op: 'contains', value: 'Ковал' },
    { field: 'contact.createdAt', op: 'gte', value: '2020-01-01T00:00:00.000Z' },
  ]
  const DEAL = [
    { field: 'deal.title', op: 'contains', value: 'Угода 1' },
    { field: 'deal.labels', op: 'not_empty' },
    { field: 'deal.status', op: 'eq', value: 'won' },
  ]
  const COMPANY = { field: 'organization.name', op: 'contains', value: 'ТОВ' }
  const TASK = [
    { field: 'task.subject', op: 'contains', value: 'Задача 1' },
    { field: 'task.done', op: 'eq', value: false },
  ]
  /** Те же условия по полям самой строки списка: без префикса связанной записи. */
  const ownFields = (conditions: { field: string }[]) =>
    conditions.map((c) => ({ ...c, field: c.field.replace(/^\w+\./, '') }))
  const FILTERED: Record<string, { paths: string[]; conditions: { field: string }[] }> = {
    задачи: {
      paths: ['/v1/tasks?done=all&limit=200', '/v1/tasks?done=false&limit=200'],
      conditions: [
        { field: 'subject', op: 'contains', value: 'Задача 1' } as { field: string },
        ...PERSON,
        ...DEAL,
        COMPANY,
      ],
    },
    сделки: {
      paths: [
        `${deals}`,
        '/v1/deals/count?status=any&archived=any',
        '/v1/deals/totals?status=any&archived=any',
      ],
      conditions: [...ownFields(DEAL), ...PERSON, COMPANY, ...TASK],
    },
    контакты: {
      paths: ['/v1/contacts/list?sort=createdAt:desc', '/v1/contacts/count?'],
      conditions: [...ownFields(PERSON), ...DEAL, COMPANY, ...TASK],
    },
    организации: {
      paths: ['/v1/organizations/list?limit=200'],
      conditions: [{ ...COMPANY, field: 'name' }, ...PERSON, ...DEAL, ...TASK],
    },
  }

  for (const [list, { paths, conditions }] of Object.entries(FILTERED)) {
    for (const who of ['менеджер', 'тимлид'] as const) {
      it(`${list}, ${who}: любая пара условий по связанным записям, АБО и І`, async () => {
        const slow: string[] = []
        for (const path of paths) {
          for (const [i, first] of conditions.entries()) {
            for (const second of conditions.slice(i + 1)) {
              for (const op of ['or', 'and']) {
                const pair = encodeURIComponent(JSON.stringify({ [op]: [first, second] }))
                const { rows } = await heaviest(
                  `${path}&filter=${pair}`,
                  who === 'тимлид' ? lead : manager,
                )
                if (rows > MAX_PAIR_ROWS) {
                  slow.push(`${path}: ${first.field} ${op} ${second.field} — ${rows} строк`)
                }
              }
            }
          }
        }
        expect(slow).toEqual([])
      }, 180_000)
    }
  }

  // Поиск контакта (организации) у каждой сделки по индексу строк почти не читает, а страниц —
  // по несколько на сделку: на 220 тысячах сделок страница с условием по имени контакта читала их
  // в 12–17 раз больше, чем в первой версии тикета. Поэтому здесь считаются страницы, а предел —
  // сколько их у того же запроса без условия и ещё по проходу по таблицам, из которых собран набор.
  // Страница с обязательным условием по контакту сюда не входит: она проверяет контакты по одному и
  // останавливается, когда набрала строки (joinedDealContact в filters/compile.ts). Останавливаться
  // есть где на большом списке, а здесь сделок мало; её чтения сравнивает замер в тикете.
  const LINKED: Record<string, unknown> = {
    'имя контакта': { and: [PERSON[0]] },
    'имя контакта не содержит': {
      and: [{ field: 'contact.name', op: 'not_contains', value: 'Ковал' }],
    },
    'имя контакта і дата создания': {
      and: [PERSON[0], { field: 'createdAt', op: 'gte', value: '2020-01-01T00:00:00.000Z' }],
    },
    'имя контакта або выиграна': { or: [PERSON[0], { field: 'status', op: 'eq', value: 'won' }] },
    организация: { and: [COMPANY] },
    'организация або имя контакта': { or: [COMPANY, PERSON[0]] },
    'организация і имя контакта': { and: [COMPANY, PERSON[0]] },
  }
  /** Обязательные условия по контакту: у страницы они идут соединением таблиц. */
  const JOINED = new Set([
    'имя контакта',
    'имя контакта не содержит',
    'имя контакта і дата создания',
    'организация і имя контакта',
  ])
  it.each(['менеджер', 'тимлид'] as const)(
    'сделки, %s: условие по контакту и организации читает их таблицы один раз, а не по разу на сделку',
    async (who) => {
      const person = who === 'тимлид' ? lead : manager
      const { rows: sizes } = await sql<{ pages: number }>`
        select sum(pg_relation_size(oid) / 8192)::int as pages from pg_class
        where relname in ('contact', 'organization', 'deal') and relkind = 'r'
      `.execute(h.owner)
      const tables = sizes[0]?.pages as number
      const over: string[] = []
      for (const path of [
        deals,
        '/v1/deals/count?status=any&archived=any',
        '/v1/deals/totals?status=any&archived=any',
      ]) {
        const plain = await heaviest(path, person)
        for (const [name, tree] of Object.entries(LINKED)) {
          const filter = encodeURIComponent(JSON.stringify(tree))
          const { pages } = await heaviest(`${path}&filter=${filter}`, person)
          if (path === deals && JOINED.has(name)) continue
          if (pages > plain.pages + tables) over.push(`${path}: ${name} — ${pages} страниц`)
        }
      }
      expect(over).toEqual([])
    },
    120_000,
  )

  // Тикет crm-build/26: у этой роли охват контакта сделка сама не решает, и он читался по индексам
  // для каждой сделки проекта — отборы и сортировка по контакту шли больше двух секунд.
  it('все сделки, только свои контакты: охват контактов собирается один раз, а не у каждой сделки', async () => {
    const { rows: sizes } = await sql<{ pages: number }>`
      select sum(pg_relation_size(oid) / 8192)::int as pages from pg_class
      where relname in ('contact', 'deal', 'deal_participant') and relkind = 'r'
    `.execute(h.owner)
    const tables = sizes[0]?.pages as number
    const over: string[] = []
    const check = async (path: string, plain: string, person = mixed, who = 'все сделки') => {
      const limit = (await heaviest(plain, person)).pages + 3 * tables
      const { pages } = await heaviest(path, person)
      if (pages > limit) over.push(`${who}: ${path} — ${pages} страниц, предел ${limit}`)
    }
    // Сортировка берёт контакты всех сделок и у тех, кто видит не все сделки.
    const byContact = `${deals}&sort=contact:asc`
    await check(byContact, deals)
    await check(byContact, deals, manager, 'менеджер')
    await check(byContact, deals, lead, 'тимлид')
    for (const path of ['/v1/deals/count', '/v1/deals/totals']) {
      const plain = `${path}?status=any&archived=any`
      for (const tree of [
        LINKED['имя контакта не содержит'],
        LINKED['имя контакта або выиграна'],
      ]) {
        await check(`${plain}&filter=${encodeURIComponent(JSON.stringify(tree))}`, plain)
      }
    }
    expect(over).toEqual([])
  }, 120_000)

  it('выгрузка CSV с набором контактов: памяти на набор столько же, сколько у экранов', async () => {
    // Набор, который не поместился в обычные 8 МБ, база перебирала бы заново для каждой сделки.
    commands = []
    const either = encodeURIComponent(
      JSON.stringify({ or: [PERSON[0], { field: 'status', op: 'eq', value: 'won' }] }),
    )
    const path = `/v1/deals/export.csv?status=any&archived=any&filter=${either}`
    const res = await admin.call(app, 'GET', path, { project: projectId })
    expect(res.status).toBe(200)
    expect((await res.text()).split('\n').length).toBeGreaterThan(DEALS / 4)
    const portions = commands.filter(({ sql: text }) => /deal\.primary_contact_id in \(/.test(text))
    const settings = commands.filter(({ sql: text }) => text.includes("'hash_mem_multiplier'"))
    expect(portions.length).toBeGreaterThan(0)
    // Одна настройка — у самого запроса, остальные — по одной на порцию.
    expect(settings).toHaveLength(portions.length + 1)
  })

  it('проверка не пустая: менеджер видит часть контактов, а не все и не ноль', async () => {
    const { body } = await heaviest('/v1/contacts/count')
    const { count } = body as { count: number }
    expect(count).toBeGreaterThan(CONTACTS / 4)
    expect(count).toBeLessThan(CONTACTS)
  })
})
