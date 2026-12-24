import { withProject } from '@alpi/db'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { zonesOf } from '../time-zone/zones.ts'
import { nextTaskStateSql } from './next-task.ts'

// Фильтр «Наступна задача» на большом объёме (тикет crm-tasks/16): состояние метки не читает проект
// на каждую сделку. Обычный прогон — DEALS сделок; замер стартового фильтра «Усі відкриті без
// задач» против прежнего его условия (дата следующей задачи пуста):
//   ALPI_DEALS_VOLUME=220000 pnpm vitest run apps/api/src/deals/next-task-volume.test.ts
// Записи выдуманные.

const DEALS = Number(process.env.ALPI_DEALS_VOLUME ?? 2_000)
const MEASURE = process.env.ALPI_DEALS_VOLUME !== undefined
const RUNS = 9

const OPEN = { field: 'status', op: 'eq', value: 'open' }
const FILTERS = {
  прежний: { and: [OPEN, { field: 'nextTaskDate', op: 'empty' }] },
  новый: { and: [OPEN, { field: 'nextTask', op: 'eq', value: 'none' }] },
}

describe(`фильтр следующей задачи: ${DEALS} сделок`, () => {
  let h: ApiHarness
  let admin: SignedInUser
  let project: string

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_next_task_volume')
    admin = await h.signIn('owner')
    project = (await h.createProject(admin, 'Обсяг угод')).id
    await h.owner.transaction().execute(async (trx) => {
      await sql`set local session_replication_role = replica`.execute(trx)
      const contact = await sql<{ id: string }>`
        insert into contact (project_id, first_name, created_by)
        values (${project}, 'Олена', ${admin.id}) returning id`.execute(trx)
      const stage = await sql<{ id: string; pipeline_id: string }>`
        with p as (insert into pipeline (project_id, code, name, position)
          values (${project}, 'volume', 'Воронка', 50) returning id)
        insert into stage (project_id, pipeline_id, name, position)
        select ${project}, p.id, 'Новий', 1 from p returning id, pipeline_id`.execute(trx)
      // Открыта каждая вторая. Из открытых: половина без задач, десятая часть — с задачей без даты,
      // остальные — с двумя задачами с датой; у каждой сделки ещё одна выполненная.
      await sql`
        with d as (
          insert into deal (project_id, title, pipeline_id, stage_id, status, won_at, amount,
            owner_id, primary_contact_id, created_at)
          select ${project}, 'Угода ' || n, ${stage.rows[0]?.pipeline_id}, ${stage.rows[0]?.id},
            case when n % 2 = 0 then 'open' else 'won' end, case when n % 2 = 1 then now() end, 0,
            ${admin.id}, ${contact.rows[0]?.id}, now() - n * interval '1 minute'
          from generate_series(1, ${DEALS}::int) n
          returning id, status, substr(title, 7)::int as n
        ), t as (
          select d.id, date '2026-01-01' + (n + k * 7) % 700 as day, false as done
          from d cross join generate_series(1, 2) k where status = 'open' and n % 20 >= 12
          union all
          select id, null, false from d where status = 'open' and n % 20 = 10
          union all
          select id, date '2025-01-01', true from d
        )
        insert into task (project_id, type_id, subject, start_date, end_date, owner_id, created_by,
          deal_id, done_at)
        select ${project}, (select id from task_type where project_id = ${project} limit 1), 'Справа',
          day, day, ${admin.id}, ${admin.id}, id, case when done then now() end
        from t`.execute(trx)
    })
    await sql`vacuum analyze`.execute(h.owner)
  }, 600_000)

  afterAll(async () => {
    await h?.stop()
  })

  const count = async (filter: object): Promise<number> => {
    const query = encodeURIComponent(JSON.stringify(filter))
    const res = await admin.api('GET', `/v1/deals/count?filter=${query}`, { project })
    expect(res.status).toBe(200)
    return ((await res.json()) as { count: number }).count
  }

  it('«немає задач» — все открытые без задач, прежнее условие — ещё и с задачей без даты; проект не читается', async () => {
    const open = DEALS / 2
    if (!MEASURE) {
      expect(await count(FILTERS.новый)).toBe(open / 2)
      expect(await count(FILTERS.прежний)).toBe(open / 2 + open / 10)
    }
    const plan = await withProject(h.appDb, project, (trx) =>
      sql`explain (costs off) select deal.id from deal
        where ${nextTaskStateSql(new Date(), zonesOf('Europe/Kyiv', null))} = 'none'`.execute(trx),
    )
    expect(JSON.stringify(plan.rows)).not.toMatch(/ on project\b/)
  })

  it.runIf(MEASURE)(
    'замер: страница списка и точный счёт, условия по очереди',
    async () => {
      const list = async (filter: object) => {
        const query = encodeURIComponent(JSON.stringify(filter))
        const res = await admin.api('GET', `/v1/deals?limit=200&filter=${query}`, { project })
        await res.text()
        expect(res.status).toBe(200)
      }
      const states = (which: keyof typeof FILTERS) =>
        withProject(h.appDb, project, (trx) =>
          which === 'новый'
            ? sql`select count(*) from deal where deal.status = 'open'
                and ${nextTaskStateSql(new Date(), zonesOf('Europe/Kyiv', null))} = 'none'`.execute(
                trx,
              )
            : sql`select count(*) from deal where deal.status = 'open' and
                (select min(t.start_date + coalesce(t.start_time, time '23:59:59.999999'))
                  at time zone 'Europe/Kyiv' from task t where t.project_id = deal.project_id
                  and t.deal_id = deal.id and t.deleted_at is null and t.done_at is null)
                is null`.execute(trx),
        )
      for (const [name, run] of [
        ['страница 200 сделок', (w) => list(FILTERS[w])],
        ['счётчик списка', (w) => count(FILTERS[w])],
        ['точный счёт', states],
      ] as [string, (which: keyof typeof FILTERS) => Promise<unknown>][]) {
        const times: Record<string, number[]> = { прежний: [], новый: [] }
        for (let i = 0; i < RUNS; i += 1) {
          for (const which of ['прежний', 'новый'] as const) {
            const started = performance.now()
            await run(which)
            times[which]?.push(performance.now() - started)
          }
        }
        const median = (w: string) => times[w]?.sort((a, b) => a - b)[(RUNS - 1) / 2]?.toFixed(0)
        console.log(`${name}: медиана прежний ${median('прежний')} мс, новый ${median('новый')} мс`)
      }
    },
    600_000,
  )
})
