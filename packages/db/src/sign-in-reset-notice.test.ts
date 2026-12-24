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
// 0083. Там же — принятые коды второго фактора, email в Pipedrive у ссылок и уникальность email.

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

  /** Уникальность email и что у ссылок и у входа есть, кроме уведомлений. */
  const shape = async () =>
    (
      await sql<{ emailKey: string; constraint: boolean; linkEmail: boolean; codes: boolean }>`
        select
          (select indexdef from pg_indexes
            where schemaname = 'public' and indexname = 'user_email_key') as "emailKey",
          exists (select from pg_constraint where conname = 'user_email_key') as constraint,
          exists (select from pg_attribute where attrelid = 'external_link'::regclass
            and attname = 'source_email' and not attisdropped) as "linkEmail",
          to_regclass('accepted_code') is not null as codes
      `.execute(owner)
    ).rows[0]

  let previous: Awaited<ReturnType<typeof checks>>
  let previousShape: Awaited<ReturnType<typeof shape>>

  beforeAll(async () => {
    testDb = await startTestDatabase()
    owner = createDb(testDb.connectionString)
    const all = (await createMigrator(owner).getMigrations()).map((m) => m.name)
    before = all[all.indexOf(MIGRATION) - 1] ?? ''
    await migrateTo(before)
    previous = await checks()
    previousShape = await shape()
    project = (await createProject(owner, { code: 'reset-a', name: 'Проєкт A' })).id
    other = (await createProject(owner, { code: 'reset-b', name: 'Проєкт B' })).id
    await owner
      .insertInto('user')
      .values([
        { id: 'member', name: 'Олена', email: 'Member@example.test' },
        { id: 'admin', name: 'Адміністратор', email: 'admin@example.test' },
      ])
      .execute()
    // Ссылки, записанные до миграции.
    const links = [
      { project_id: project, source: 'pipedrive', entity_type: 'user', entity_id: 'member' },
      { project_id: other, source: 'pipedrive', entity_type: 'user', entity_id: 'member' },
      { project_id: project, source: 'other', entity_type: 'user', entity_id: 'admin' },
      { project_id: project, source: 'pipedrive', entity_type: 'deal', entity_id: 'member' },
    ]
    await owner
      .insertInto('external_link')
      .values(links.map((row) => ({ ...row, external_id: '31' })))
      .execute()
    await migrateTo(MIGRATION)
    const password = randomBytes(16).toString('hex')
    await sql`create role ${sql.id(APP_USER)} login password ${sql.lit(password)} in role alpi_app`.execute(
      owner,
    )
    const url = new URL(testDb.connectionString)
    url.username = APP_USER
    url.password = password
    app = createDb(url.href)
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

  it('email в Pipedrive: у прежних ссылок `user` — email учётной записи; у других записей его нет; чужой проект его не видит', async () => {
    const links = (db: Kysely<Database>) =>
      db
        .selectFrom('external_link')
        .select(['project_id', 'source', 'entity_type', 'source_email'])
        .where('source_email', 'is not', null)
        .orderBy('project_id')
        .execute()
    const link = { source: 'pipedrive', entity_type: 'user', source_email: 'member@example.test' }
    expect(await links(owner)).toEqual(
      [project, other].sort().map((project_id) => ({ ...link, project_id })),
    )
    expect(await withProject(app, project, links)).toEqual([{ ...link, project_id: project }])
    await expect(
      owner
        .updateTable('external_link')
        .set({ source_email: 'x@example.test' })
        .where('entity_type', '=', 'deal')
        .execute(),
    ).rejects.toThrow(/external_link_source_email_user/)
  })

  it('принятый код — один раз на человека; роль приложения пишет и удаляет, но не меняет; email по-прежнему один на всех', async () => {
    const code = { user_id: 'member', code_hash: 'a'.repeat(64), accepted_at: Date.now() }
    const add = (values: typeof code) => app.insertInto('accepted_code').values(values).execute()
    await add(code)
    await expect(add(code)).rejects.toThrow(/accepted_code_pkey/)
    await add({ ...code, user_id: 'admin' })
    await expect(sql`update accepted_code set accepted_at = 0`.execute(app)).rejects.toThrow(
      /permission denied/,
    )
    await app.deleteFrom('accepted_code').where('user_id', '=', 'admin').execute()
    await expect(
      owner
        .insertInto('user')
        .values({ id: 'twin', name: 'Двійник', email: 'admin@example.test' })
        .execute(),
    ).rejects.toThrow(/user_email_key/)
  })

  it('откат удаляет только этот вид и возвращает проверки 0083; повторно применяется', async () => {
    await insert({ kind: 'task_assigned', count: 2 })
    await migrateTo(before)
    expect(await checks()).toEqual(previous)
    expect(await shape()).toEqual(previousShape)
    expect(previousShape).toMatchObject({ constraint: true, linkEmail: false, codes: false })
    const left = await owner.selectFrom('notification').select('kind').execute()
    expect(left).toEqual([{ kind: 'task_assigned' }])
    await migrateTo(MIGRATION)
    await insert({})
  })
})
