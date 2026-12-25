import { randomBytes, randomUUID } from 'node:crypto'
import { type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDb, type Database } from './index.ts'
import { createMigrator, migrateToLatest } from './migrate.ts'
import { createProject, withProject } from './project.ts'
import { startTestDatabase, type TestDatabase } from './testing/index.ts'

// Должность, день рождения, место задачи и файл-ссылка (тикет crm-deals/23, миграция
// 0079_fields_from_pipedrive): прежние строки не меняются, роль приложения пишет новые столбцы
// только в своём проекте, откат с данными отказывает. Данные выдуманные.

const MIGRATION = '0079_fields_from_pipedrive'
const APP_USER = 'alpi_test_fields_from_pipedrive'
const CHECK_VIOLATION = '23514'
const NOT_ALLOWED = '42501'

describe('поля из Pipedrive (0079_fields_from_pipedrive)', () => {
  let testDb: TestDatabase
  let owner: Kysely<Database>
  let app: Kysely<Database>
  let before: string
  const projects: string[] = []
  const types = new Map<string, string>()

  beforeAll(async () => {
    testDb = await startTestDatabase()
    owner = createDb(testDb.connectionString)
    // Последняя миграция перед 0079 в этой ветке: номера соседних тикетов сливаются отдельно.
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
    await sql`
      insert into "user" (id, name, email) values ('user-1', 'Олена', 'olena@example.com')
    `.execute(owner)
    for (const code of ['fields-a', 'fields-b']) {
      const { id } = await createProject(owner, { code, name: `Проєкт ${code}` })
      projects.push(id)
      await sql`
        insert into project_member (project_id, user_id, role_id)
        select ${id}::uuid, 'user-1', r.id from role r where r.project_id = ${id}::uuid limit 1
      `.execute(owner)
      const type = await owner
        .insertInto('task_type')
        .values({ project_id: id, name: 'Зустріч', icon: 'meeting' })
        .returning('id')
        .executeTakeFirstOrThrow()
      types.set(id, type.id)
    }
  })

  afterAll(async () => {
    await app?.destroy()
    await owner?.destroy()
    await testDb?.stop()
  })

  const [a, b] = [() => projects[0] ?? '', () => projects[1] ?? '']

  const contact = (project: string, set: { job_title?: string; birthday?: string } = {}) =>
    withProject(app, project, (trx) =>
      trx
        .insertInto('contact')
        .values({ project_id: project, first_name: 'Марія', ...set })
        .returning('id')
        .executeTakeFirstOrThrow(),
    ).then((row) => row.id)

  const task = (project: string, location?: string) =>
    withProject(app, project, (trx) =>
      trx
        .insertInto('task')
        .values({
          project_id: project,
          type_id: types.get(project) ?? '',
          subject: 'Зустріч',
          start_date: '2026-12-10',
          end_date: '2026-12-10',
          owner_id: 'user-1',
          created_by: 'user-1',
          ...(location === undefined ? {} : { location }),
        })
        .returning('id')
        .executeTakeFirstOrThrow(),
    ).then((row) => row.id)

  /** Файл контакта ролью приложения: содержимое или ссылка — как задано в `set`. */
  const file = (
    project: string,
    contactId: string,
    set: {
      content_type: string | null
      size: number | null
      storage_key: string | null
      external_url?: string
    },
  ) => {
    const id = randomUUID()
    return withProject(app, project, (trx) =>
      trx
        .insertInto('file')
        .values({
          id,
          project_id: project,
          contact_id: contactId,
          name: 'Програма',
          author_id: 'user-1',
          ...set,
        })
        .execute(),
    ).then(() => id)
  }
  const content = (project: string) => ({
    content_type: 'application/pdf',
    size: 10,
    storage_key: `${project}/${randomUUID()}`,
  })
  const link = (external_url: string) => ({
    content_type: null,
    size: null,
    storage_key: null,
    external_url,
  })

  const dump = async () => ({
    contacts: await owner.selectFrom('contact').selectAll().orderBy('id').execute(),
    tasks: await owner.selectFrom('task').selectAll().orderBy('id').execute(),
    files: await owner.selectFrom('file').selectAll().orderBy('id').execute(),
  })

  it('вперёд: прежние строки те же, новые поля пусты', async () => {
    const person = await contact(a())
    await task(a())
    await file(a(), person, content(a()))
    const old = await dump()

    await migrateToLatest(owner)
    const now = await dump()
    expect(now.contacts).toEqual(
      old.contacts.map((r) => ({
        ...r,
        job_title: null,
        birthday: null,
        deleted_by_api_key_id: null,
      })),
    )
    expect(now.tasks).toEqual(old.tasks.map((r) => ({ ...r, location: null })))
    expect(now.files).toEqual(
      old.files.map((r) => ({
        ...r,
        external_url: null,
        author_api_key_id: null,
        deleted_by_api_key_id: null,
        task_id: null,
      })),
    )
  })

  it('роль приложения пишет новые поля; чужой проект их не видит и не меняет', async () => {
    const person = await contact(a(), { job_title: 'Директорка', birthday: '1990-03-25' })
    const meeting = await task(a(), 'вул. Прикладна, 1')
    await file(a(), person, link('https://files.example.com/program'))

    const read = (project: string) =>
      withProject(app, project, async (trx) => ({
        contacts: await trx
          .selectFrom('contact')
          .select(['job_title', sql<string>`to_char(birthday, 'YYYY-MM-DD')`.as('birthday')])
          .where('job_title', 'is not', null)
          .execute(),
        tasks: await trx.selectFrom('task').select('location').where('id', '=', meeting).execute(),
        files: await trx
          .selectFrom('file')
          .select('external_url')
          .where('external_url', 'is not', null)
          .execute(),
      }))
    expect(await read(a())).toEqual({
      contacts: [{ job_title: 'Директорка', birthday: '1990-03-25' }],
      tasks: [{ location: 'вул. Прикладна, 1' }],
      files: [{ external_url: 'https://files.example.com/program' }],
    })
    expect(await read(b())).toEqual({ contacts: [], tasks: [], files: [] })

    const updated = await withProject(app, b(), async (trx) => [
      await trx
        .updateTable('contact')
        .set({ job_title: 'Чужа', birthday: null })
        .where('id', '=', person)
        .executeTakeFirst(),
      await trx
        .updateTable('task')
        .set({ location: 'Чуже' })
        .where('id', '=', meeting)
        .executeTakeFirst(),
    ])
    expect(updated.map((r) => r.numUpdatedRows)).toEqual([0n, 0n])
  })

  it('файл — либо содержимое, либо ссылка https; адрес ссылки не меняется', async () => {
    const person = await contact(a())
    const refused = [
      link('http://files.example.com/a'),
      link(`https://files.example.com/${'a'.repeat(2048)}`),
      { ...content(a()), external_url: 'https://files.example.com/a' },
      { ...content(a()), storage_key: null },
      { content_type: null, size: null, storage_key: null },
    ]
    for (const set of refused) {
      await expect(file(a(), person, set)).rejects.toMatchObject({ code: CHECK_VIOLATION })
    }
    const id = await file(a(), person, link('https://files.example.com/a'))
    await expect(
      withProject(app, a(), (trx) =>
        sql`update file set external_url = 'https://files.example.com/b' where id = ${id}`.execute(
          trx,
        ),
      ),
    ).rejects.toMatchObject({ code: NOT_ALLOWED })
  })

  it('назад: заполненные поля — отказ с их числом, данные те же; пустые — откат проходит', async () => {
    const all = await dump()
    const refused = await createMigrator(owner).migrateTo(before)
    expect(String(refused.error)).toContain(
      'контактов с должностью или днём рождения — 1, задач с местом — 1, файлов-ссылок — 2',
    )
    expect(await dump()).toEqual(all)

    // Осталось хоть одно — тоже отказ.
    await owner.updateTable('contact').set({ job_title: null }).execute()
    await owner.updateTable('task').set({ location: null }).execute()
    await owner.deleteFrom('file').where('external_url', 'is not', null).execute()
    const again = await createMigrator(owner).migrateTo(before)
    expect(String(again.error)).toContain('контактов с должностью или днём рождения — 1')

    await owner.updateTable('contact').set({ birthday: null }).execute()
    expect((await createMigrator(owner).migrateTo(before)).error).toBeUndefined()
    await expect(
      file(a(), await contact(a()), { content_type: null, size: null, storage_key: null }),
    ).rejects.toMatchObject({ code: '23502' })
    await migrateToLatest(owner)
    await contact(a(), { job_title: 'Менеджер' })
  })
})
