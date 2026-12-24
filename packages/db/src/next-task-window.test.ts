import { randomBytes } from 'node:crypto'
import { type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDb, type Database } from './index.ts'
import { createMigrator } from './migrate.ts'
import { createProject } from './project.ts'
import { startTestDatabase, type TestDatabase } from './testing/index.ts'

// Окно «Запланувати наступну задачу» (тикет crm-tasks/20, миграция 0091_next_task_window): сохранённые
// личные настройки и напоминания целы вперёд и назад, срок держит база. Имена — вымышленные.

const MIGRATION = '0091_next_task_window'
const APP_USER = 'alpi_test_next_task_window'

describe('настройка окна следующей задачи (0091_next_task_window)', () => {
  let testDb: TestDatabase
  let owner: Kysely<Database>
  let app: Kysely<Database>
  let before: string
  let previousShape: Awaited<ReturnType<typeof shape>>
  let previousRows: Awaited<ReturnType<typeof rows>>

  /** Столбцы, проверки и права роли приложения. */
  const shape = async () =>
    (
      await sql<{ line: string }>`
        select concat_ws(' ', attname, format_type(atttypid, atttypmod), attacl::text) as line
        from pg_attribute
        where attrelid = 'user_preference'::regclass and attnum > 0 and not attisdropped
        union all
        select concat_ws(' ', conname, pg_get_constraintdef(oid)) from pg_constraint
        where conrelid = 'user_preference'::regclass
        order by line
      `.execute(owner)
    ).rows

  /** Всё, что было сохранено до миграции. */
  const rows = async () => ({
    preferences: await owner
      .selectFrom('user_preference')
      .select(['user_id', 'language', 'date_format', 'time_format', 'updated_at'])
      .execute(),
    reminders: await owner.selectFrom('notification_setting').selectAll().execute(),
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

    const project = await createProject(owner, { code: 'next-task', name: 'Проєкт' })
    await owner
      .insertInto('user')
      .values({ id: 'member', name: 'Олена', email: 'member@example.test' })
      .execute()
    const role = await owner
      .selectFrom('role')
      .select('id')
      .where('project_id', '=', project.id)
      .limit(1)
      .executeTakeFirstOrThrow()
    await owner
      .insertInto('project_member')
      .values({ project_id: project.id, user_id: 'member', role_id: role.id })
      .execute()
    await owner
      .insertInto('user_preference')
      .values({ user_id: 'member', language: 'ru', date_format: 'us', time_format: '12h' })
      .execute()
    await owner
      .insertInto('notification_setting')
      .values({ project_id: project.id, user_id: 'member', reminder_minutes: 5, morning_hour: 7 })
      .execute()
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
      .select(['next_task_prompt', 'next_task_days'])
      .executeTakeFirstOrThrow()

  it('у сохранённых настроек — прежнее поведение, остальное цело', async () => {
    expect(await saved()).toEqual({ next_task_prompt: true, next_task_days: 1 })
    expect(await rows()).toEqual(previousRows)
  })

  it('роль приложения меняет оба значения; срок — от 0 до 30', async () => {
    const set = (values: { next_task_prompt?: boolean; next_task_days?: number }) =>
      app.updateTable('user_preference').set(values).where('user_id', '=', 'member').execute()
    for (const days of [0, 30]) {
      await set({ next_task_prompt: false, next_task_days: days })
      expect(await saved()).toEqual({ next_task_prompt: false, next_task_days: days })
    }
    for (const days of [-1, 31]) {
      await expect(set({ next_task_days: days })).rejects.toThrow(
        /user_preference_next_task_days_range/,
      )
    }
  })

  it('откат возвращает прежнюю схему, настройки и напоминания целы; повторно применяется', async () => {
    const current = await shape()
    await migrateTo(before)
    expect(await shape()).toEqual(previousShape)
    expect(await rows()).toEqual(previousRows)
    await migrateTo(MIGRATION)
    expect(await shape()).toEqual(current)
    expect(await saved()).toEqual({ next_task_prompt: true, next_task_days: 1 })
  })
})
