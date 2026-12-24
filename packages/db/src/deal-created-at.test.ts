import { randomBytes } from 'node:crypto'
import { type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDb, type Database } from './index.ts'
import { createMigrator, migrateToLatest } from './migrate.ts'
import { createProject, withProject } from './project.ts'
import { startTestDatabase, type TestDatabase } from './testing/index.ts'

// Правка даты создания сделки (тикет crm-deals/28, миграция 0080_deal_created_at_editable): роль
// приложения меняет её только в своём проекте, при вставке по-прежнему не задаёт, прочие служебные
// столбцы закрыты; откат забирает право, а записанная дата остаётся.

const MIGRATION = '0080_deal_created_at_editable'
const APP_USER = 'alpi_test_deal_created_at'
const DENIED = { code: '42501' }
const PAST = '2026-03-05T09:30:00.000Z'

describe('дата создания сделки (0080_deal_created_at_editable)', () => {
  let testDb: TestDatabase
  let owner: Kysely<Database>
  let app: Kysely<Database>
  let before: string
  let project: string
  let other: string
  let deal: string
  let place: { project_id: string; title: string; pipeline_id: string; stage_id: string }

  beforeAll(async () => {
    testDb = await startTestDatabase()
    owner = createDb(testDb.connectionString)
    const all = (await createMigrator(owner).getMigrations()).map((m) => m.name)
    before = all[all.indexOf(MIGRATION) - 1] ?? ''
    expect((await createMigrator(owner).migrateTo(before)).error).toBeUndefined()
    const password = randomBytes(16).toString('hex')
    await sql`create role ${sql.id(APP_USER)} login password ${sql.lit(password)} in role alpi_app`.execute(
      owner,
    )
    const url = new URL(testDb.connectionString)
    url.username = APP_USER
    url.password = password
    app = createDb(url.href)
    project = (await createProject(owner, { code: 'dates-a', name: 'Проєкт A' })).id
    other = (await createProject(owner, { code: 'dates-b', name: 'Проєкт B' })).id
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
    place = {
      project_id: project,
      title: 'Угода',
      pipeline_id: pipeline.id,
      stage_id: stage.id,
    }
    deal = (await owner.insertInto('deal').values(place).returning('id').executeTakeFirstOrThrow())
      .id
  })

  afterAll(async () => {
    await app?.destroy()
    await owner?.destroy()
    await testDb?.stop()
  })

  const update = (inside: string, set: Record<string, unknown>) =>
    withProject(app, inside, (trx) =>
      trx.updateTable('deal').set(set).where('id', '=', deal).executeTakeFirst(),
    )

  const createdAt = async () => {
    const row = await owner
      .selectFrom('deal')
      .select('created_at')
      .where('id', '=', deal)
      .executeTakeFirstOrThrow()
    return new Date(row.created_at).toISOString()
  }

  it('до миграции права нет; после — есть, и только в своём проекте; откат его забирает', async () => {
    const was = await createdAt()
    await expect(update(project, { created_at: PAST })).rejects.toMatchObject(DENIED)

    await migrateToLatest(owner)
    expect(await createdAt()).toBe(was)
    expect((await update(other, { created_at: PAST })).numUpdatedRows).toBe(0n)
    expect(await createdAt()).toBe(was)
    expect((await update(project, { created_at: PAST })).numUpdatedRows).toBe(1n)
    expect(await createdAt()).toBe(PAST)

    expect((await createMigrator(owner).migrateTo(before)).error).toBeUndefined()
    expect(await createdAt()).toBe(PAST)
    await expect(update(project, { created_at: was })).rejects.toMatchObject(DENIED)
    // Прочие права роли откат не трогает.
    expect((await update(project, { title: 'Угода 2' })).numUpdatedRows).toBe(1n)
    await migrateToLatest(owner)
  })

  it('задать дату при вставке и поменять остальные служебные столбцы нельзя', async () => {
    await expect(
      withProject(app, project, (trx) =>
        trx
          .insertInto('deal')
          .values({ ...place, created_at: PAST } as never)
          .execute(),
      ),
    ).rejects.toMatchObject(DENIED)
    for (const set of [{ created_by: null }, { project_id: other }, { id: other }]) {
      await expect(update(project, set), JSON.stringify(set)).rejects.toMatchObject(DENIED)
    }
  })
})
