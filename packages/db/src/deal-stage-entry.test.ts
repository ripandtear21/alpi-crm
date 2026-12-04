import { type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { backfillStageEntries } from '../migrations/0043_deal_stage_entry.ts'
import { createDb, type Database } from './index.ts'
import { createMigrator, migrateToLatest } from './migrate.ts'
import { createProject } from './project.ts'
import { migrationsAfter, startTestDatabase, type TestDatabase } from './testing/index.ts'

// История этапов сделки (тикет crm-filters/15, миграция 0043_deal_stage_entry): заполнение
// прошлого из change_log и текущего этапа сделки — без дублей при повторе; триггер на deal пишет
// строку при создании сделки и смене этапа, но не при смене других полей. Пути API (карточка,
// массовая операция, ключ) — apps/api/src/filters/stage-history.test.ts.

const BEFORE = '0042_builtin_filters'
const MIGRATION = '0043_deal_stage_entry'

const T0 = '2026-09-01T08:00:00.000Z'
const T1 = '2026-10-02T09:15:00.000Z'
const T2 = '2026-11-03T10:30:00.000Z'
const T3 = '2026-11-20T12:00:00.000Z'
const T4 = '2026-11-25T07:00:00.000Z'

describe('история этапов сделки (0043_deal_stage_entry)', () => {
  let testDb: TestDatabase
  let db: Kysely<Database>
  let projectId: string
  let pipelineId: string
  let stages: [string, string, string]
  let counter = 0
  /** Сделки до миграции: две смены этапа в истории; без смен; смена мимо истории. */
  const deal = { twice: '', still: '', unlogged: '' }

  beforeAll(async () => {
    testDb = await startTestDatabase()
    db = createDb(testDb.connectionString)
    const before = await createMigrator(db).migrateTo(BEFORE)
    expect(before.error).toBeUndefined()
    projectId = (await createProject(db, { code: 'history', name: 'Історія' })).id
    pipelineId = (
      await db
        .insertInto('pipeline')
        .values({ project_id: projectId, code: 'main', name: 'Продажі', position: 1 })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id
    const rows = await db
      .insertInto('stage')
      .values(
        ['Новий', 'Зустріч проведена', 'Договір'].map((name, index) => ({
          project_id: projectId,
          pipeline_id: pipelineId,
          name,
          position: index + 1,
        })),
      )
      .returning(['id', 'position'])
      .execute()
    const at = (position: number) => rows.find((r) => r.position === position)?.id ?? ''
    stages = [at(1), at(2), at(3)]
    const [fresh, met, contract] = stages

    // Две смены этапа в change_log: «Новий» → «Зустріч проведена» → «Договір».
    deal.twice = await insertDeal(contract, T0, T2)
    await logStage(deal.twice, fresh, met, T1)
    await logStage(deal.twice, met, contract, T2)
    // Шум: другое поле сделки и смена этапа с этапом, которого нет, — не история этапов.
    await sql`
      insert into change_log (project_id, entity_type, entity_id, field, before, after, occurred_at)
      values (${projectId}, 'deal', ${deal.twice}, 'amount', '0', '5', ${T3}),
        (${projectId}, 'deal', ${deal.twice}, 'stageId', ${JSON.stringify(contract)},
          ${JSON.stringify('00000000-0000-4000-8000-000000000000')}, ${T0})
    `.execute(db)
    // Без смен этапа: только текущий этап.
    deal.still = await insertDeal(met, T1, T3)
    // Смены в истории есть, но последняя — возврат на «Договір» — в неё не попала: этап, на
    // котором сделка уже бывала, всё равно получает текущий вход.
    deal.unlogged = await insertDeal(contract, T0, T4)
    await logStage(deal.unlogged, fresh, contract, T1)
    await logStage(deal.unlogged, contract, met, T2)

    const migrated = await migrateToLatest(db)
    const fromMigration = await migrationsAfter(db, BEFORE)
    expect(fromMigration[0]).toBe(MIGRATION)
    expect(migrated.map((r) => [r.migrationName, r.status])).toEqual(
      fromMigration.map((name) => [name, 'Success']),
    )
  })

  afterAll(async () => {
    await db?.destroy()
    await testDb?.stop()
  })

  async function insertDeal(stageId: string, createdAt: string, stageChangedAt: string) {
    counter += 1
    const contact = await db
      .insertInto('contact')
      .values({ project_id: projectId, first_name: `Клієнт${counter}`, last_name: 'Вигаданий' })
      .returning('id')
      .executeTakeFirstOrThrow()
    const row = await db
      .insertInto('deal')
      .values({
        project_id: projectId,
        title: `Угода ${counter}`,
        pipeline_id: pipelineId,
        stage_id: stageId,
        primary_contact_id: contact.id,
        created_at: createdAt,
        stage_changed_at: stageChangedAt,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return row.id
  }

  async function logStage(dealId: string, from: string, to: string, at: string) {
    await sql`
      insert into change_log (project_id, entity_type, entity_id, field, before, after, occurred_at)
      values (${projectId}, 'deal', ${dealId}, 'stageId', ${JSON.stringify(from)},
        ${JSON.stringify(to)}, ${at})
    `.execute(db)
  }

  /** История сделки: этап и время входа (ISO), по порядку входа. */
  async function historyOf(dealId: string) {
    const rows = await db
      .selectFrom('deal_stage_entry')
      .select(['stage_id', 'entered_at', 'project_id'])
      .where('deal_id', '=', dealId)
      .orderBy('entered_at')
      .orderBy('stage_id')
      .execute()
    for (const row of rows) expect(row.project_id).toBe(projectId)
    return rows.map((row) => [row.stage_id, new Date(row.entered_at).toISOString()])
  }

  async function allRows() {
    const { rows } = await sql<{ n: number }>`
      select count(*)::int as n from deal_stage_entry
    `.execute(db)
    return rows[0]?.n ?? 0
  }

  it('две смены этапа — три строки: начальный этап из before первой смены, верные времена', async () => {
    const [fresh, met, contract] = stages
    expect(await historyOf(deal.twice)).toEqual([
      [fresh, T0],
      [met, T1],
      [contract, T2],
    ])
  })

  it('сделка без смен этапа — только текущий этап; смена мимо истории — текущий этап отдельной строкой', async () => {
    const [fresh, met, contract] = stages
    expect(await historyOf(deal.still)).toEqual([[met, T3]])
    expect(await historyOf(deal.unlogged)).toEqual([
      [fresh, T0],
      [contract, T1],
      [met, T2],
      [contract, T4],
    ])
  })

  it('повтор заполнения прошлого строк не дублирует', async () => {
    const count = await allRows()
    expect(count).toBe(8)
    const before = await historyOf(deal.twice)
    await backfillStageEntries(db as Kysely<unknown>)
    await backfillStageEntries(db as Kysely<unknown>)
    expect(await allRows()).toBe(count)
    expect(await historyOf(deal.twice)).toEqual(before)

    // Откат и повторное применение миграции — та же история.
    const down = await createMigrator(db).migrateTo(BEFORE)
    expect(down.error).toBeUndefined()
    const fromMigration = await migrationsAfter(db, BEFORE)
    expect(down.results?.map((r) => [r.migrationName, r.direction])).toEqual(
      [...fromMigration].reverse().map((name) => [name, 'Down']),
    )
    const again = await migrateToLatest(db)
    expect(again.map((r) => [r.migrationName, r.status])).toEqual(
      fromMigration.map((name) => [name, 'Success']),
    )
    expect(await allRows()).toBe(count)
    expect(await historyOf(deal.twice)).toEqual(before)
  })

  it('триггер: новая сделка и смена этапа пишут строку со временем stage_changed_at, другие поля — нет', async () => {
    const [fresh, met, contract] = stages
    const created = await insertDeal(fresh, T0, T0)
    expect(await historyOf(created)).toEqual([[fresh, T0]])

    await db
      .updateTable('deal')
      .set({ stage_id: met, stage_changed_at: T1 })
      .where('id', '=', created)
      .execute()
    expect(await historyOf(created)).toEqual([
      [fresh, T0],
      [met, T1],
    ])

    // Другие поля, в том числе «тот же этап» в SET и «Час оновлення» (триггер 0040) — без строки.
    await db
      .updateTable('deal')
      .set({ amount: 10, title: 'Інша назва', updated_at: T4 })
      .where('id', '=', created)
      .execute()
    await db.updateTable('deal').set({ updated_at: T4 }).where('id', '=', created).execute()
    await db.updateTable('deal').set({ stage_id: met }).where('id', '=', created).execute()
    expect(await historyOf(created)).toEqual([
      [fresh, T0],
      [met, T1],
    ])

    // Тот же этап второй раз — вторая строка.
    await db
      .updateTable('deal')
      .set({ stage_id: contract, stage_changed_at: T2 })
      .where('id', '=', created)
      .execute()
    await db
      .updateTable('deal')
      .set({ stage_id: met, stage_changed_at: T3 })
      .where('id', '=', created)
      .execute()
    expect(await historyOf(created)).toEqual([
      [fresh, T0],
      [met, T1],
      [contract, T2],
      [met, T3],
    ])
  })

  it('A → B → A → B в одной транзакции — без ошибки: второй вход на B с тем же временем не пишется', async () => {
    const [fresh, met] = stages
    const created = await insertDeal(fresh, T0, T0)
    await db.transaction().execute(async (trx) => {
      for (const stageId of [met, fresh, met]) {
        await trx
          .updateTable('deal')
          .set({ stage_id: stageId, stage_changed_at: sql`now()` })
          .where('id', '=', created)
          .execute()
      }
    })
    const history = await historyOf(created)
    expect(history).toHaveLength(3)
    expect(history[0]).toEqual([fresh, T0])
    // Оба входа транзакции — в один момент now(): на «Новий» второй раз и на «Зустріч» один раз.
    expect(new Set(history.slice(1).map(([stage]) => stage))).toEqual(new Set([fresh, met]))
    expect(new Set(history.slice(1).map(([, at]) => at)).size).toBe(1)
  })

  it('функция триггера — SECURITY DEFINER с search_path pg_catalog, pg_temp и своими планами; EXECUTE у PUBLIC нет', async () => {
    const { rows } = await sql<{ definer: boolean; config: string[] | null; open: boolean }>`
      select p.prosecdef as definer, p.proconfig as config,
        has_function_privilege('public', p.oid, 'execute') as open
      from pg_proc p
      where p.oid = 'public.deal_stage_entry_record()'::regprocedure
    `.execute(db)
    expect(rows).toEqual([
      {
        definer: true,
        config: ['search_path=pg_catalog, pg_temp', 'plan_cache_mode=force_custom_plan'],
        open: false,
      },
    ])
  })

  it('ключи на сделку и этап — составные, по проекту (как у deal_contact и товаров сделки)', async () => {
    const { rows } = await sql<{ name: string; definition: string }>`
      select conname as name, pg_get_constraintdef(oid) as definition
      from pg_constraint
      where conrelid = 'public.deal_stage_entry'::regclass and contype = 'f'
      order by conname
    `.execute(db)
    expect(rows).toEqual([
      {
        name: 'deal_stage_entry_deal_fkey',
        definition:
          'FOREIGN KEY (project_id, deal_id) REFERENCES deal(project_id, id) ON DELETE CASCADE',
      },
      {
        name: 'deal_stage_entry_project_id_fkey',
        definition: 'FOREIGN KEY (project_id) REFERENCES project(id) ON DELETE CASCADE',
      },
      {
        name: 'deal_stage_entry_stage_fkey',
        definition: 'FOREIGN KEY (project_id, stage_id) REFERENCES stage(project_id, id)',
      },
    ])
  })

  it('окончательное удаление сделки уносит её историю', async () => {
    const created = await insertDeal(stages[0], T0, T0)
    expect(await historyOf(created)).toHaveLength(1)
    await db.deleteFrom('deal').where('id', '=', created).execute()
    expect(await historyOf(created)).toEqual([])
  })
})
