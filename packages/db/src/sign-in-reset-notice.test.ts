import { randomBytes } from 'node:crypto'
import { type Insertable, type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDb, type Database } from './index.ts'
import { createMigrator } from './migrate.ts'
import { createProject, withProject } from './project.ts'
import type { NotificationTable } from './schema.ts'
import { startTestDatabase, type TestDatabase } from './testing/index.ts'

// Вид уведомления «ваш вход скинуто» (тикет crm-build/31, миграция 0084_sign_in_reset_notice): форму
// держит база, чужой проект его не видит и не пишет, откат удаляет только этот вид и возвращает проверки
// 0083.

const MIGRATION = '0084_sign_in_reset_notice'
const APP_USER = 'alpi_test_sign_in_reset_notice'

describe('уведомление о сбросе входа (0084_sign_in_reset_notice)', () => {
  let testDb: TestDatabase
  let owner: Kysely<Database>
  let app: Kysely<Database>
  let before: string
  let project: string
  let other: string

  const checks = async () =>
    (
      await sql<{ name: string; definition: string }>`
        select conname as name, pg_get_constraintdef(oid) as definition from pg_constraint
        where conrelid = 'notification'::regclass and contype = 'c' order by conname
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
          kind: 'sign_in_reset',
          actor_user_id: 'admin',
          ...values,
        })
        .execute(),
    )

  let previous: Awaited<ReturnType<typeof checks>>

  beforeAll(async () => {
    testDb = await startTestDatabase()
    owner = createDb(testDb.connectionString)
    const all = (await createMigrator(owner).getMigrations()).map((m) => m.name)
    before = all[all.indexOf(MIGRATION) - 1] ?? ''
    await migrateTo(before)
    previous = await checks()
    await migrateTo(MIGRATION)
    const password = randomBytes(16).toString('hex')
    await sql`create role ${sql.id(APP_USER)} login password ${sql.lit(password)} in role alpi_app`.execute(
      owner,
    )
    const url = new URL(testDb.connectionString)
    url.username = APP_USER
    url.password = password
    app = createDb(url.href)
    project = (await createProject(owner, { code: 'reset-a', name: 'Проєкт A' })).id
    other = (await createProject(owner, { code: 'reset-b', name: 'Проєкт B' })).id
    await owner
      .insertInto('user')
      .values([
        { id: 'member', name: 'Олена', email: 'member@example.test' },
        { id: 'admin', name: 'Адміністратор', email: 'admin@example.test' },
      ])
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
    }
  }, 120_000)

  afterAll(async () => {
    await app?.destroy()
    await owner?.destroy()
    await testDb?.stop()
  })

  it('форма: автор-пользователь, без задачи, счётчик 1', async () => {
    await insert({})
    await expect(insert({ actor_user_id: null })).rejects.toThrow(
      /notification_sign_in_reset_shape/,
    )
    await expect(insert({ count: 2 })).rejects.toThrow(/notification_sign_in_reset_shape/)
    await expect(insert({ task_start_at: new Date() })).rejects.toThrow(
      /notification_sign_in_reset_shape/,
    )
    // Прежние виды без задачи по-прежнему требуют счётчик больше 1.
    await expect(insert({ kind: 'task_assigned' })).rejects.toThrow(/notification_task_or_count/)
    await expect(insert({ kind: 'unknown' })).rejects.toThrow(/notification_kind_values/)
  })

  it('изоляция: из другого проекта уведомление не видно и не пишется', async () => {
    const seen = (context: string) =>
      withProject(app, context, (trx) =>
        trx.selectFrom('notification').select('id').where('kind', '=', 'sign_in_reset').execute(),
      )
    expect((await seen(project)).length).toBe(1)
    expect(await seen(other)).toEqual([])
    await expect(insert({}, other)).rejects.toThrow(/row-level security/)
  })

  it('откат удаляет только этот вид и возвращает проверки 0083; повторно применяется', async () => {
    await insert({ kind: 'task_assigned', count: 2 })
    await migrateTo(before)
    expect(await checks()).toEqual(previous)
    const left = await owner.selectFrom('notification').select('kind').execute()
    expect(left).toEqual([{ kind: 'task_assigned' }])
    await migrateTo(MIGRATION)
    await insert({})
  })
})
