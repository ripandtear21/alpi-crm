import { randomBytes } from 'node:crypto'
import { type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDb, type Database } from './index.ts'
import { createMigrator } from './migrate.ts'
import { createProject, withProject } from './project.ts'
import { startTestDatabase, type TestDatabase } from './testing/index.ts'

// Проигрыш без причины (тикет crm-deals/25, миграция 0073_lost_without_reason): прежние сделки не
// меняются, проверка базы пускает проигранную без причины, откат с такой сделкой отказывает и
// ничего не меняет; настройки проекта (project_setting) — только своего проекта. Названия —
// выдуманные.

// Последняя миграция перед 0073 в этой ветке: номера соседних тикетов сливаются отдельно.
const MIGRATION = '0073_lost_without_reason'
const APP_USER = 'alpi_test_lost_without_reason'
const CHECK_VIOLATION = '23514'

describe('проигрыш без причины (0073_lost_without_reason)', () => {
  let testDb: TestDatabase
  let owner: Kysely<Database>
  let app: Kysely<Database>
  let before: string
  let project: string
  let other: string
  let place: { pipeline_id: string; stage_id: string }
  let counter = 0

  beforeAll(async () => {
    testDb = await startTestDatabase()
    owner = createDb(testDb.connectionString)
    const all = (await createMigrator(owner).getMigrations()).map((m) => m.name)
    before = all[all.indexOf(MIGRATION) - 1] ?? ''
    await migrateTo(before)
    const password = randomBytes(16).toString('hex')
    await sql`create role ${sql.id(APP_USER)} login password ${sql.lit(password)} in role alpi_app`.execute(
      owner,
    )
    const url = new URL(testDb.connectionString)
    url.username = APP_USER
    url.password = password
    app = createDb(url.href)
    project = (await createProject(owner, { code: 'reason-a', name: 'Проєкт A' })).id
    other = (await createProject(owner, { code: 'reason-b', name: 'Проєкт B' })).id
    const pipeline = await owner
      .insertInto('pipeline')
      .values({ project_id: project, code: 'main', name: 'Продажі', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stage = await owner
      .insertInto('stage')
      .values({ project_id: project, pipeline_id: pipeline.id, name: 'Новий', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    place = { pipeline_id: pipeline.id, stage_id: stage.id }
  })

  afterAll(async () => {
    await app?.destroy()
    await owner?.destroy()
    await testDb?.stop()
  })

  /** База ровно после миграции `name`: более поздние строку сделки и её откат не меняют. */
  async function migrateTo(name: string) {
    expect((await createMigrator(owner).migrateTo(name)).error).toBeUndefined()
  }

  async function openDeal(): Promise<string> {
    counter += 1
    const contact = await owner
      .insertInto('contact')
      .values({ project_id: project, first_name: `Клієнт ${counter}` })
      .returning('id')
      .executeTakeFirstOrThrow()
    const deal = await owner
      .insertInto('deal')
      .values({
        project_id: project,
        title: `Угода ${counter}`,
        ...place,
        primary_contact_id: contact.id,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return deal.id
  }

  const lost = { status: 'lost', lost_at: sql`now()` }

  function update(dealId: string, set: Record<string, unknown>) {
    return withProject(app, project, (trx) =>
      trx.updateTable('deal').set(set).where('id', '=', dealId).executeTakeFirst(),
    )
  }

  const row = (dealId: string) =>
    owner.selectFrom('deal').selectAll().where('id', '=', dealId).executeTakeFirstOrThrow()

  /** Сохранить настройку проекта `projectId` в контексте проекта `inside` ролью приложения. */
  const save = (inside: string, projectId: string, required: boolean) =>
    withProject(app, inside, (trx) =>
      trx
        .insertInto('project_setting')
        .values({ project_id: projectId, lost_reason_required: required })
        .onConflict((c) =>
          c
            .column('project_id')
            .doUpdateSet({ lost_reason_required: required, updated_at: sql`now()` }),
        )
        .execute(),
    )

  it('вперёд: прежняя проигранная сделка не меняется, без причины — теперь можно, две причины — нельзя', async () => {
    const old = await openDeal()
    await update(old, { ...lost, lost_reason_text: 'Дорого', lost_comment: 'Навесні' })
    const deal = await openDeal()
    await expect(update(deal, lost)).rejects.toMatchObject({
      code: CHECK_VIOLATION,
      constraint: 'deal_lost_reason',
    })
    const kept = await row(old)

    await migrateTo(MIGRATION)
    expect(await row(old)).toEqual(kept)

    await update(deal, { ...lost, lost_comment: 'Лише коментар' })
    expect(await row(deal)).toMatchObject({
      status: 'lost',
      lost_reason_id: null,
      lost_reason_text: null,
      lost_comment: 'Лише коментар',
    })
    // Открытая сделка причины и комментария по-прежнему не держит.
    const open = await openDeal()
    await expect(update(open, { lost_comment: 'Зайвий' })).rejects.toMatchObject({
      constraint: 'deal_lost_reason',
    })
  })

  it('настройки проекта: строка только своего проекта, удалить её роль приложения не может', async () => {
    await save(project, project, true)
    await save(other, other, false)
    const seen = await withProject(app, project, (trx) =>
      trx.selectFrom('project_setting').select(['project_id', 'lost_reason_required']).execute(),
    )
    expect(seen).toEqual([{ project_id: project, lost_reason_required: true }])
    expect((await sql`select * from project_setting`.execute(app)).rows).toEqual([])

    // Из контекста B настройку A не вставить, не изменить и не увидеть.
    await expect(save(other, project, false)).rejects.toThrow(/row-level security/)
    const changed = await withProject(app, other, (trx) =>
      trx
        .updateTable('project_setting')
        .set({ lost_reason_required: false })
        .where('project_id', '=', project)
        .executeTakeFirst(),
    )
    expect(changed.numUpdatedRows).toBe(0n)
    await expect(
      withProject(app, project, (trx) => trx.deleteFrom('project_setting').execute()),
    ).rejects.toThrow(/permission denied/)
    expect(
      await owner
        .selectFrom('project_setting')
        .select('lost_reason_required')
        .where('project_id', '=', project)
        .executeTakeFirst(),
    ).toEqual({ lost_reason_required: true })
  })

  it('назад: с проигранной без причины — отказ с их числом, данные не меняются; без неё — прежняя проверка', async () => {
    const refused = await createMigrator(owner).migrateTo(before)
    expect(String(refused.error)).toMatch(/проигранных сделок без причины — 1/)
    const [without] = await owner
      .selectFrom('deal')
      .select(['id', 'lost_comment'])
      .where('status', '=', 'lost')
      .where('lost_reason_text', 'is', null)
      .execute()
    expect(without?.lost_comment).toBe('Лише коментар')
    expect(await owner.selectFrom('project_setting').selectAll().execute()).toHaveLength(2)

    await update(without?.id ?? '', { lost_reason_text: 'Інше' })
    await migrateTo(before)
    const deal = await openDeal()
    await expect(update(deal, lost)).rejects.toMatchObject({ constraint: 'deal_lost_reason' })
    const { rows } = await sql<{ name: string | null }>`
      select to_regclass('public.project_setting')::text as name
    `.execute(owner)
    expect(rows).toEqual([{ name: null }])

    await migrateTo(MIGRATION)
    await update(deal, lost)
    expect(await row(deal)).toMatchObject({ status: 'lost', lost_reason_text: null })
  })
})
