import { randomBytes } from 'node:crypto'
import { type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDb, type Database } from './index.ts'
import { createMigrator } from './migrate.ts'
import { createProject, withProject } from './project.ts'
import { startTestDatabase, type TestDatabase } from './testing/index.ts'

// Свой часовой пояс (тикет crm-build/34, миграция 0092_personal_time_zone): сохранённые настройки и
// массовые операции целы вперёд и назад, пустой пояс — прежнее поведение. Имена — вымышленные.

const MIGRATION = '0092_personal_time_zone'
const APP_USER = 'alpi_test_personal_zone'

describe('личный часовой пояс (0092_personal_time_zone)', () => {
  let testDb: TestDatabase
  let owner: Kysely<Database>
  let app: Kysely<Database>
  let project: string
  let before: string
  let previousShape: Awaited<ReturnType<typeof shape>>
  let previousRows: Awaited<ReturnType<typeof rows>>

  /** Столбцы, проверки и права роли приложения двух таблиц. */
  const shape = async () =>
    (
      await sql<{ line: string }>`
        select concat_ws(' ', attrelid::regclass, attname, format_type(atttypid, atttypmod),
          attacl::text) as line
        from pg_attribute
        where attrelid in ('user_preference'::regclass, 'bulk_job'::regclass)
          and attnum > 0 and not attisdropped
        union all
        select concat_ws(' ', conrelid::regclass, conname, pg_get_constraintdef(oid))
        from pg_constraint
        where conrelid in ('user_preference'::regclass, 'bulk_job'::regclass)
        order by line
      `.execute(owner)
    ).rows

  /** Всё, что было сохранено до миграции. */
  const rows = async () => ({
    preferences: await owner
      .selectFrom('user_preference')
      .select(['user_id', 'language', 'date_format', 'next_task_days', 'updated_at'])
      .execute(),
    jobs: await owner
      .selectFrom('bulk_job')
      .select(['id', 'action', 'status', 'initiator_id', 'created_at'])
      .execute(),
  })

  async function migrateTo(name: string) {
    expect((await createMigrator(owner).migrateTo(name)).error).toBeUndefined()
  }

  beforeAll(async () => {
    testDb = await startTestDatabase()
    owner = createDb(testDb.connectionString)
    const all = (await createMigrator(owner).getMigrations()).map((m) => m.name)
    before = all[all.indexOf(MIGRATION) - 1] ?? ''
    await migrateTo(before)
    previousShape = await shape()

    project = (await createProject(owner, { code: 'zones', name: 'Проєкт' })).id
    await owner
      .insertInto('user')
      .values({ id: 'member', name: 'Олена', email: 'member@example.test' })
      .execute()
    await sql`insert into user_preference (user_id, language, date_format, next_task_days)
      values ('member', 'ru', 'us', 5)`.execute(owner)
    await sql`insert into bulk_job (project_id, initiator_id, action, selection, params)
      values (${project}, 'member', 'deals.archive', '{"ids": []}', '{}')`.execute(owner)
    previousRows = await rows()

    await migrateTo(MIGRATION)
    const password = randomBytes(16).toString('hex')
    await sql`create role ${sql.id(APP_USER)} login password ${sql.lit(password)} in role alpi_app`.execute(
      owner,
    )
    const url = new URL(testDb.connectionString)
    url.username = APP_USER
    url.password = password
    app = createDb(url.href)
  }, 120_000)

  afterAll(async () => {
    await app?.destroy()
    await owner?.destroy()
    await testDb?.stop()
  })

  const saved = () =>
    app
      .selectFrom('user_preference')
      .select(['time_zone', 'time_zone_offered'])
      .executeTakeFirstOrThrow()

  it('у сохранённых настроек и операций пояса нет, остальное цело', async () => {
    expect(await saved()).toEqual({ time_zone: null, time_zone_offered: null })
    const jobs = await withProject(app, project, (trx) =>
      trx.selectFrom('bulk_job').select('time_zone').execute(),
    )
    expect(jobs).toEqual([{ time_zone: null }])
    expect(await rows()).toEqual(previousRows)
  })

  it('роль приложения меняет оба пояса; пустая и длинная строки — отказ базы', async () => {
    const set = (values: { time_zone?: string; time_zone_offered?: string }) =>
      app.updateTable('user_preference').set(values).where('user_id', '=', 'member').execute()
    await set({ time_zone: 'Europe/Madrid', time_zone_offered: 'Asia/Tokyo' })
    expect(await saved()).toEqual({ time_zone: 'Europe/Madrid', time_zone_offered: 'Asia/Tokyo' })
    for (const value of ['', 'x'.repeat(65)]) {
      await expect(set({ time_zone: value })).rejects.toThrow(/user_preference_time_zone_valid/)
      await expect(set({ time_zone_offered: value })).rejects.toThrow(
        /user_preference_time_zone_offered_valid/,
      )
      await expect(
        sql`update bulk_job set time_zone = ${value}`.execute(owner),
      ).rejects.toThrow(/bulk_job_time_zone_valid/)
    }
  })

  it('откат возвращает прежнюю схему, настройки и операции целы; повторно применяется', async () => {
    const current = await shape()
    await migrateTo(before)
    expect(await shape()).toEqual(previousShape)
    expect(await rows()).toEqual(previousRows)
    await migrateTo(MIGRATION)
    expect(await shape()).toEqual(current)
    expect(await saved()).toEqual({ time_zone: null, time_zone_offered: null })
  })
})
