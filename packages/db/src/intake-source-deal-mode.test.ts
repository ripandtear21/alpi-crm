import { randomBytes } from 'node:crypto'
import { type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDb, type Database, withProject } from './index.ts'
import { createMigrator } from './migrate.ts'
import { createProject } from './project.ts'
import { startTestDatabase, type TestDatabase } from './testing/index.ts'

// Куда источник кладёт заявку (тикет crm-intake/13, миграция 0068_intake_source_deal_mode):
// источник, созданный до миграции, работает как раньше; роль приложения меняет только выбор, но не
// название и воронку; откат возвращает прежнюю таблицу. Имена — выдуманные.

const BEFORE = '0067_several_open_deals'
const MIGRATION = '0068_intake_source_deal_mode'

describe('куда источник кладёт заявку (0068_intake_source_deal_mode)', () => {
  let testDb: TestDatabase
  let db: Kysely<Database>
  let appDb: Kysely<Database>
  let project: string
  let old: string

  beforeAll(async () => {
    testDb = await startTestDatabase()
    db = createDb(testDb.connectionString)
    expect((await createMigrator(db).migrateTo(BEFORE)).error).toBeUndefined()
    const password = randomBytes(12).toString('hex')
    await sql`create role mode_app login password ${sql.lit(password)} in role alpi_app`.execute(db)
    const url = new URL(testDb.connectionString)
    url.username = 'mode_app'
    url.password = password
    appDb = createDb(url.toString())
    await db
      .insertInto('user')
      .values({ id: 'author', name: 'Вигаданий Автор', email: 'author@example.com' })
      .execute()
    project = (await createProject(db, { code: 'main', name: 'Проєкт' })).id
    const pipeline = await db
      .insertInto('pipeline')
      .values({ project_id: project, code: 'main', name: 'Продажі', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    const source = await db
      .insertInto('intake_source')
      .values({
        project_id: project,
        name: 'Лендінг до міграції',
        pipeline_id: pipeline.id,
        key_hash: 'a'.repeat(64),
        key_prefix: 'alpi_src_abc',
        created_by: 'author',
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    old = source.id
    expect((await createMigrator(db).migrateTo(MIGRATION)).error).toBeUndefined()
  })

  afterAll(async () => {
    await appDb?.destroy()
    await db?.destroy()
    await testDb?.stop()
  })

  const modes = () => db.selectFrom('intake_source').select(['id', 'deal_mode']).execute()

  it('источник, созданный до миграции, дополняет открытую сделку, как раньше', async () => {
    expect(await modes()).toEqual([{ id: old, deal_mode: 'open_deal' }])
  })

  it('роль приложения меняет выбор в своём проекте, но не название и воронку; других значений нет', async () => {
    const update = (projectId: string, set: ReturnType<typeof sql>) =>
      withProject(appDb, projectId, (trx) =>
        sql`update intake_source set ${set} where id = ${old} returning id`.execute(trx),
      )
    const { id: stranger } = await createProject(db, { code: 'other', name: 'Інший проєкт' })
    expect((await update(stranger, sql`deal_mode = 'new_deal'`)).rows).toEqual([])
    expect(await modes()).toEqual([{ id: old, deal_mode: 'open_deal' }])

    expect((await update(project, sql`deal_mode = 'new_deal'`)).rows).toEqual([{ id: old }])
    expect(await modes()).toEqual([{ id: old, deal_mode: 'new_deal' }])
    await expect(update(project, sql`deal_mode = 'product'`)).rejects.toThrow(
      /intake_source_deal_mode_check/,
    )
    await expect(update(project, sql`name = 'Інша назва'`)).rejects.toThrow(/permission denied/)
    await expect(update(project, sql`pipeline_id = pipeline_id`)).rejects.toThrow(
      /permission denied/,
    )
  })

  it('откат убирает выбор, источник остаётся; повторный накат — снова прежнее поведение', async () => {
    expect((await createMigrator(db).migrateTo(BEFORE)).error).toBeUndefined()
    const { rows } = await sql<{ id: string }>`select * from intake_source`.execute(db)
    expect(rows).toEqual([expect.objectContaining({ id: old, name: 'Лендінг до міграції' })])
    expect(rows[0]).not.toHaveProperty('deal_mode')
    expect((await createMigrator(db).migrateTo(MIGRATION)).error).toBeUndefined()
    expect(await modes()).toEqual([{ id: old, deal_mode: 'open_deal' }])
  })
})
