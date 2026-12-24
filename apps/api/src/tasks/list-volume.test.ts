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
import type { TaskListPage } from './list.ts'

// Список задач на большом объёме (тикет crm-tasks/16): порядок «задачи без даты — в конце» не
// отключает индекс task_owner_start_idx. Время зависит от машины, поэтому тест смотрит на план и на
// число прочитанных строк. Обычный прогон — TASKS задач; замер на 600 тысячах:
//   ALPI_TASKS_VOLUME=600000 pnpm vitest run apps/api/src/tasks/list-volume.test.ts
// — с ним тест ещё печатает время каждой страницы. Записи выдуманные.

const TASKS = Number(process.env.ALPI_TASKS_VOLUME ?? 30_000)
const MEASURE = process.env.ALPI_TASKS_VOLUME !== undefined
const OWNERS = 30
const LIMIT = 200
/** Задач одного ответственного. */
const OWN = TASKS / OWNERS

interface PlanNode {
  'Node Type': string
  'Index Name'?: string
  'Actual Rows': number
  'Actual Loops': number
  'Rows Removed by Filter'?: number
  'Rows Removed by Index Recheck'?: number
  Plans?: PlanNode[]
}

const nodes = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(nodes)]

/** Строки, прочитанные узлами чтения плана: отданные и отброшенные условием. */
const rowsRead = (plan: PlanNode) =>
  nodes(plan)
    .filter((node) => node['Node Type'].includes('Scan'))
    .reduce(
      (sum, node) =>
        sum +
        node['Actual Loops'] *
          (node['Actual Rows'] +
            (node['Rows Removed by Filter'] ?? 0) +
            (node['Rows Removed by Index Recheck'] ?? 0)),
      0,
    )

describe(`список задач: ${TASKS} задач`, () => {
  let h: ApiHarness
  let admin: SignedInUser
  let projectId: string
  let app: ReturnType<typeof createApp>
  let commands: { sql: string; parameters: readonly unknown[] }[] = []

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_task_volume')
    admin = await h.signIn('owner')
    projectId = (await h.createProject(admin, 'Обсяг задач')).id
    await h.owner.transaction().execute(async (trx) => {
      await sql`set local session_replication_role = replica`.execute(trx)
      await sql`
        insert into "user" (id, name, email)
        select 'volume-' || n, 'Менеджер ' || n, 'volume-' || n || '@example.com'
        from generate_series(1, ${OWNERS - 1}::int) n`.execute(trx)
      await sql`
        insert into project_member (project_id, user_id, role_id)
        select ${projectId}, 'volume-' || n,
          (select role_id from project_member where project_id = ${projectId} limit 1)
        from generate_series(1, ${OWNERS - 1}::int) n`.execute(trx)
      // Тип — первый стартовый. Девять из десяти — с датой за четыре года, половина из них — со
      // временем; каждая десятая — без даты. Открыта каждая двадцатая.
      await sql`
        insert into task (project_id, type_id, subject, start_date, start_time, end_date, owner_id,
          created_by, done_at)
        select ${projectId}, (select id from task_type where project_id = ${projectId} limit 1),
          'Задача ' || n, d.day,
          case when d.day is not null and n % 2 = 0 then time '09:00' + (n % 16) * interval '30 min' end,
          d.day,
          case when n % ${OWNERS}::int = 0 then ${admin.id} else 'volume-' || n % ${OWNERS}::int end,
          ${admin.id}, case when (n / 30) % 20 > 0 then now() end
        from generate_series(1, ${TASKS}::int) n
        cross join lateral (
          select case when (n / 30) % 10 > 0
            then date '2023-01-01' + (abs(hashint4(n)) % 1500) end as day
        ) d`.execute(trx)
    })
    await sql`vacuum analyze`.execute(h.owner)

    const compiler = new PostgresQueryCompiler()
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
  }, 600_000)

  afterAll(async () => {
    await h?.stop()
  })

  /** Страница списка: ответ, план её запроса и прочитанные строки. */
  async function page(name: string, query: string) {
    const path = `/v1/tasks?limit=${LIMIT}&${query}`
    const times: number[] = []
    let body: TaskListPage | undefined
    for (let run = 0; run < (MEASURE ? 5 : 1); run += 1) {
      commands = []
      const started = performance.now()
      const res = await admin.call(app, 'GET', path, { project: projectId })
      const text = await res.text()
      times.push(performance.now() - started)
      expect(res.status, text).toBe(200)
      body = JSON.parse(text) as TaskListPage
    }
    const command = commands.find(({ sql: text }) => text.includes('sort_key'))
    if (!command || !body) throw new Error('нет запроса списка')
    const plan = await withProject(h.appDb, projectId, async (trx) => {
      await sql`select set_config('jit', 'off', true)`.execute(trx)
      const { rows } = await trx.executeQuery<{ 'QUERY PLAN': { Plan: PlanNode }[] }>(
        CompiledQuery.raw(`explain (analyze, format json) ${command.sql}`, [...command.parameters]),
      )
      return rows[0]?.['QUERY PLAN'][0]?.Plan
    })
    if (!plan) throw new Error('нет плана')
    const indexes = [...new Set(nodes(plan).flatMap((node) => node['Index Name'] ?? []))]
    const read = rowsRead(plan)
    if (MEASURE) {
      const median = [...times].sort((a, b) => a - b)[2]?.toFixed(0)
      console.log(
        `${name}: медиана ${median} мс, прочитано строк ${read}, узлы: ${nodes(plan)
          .map((node) => node['Index Name'] ?? node['Node Type'])
          .join(' < ')}`,
      )
    }
    return { body, indexes, read }
  }

  /** Курсор начала задачи `at` (`infinity` — «без даты») — без перелистывания тысяч страниц. */
  const cursorAt = (at: string) =>
    Buffer.from(
      JSON.stringify({ s: 'start:asc', v: at, id: '00000000-0000-0000-0000-000000000000' }),
    ).toString('base64url')

  const middle = `cursor=${cursorAt('2025-01-01T00:00:00.000000')}`
  /** Последний миг дат набора: страница начинается с датами и кончается задачами без даты. */
  const border = `cursor=${cursorAt('2027-02-08T00:00:00.000000')}`
  const undated = `cursor=${cursorAt('infinity')}`

  it('свои задачи: страница на любом месте списка читает по индексу только свои строки', async () => {
    const own = `owner=${admin.id}`
    for (const [name, query] of [
      ['свои все', own],
      ['свои все, середина', `${own}&${middle}`],
      ['свои все, граница', `${own}&${border}`],
      ['свои все, без даты', `${own}&${undated}`],
      ['свои «без дати»', `${own}&period=undated`],
      ['свои сегодня', `${own}&period=today`],
    ] as const) {
      const { body, indexes, read } = await page(name, query)
      expect(indexes, name).toContain('task_owner_start_idx')
      // Свои строки — дважды (битовая карта индекса и сами задачи) и связанные записи страницы.
      expect(read, name).toBeLessThanOrEqual(2 * OWN + 5 * LIMIT)
      const starts = body.data.map((task) => task.startDate)
      const first = starts.indexOf(null)
      if (name.endsWith('граница') && MEASURE) expect(first).toBeGreaterThan(0)
      if (first !== -1) expect(new Set(starts.slice(first)), name).toEqual(new Set([null]))
    }
  }, 600_000)

  it.runIf(MEASURE)(
    'замер остальных страниц',
    async () => {
      const own = `owner=${admin.id}`
      for (const [name, query] of [
        ['свои открытые', `${own}&done=false`],
        ['свои просроченные', `${own}&overdue=true`],
        ['все открытые', 'done=false'],
        ['все', 'done=all'],
        ['все, середина', middle],
        ['все, граница', border],
        ['все, без даты', undated],
        ['все «без дати»', 'period=undated'],
        ['все за неделю', 'period=this_week'],
        ['все просроченные', 'overdue=true'],
      ] as const) {
        await page(name, query)
      }
    },
    600_000,
  )
})
