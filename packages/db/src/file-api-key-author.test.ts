import { randomBytes } from 'node:crypto'
import { type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDb, type Database } from './index.ts'
import { createMigrator, migrateToLatest } from './migrate.ts'
import { createProject, withProject } from './project.ts'
import { startTestDatabase, type TestDatabase } from './testing/index.ts'

// Ключ API — автор файла и тот, кто убрал запись в корзину (тикет crm-integrations-api/30, миграция
// 0086_file_api_key_author): прежние файлы не меняются, автор ровно один и только своего проекта,
// откат с файлами ключей отказывает и ничего не меняет. Названия — выдуманные.

const MIGRATION = '0086_file_api_key_author'
const APP_USER = 'alpi_test_file_api_key_author'
const TRASHED = ['deal', 'contact', 'organization'] as const

describe('файл ключа API (0086_file_api_key_author)', () => {
  let testDb: TestDatabase
  let owner: Kysely<Database>
  let app: Kysely<Database>
  let before: string
  const keys = new Map<string, string>()
  const records = new Map<string, Record<(typeof TRASHED)[number], string>>()
  let project: string
  let other: string
  let counter = 0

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
    await owner
      .insertInto('user')
      .values({ id: 'author', name: 'Олена Приклад', email: 'olena@example.com' })
      .execute()
    project = (await createProject(owner, { code: 'files-a', name: 'Проєкт A' })).id
    other = (await createProject(owner, { code: 'files-b', name: 'Проєкт B' })).id
    for (const [n, id] of [project, other].entries()) {
      const key = await owner
        .insertInto('api_key')
        .values({
          project_id: id,
          name: `Ключ ${n}`,
          secret_hash: String(n).repeat(64),
          secret_prefix: `prefix0${n}`,
          created_by: 'author',
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      keys.set(id, key.id)
      const pipeline = await owner
        .insertInto('pipeline')
        .values({ project_id: id, code: 'main', name: 'Продажі', position: 1 })
        .returning('id')
        .executeTakeFirstOrThrow()
      const stage = await owner
        .insertInto('stage')
        .values({ project_id: id, pipeline_id: pipeline.id, name: 'Новий', position: 1 })
        .returning('id')
        .executeTakeFirstOrThrow()
      // Столбцы — без returning всей строки: новых столбцов до миграции ещё нет.
      const contact = await owner
        .insertInto('contact')
        .values({ project_id: id, first_name: 'Вигадана' })
        .returning('id')
        .executeTakeFirstOrThrow()
      const organization = await owner
        .insertInto('organization')
        .values({ project_id: id, name: 'Приклад' })
        .returning('id')
        .executeTakeFirstOrThrow()
      const deal = await owner
        .insertInto('deal')
        .values({
          project_id: id,
          title: 'Угода',
          pipeline_id: pipeline.id,
          stage_id: stage.id,
          primary_contact_id: contact.id,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      records.set(id, { deal: deal.id, contact: contact.id, organization: organization.id })
    }
  })

  afterAll(async () => {
    await app?.destroy()
    await owner?.destroy()
    await testDb?.stop()
  })

  const keyOf = (projectId: string) => keys.get(projectId) as string
  const recordOf = (projectId: string, type: (typeof TRASHED)[number]) =>
    records.get(projectId)?.[type] as string

  /** Файл-ссылка у сделки проекта `project` ролью приложения. */
  async function file(author: Record<string, string | null>): Promise<string> {
    counter += 1
    const id = crypto.randomUUID()
    await withProject(app, project, (trx) =>
      trx
        .insertInto('file')
        .values({
          id,
          project_id: project,
          deal_id: recordOf(project, 'deal'),
          name: `Файл ${counter}`,
          external_url: 'https://drive.example.com/file',
          author_id: null,
          ...author,
        })
        .execute(),
    )
    return id
  }

  const rows = () => owner.selectFrom('file').selectAll().orderBy('id').execute()

  it('вперёд: прежние файлы и их автор не меняются, таблица не переписывается', async () => {
    const old = await file({ author_id: 'author' })
    const node = async () =>
      (await sql<{ f: string }>`select pg_relation_filenode('file')::text as f`.execute(owner))
        .rows[0]?.f
    const [kept, was] = [await rows(), await node()]
    await migrateToLatest(owner)
    expect(await node()).toBe(was)
    expect(await rows()).toEqual(
      kept.map((row) => ({
        ...row,
        author_api_key_id: null,
        deleted_by_api_key_id: null,
        task_id: null, // 0094_file_task
      })),
    )
    expect(kept.map((row) => row.id)).toEqual([old])
  })

  it('автор файла — ровно один: пользователь или ключ своего проекта', async () => {
    const id = await file({ author_api_key_id: keyOf(project) })
    expect((await rows()).find((row) => row.id === id)).toMatchObject({
      author_id: null,
      author_api_key_id: keyOf(project),
    })
    await expect(file({})).rejects.toMatchObject({ constraint: 'file_one_author' })
    await expect(
      file({ author_id: 'author', author_api_key_id: keyOf(project) }),
    ).rejects.toMatchObject({ constraint: 'file_one_author' })
    await expect(file({ author_api_key_id: keyOf(other) })).rejects.toMatchObject({
      constraint: 'file_author_api_key_fkey',
    })
  })

  it.each(TRASHED)(
    '%s в корзине от ключа: только своего проекта, только в корзине',
    async (type) => {
      const id = recordOf(project, type)
      const update = (inside: string, set: Record<string, unknown>) =>
        withProject(app, inside, (trx) =>
          trx.updateTable(type).set(set).where('id', '=', id).executeTakeFirst(),
        )
      const trash = { deleted_at: new Date(), deleted_by_api_key_id: keyOf(project) }
      expect((await update(other, { deleted_at: new Date() })).numUpdatedRows).toBe(0n)
      await expect(
        update(project, { ...trash, deleted_by_api_key_id: keyOf(other) }),
      ).rejects.toMatchObject({ constraint: `${type}_deleted_by_api_key_fkey` })
      await expect(
        update(project, { deleted_by_api_key_id: keyOf(project) }),
      ).rejects.toMatchObject({
        constraint: `${type}_deleted_by_api_key_in_trash`,
      })
      await expect(update(project, { ...trash, deleted_by: 'author' })).rejects.toMatchObject({
        constraint: `${type}_deleted_by_api_key_in_trash`,
      })
      await update(project, trash)
      // Вернуть, не убрав ключ, нельзя: забытая отметка спорила бы со следующей корзиной.
      await expect(update(project, { deleted_at: null })).rejects.toMatchObject({
        constraint: `${type}_deleted_by_api_key_in_trash`,
      })
      await update(project, { deleted_at: null, deleted_by_api_key_id: null })
    },
  )

  it('назад: файлы ключей — отказ с их числом, данные те же; без них — откат, прежние файлы на месте', async () => {
    const kept = await rows()
    const refused = await createMigrator(owner).migrateTo(before)
    expect(String(refused.error)).toContain('файлов, приложенных ключами API, — 1')
    expect(await rows()).toEqual(kept)

    await owner.deleteFrom('file').where('author_api_key_id', 'is not', null).execute()
    const users = await rows()
    expect((await createMigrator(owner).migrateTo(before)).error).toBeUndefined()
    expect(await rows()).toEqual(
      users.map(({ author_api_key_id: _, deleted_by_api_key_id: __, task_id: ___, ...row }) => row),
    )
    await expect(
      sql`insert into file (id, project_id, deal_id, name, external_url)
          values (gen_random_uuid(), ${project}, ${recordOf(project, 'deal')}, 'Файл',
            'https://drive.example.com/file')`.execute(owner),
    ).rejects.toMatchObject({ code: '23502' })
    await migrateToLatest(owner)
    expect(await rows()).toEqual(users)
  })
})
