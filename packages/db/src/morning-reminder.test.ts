import { randomBytes } from 'node:crypto'
import { type Insertable, type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDb, type Database } from './index.ts'
import { createMigrator } from './migrate.ts'
import { createProject, withProject } from './project.ts'
import type { NotificationTable } from './schema.ts'
import { startTestDatabase, type TestDatabase } from './testing/index.ts'

// Утреннее напоминание (тикет crm-tasks/18, миграция 0085_morning_reminder): форму вида и час держит
// база, чужой проект их не видит и не пишет, откат удаляет только этот вид и возвращает схему 0084.

const MIGRATION = '0085_morning_reminder'
const APP_USER = 'alpi_test_morning_reminder'

describe('утреннее напоминание (0085_morning_reminder)', () => {
  let testDb: TestDatabase
  let owner: Kysely<Database>
  let app: Kysely<Database>
  let before: string
  let project: string
  let other: string

  /** Столбцы, проверки и права роли приложения обеих таблиц. */
  const shape = async () =>
    (
      await sql<{ line: string }>`
        select concat_ws(' ', attrelid::regclass, attname, format_type(atttypid, atttypmod), attacl::text) as line
        from pg_attribute
        where attrelid in ('notification'::regclass, 'notification_setting'::regclass)
          and attnum > 0 and not attisdropped
        union all
        select concat_ws(' ', conrelid::regclass, conname, pg_get_constraintdef(oid)) from pg_constraint
        where conrelid in ('notification'::regclass, 'notification_setting'::regclass)
        order by line
      `.execute(owner)
    ).rows

  async function migrateTo(name: string) {
    expect((await createMigrator(owner).migrateTo(name)).error).toBeUndefined()
  }

  const insert = (values: Partial<Insertable<NotificationTable>>, context = project) =>
    withProject(app, context, (trx) =>
      trx
        .insertInto('notification')
        .values({
          project_id: project,
          user_id: 'member',
          kind: 'task_morning',
          count: 6,
          task_day: '2026-12-10',
          ...values,
        })
        .execute(),
    )

  const setting = (values: { morning_hour?: number | null; morning_sent_on?: string }) =>
    withProject(app, project, (trx) =>
      trx.updateTable('notification_setting').set(values).executeTakeFirstOrThrow(),
    )

  let previous: Awaited<ReturnType<typeof shape>>

  beforeAll(async () => {
    testDb = await startTestDatabase()
    owner = createDb(testDb.connectionString)
    const all = (await createMigrator(owner).getMigrations()).map((m) => m.name)
    before = all[all.indexOf(MIGRATION) - 1] ?? ''
    await migrateTo(before)
    previous = await shape()
    project = (await createProject(owner, { code: 'morning-a', name: 'Проєкт A' })).id
    other = (await createProject(owner, { code: 'morning-b', name: 'Проєкт B' })).id
    await owner
      .insertInto('user')
      .values({ id: 'member', name: 'Олена', email: 'member@example.test' })
      .execute()
    for (const project_id of [project, other]) {
      const role = await owner
        .selectFrom('role')
        .select('id')
        .where('project_id', '=', project_id)
        .limit(1)
        .executeTakeFirstOrThrow()
      await owner
        .insertInto('project_member')
        .values({ project_id, user_id: 'member', role_id: role.id })
        .execute()
      // Настройка, сохранённая до миграции.
      await owner
        .insertInto('notification_setting')
        .values({ project_id, user_id: 'member', reminder_minutes: 5 })
        .execute()
    }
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

  it('прежняя настройка получает 9 часов, минуты целы; час — 0–23 или выключен', async () => {
    const saved = () =>
      withProject(app, project, (trx) =>
        trx
          .selectFrom('notification_setting')
          .select(['reminder_minutes', 'morning_hour', 'morning_sent_on'])
          .execute(),
      )
    expect(await saved()).toEqual([{ reminder_minutes: 5, morning_hour: 9, morning_sent_on: null }])
    for (const hour of [0, 23, null]) await setting({ morning_hour: hour })
    for (const hour of [-1, 24]) {
      await expect(setting({ morning_hour: hour })).rejects.toThrow(
        /notification_setting_morning_hour_range/,
      )
    }
  })

  it('форма: день обязателен, без начала и автора; у остальных видов дня нет', async () => {
    await insert({})
    await expect(insert({ task_day: null })).rejects.toThrow(/notification_morning_shape/)
    await expect(insert({ task_start_at: new Date() })).rejects.toThrow(
      /notification_morning_shape/,
    )
    await expect(insert({ actor_user_id: 'member' })).rejects.toThrow(/notification_morning_shape/)
    await expect(insert({ count: 1 })).rejects.toThrow(/notification_task_or_count/)
    const assigned = { kind: 'task_assigned', actor_user_id: 'member' }
    await expect(insert(assigned)).rejects.toThrow(/notification_morning_shape/)
    await insert({ ...assigned, task_day: null })
    await expect(insert({ kind: 'unknown' })).rejects.toThrow(/notification_kind_values/)
  })

  it('изоляция: чужой проект не видит и не пишет ни уведомление, ни отметку дня', async () => {
    const seen = (context: string) =>
      withProject(app, context, (trx) =>
        trx.selectFrom('notification').select('id').where('kind', '=', 'task_morning').execute(),
      )
    expect(await seen(project)).toHaveLength(1)
    expect(await seen(other)).toEqual([])
    await expect(insert({}, other)).rejects.toThrow(/row-level security/)
    expect((await setting({ morning_sent_on: '2026-12-10' })).numUpdatedRows).toBe(1n)
    const marked = await owner
      .selectFrom('notification_setting')
      .select('project_id')
      .where('morning_sent_on', 'is not', null)
      .execute()
    expect(marked).toEqual([{ project_id: project }])
  })

  it('откат удаляет только этот вид и возвращает схему 0084; повторно применяется', async () => {
    const current = await shape()
    await migrateTo(before)
    expect(await shape()).toEqual(previous)
    expect(await owner.selectFrom('notification').select('kind').execute()).toEqual([
      { kind: 'task_assigned' },
    ])
    await migrateTo(MIGRATION)
    expect(await shape()).toEqual(current)
    await insert({})
  })
})
