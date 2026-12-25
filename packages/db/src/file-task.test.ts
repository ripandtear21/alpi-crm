import { randomBytes, randomUUID } from 'node:crypto'
import { type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDb, type Database } from './index.ts'
import { createMigrator, migrateToLatest } from './migrate.ts'
import { createProject, withProject } from './project.ts'
import { startTestDatabase, type TestDatabase } from './testing/index.ts'

// Файлы задачи (тикет crm-pipedrive-sync/46, миграция 0094_file_task): прежние файлы не меняются,
// запись у файла ровно одна и своего проекта, задача уносит файлы с собой, файл задачи время сделки не
// сдвигает, откат с файлами задач отказывает и ничего не меняет. Названия — выдуманные.

const MIGRATION = '0094_file_task'
const APP_USER = 'alpi_test_file_task'

interface Records {
  deal: string
  contact: string
  organization: string
  task: string
}

describe('файлы задачи (0094_file_task)', () => {
  let testDb: TestDatabase
  let owner: Kysely<Database>
  let app: Kysely<Database>
  let before: string
  let project: string
  let other: string
  const records = new Map<string, Records>()
  const types = new Map<string, string>()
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
    project = (await createProject(owner, { code: 'task-files-a', name: 'Проєкт A' })).id
    other = (await createProject(owner, { code: 'task-files-b', name: 'Проєкт B' })).id
    for (const id of [project, other]) records.set(id, await createRecords(id))
  })

  afterAll(async () => {
    await app?.destroy()
    await owner?.destroy()
    await testDb?.stop()
  })

  /** Сделка с контактом, организацией и задачей; столбцы — без returning всей строки. */
  async function createRecords(id: string): Promise<Records> {
    await sql`
      insert into project_member (project_id, user_id, role_id)
      select ${id}::uuid, 'author', r.id from role r where r.project_id = ${id}::uuid limit 1
    `.execute(owner)
    const type = await owner
      .insertInto('task_type')
      .values({ project_id: id, name: 'Дзвінок', icon: 'call' })
      .returning('id')
      .executeTakeFirstOrThrow()
    types.set(id, type.id)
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
    return {
      deal: deal.id,
      contact: contact.id,
      organization: organization.id,
      task: await createTask(id, deal.id),
    }
  }

  async function createTask(id: string, deal: string | null): Promise<string> {
    const task = await owner
      .insertInto('task')
      .values({
        project_id: id,
        type_id: types.get(id) ?? '',
        subject: 'Дзвінок',
        start_date: '2026-12-10',
        end_date: '2026-12-10',
        owner_id: 'author',
        created_by: 'author',
        deal_id: deal,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return task.id
  }

  const own = (id = project) => records.get(id) as Records

  /** Файл-ссылка у записи `target` проекта `project` ролью приложения. */
  async function file(target: Record<string, string>): Promise<string> {
    counter += 1
    const id = randomUUID()
    await withProject(app, project, (trx) =>
      trx
        .insertInto('file')
        .values({
          id,
          project_id: project,
          deal_id: null,
          contact_id: null,
          organization_id: null,
          name: `Файл ${counter}`,
          external_url: 'https://drive.example.com/file',
          author_id: 'author',
          ...target,
        })
        .execute(),
    )
    return id
  }

  const rows = () => owner.selectFrom('file').selectAll().orderBy('id').execute()

  it('вперёд: прежние файлы те же, таблица не переписывается', async () => {
    const { deal, contact, organization } = own()
    await file({ deal_id: deal })
    await file({ contact_id: contact })
    await file({ organization_id: organization })
    const node = async () =>
      (await sql<{ f: string }>`select pg_relation_filenode('file')::text as f`.execute(owner))
        .rows[0]?.f
    const [kept, was] = [await rows(), await node()]
    await migrateToLatest(owner)
    expect(await node()).toBe(was)
    expect(await rows()).toEqual(kept.map((row) => ({ ...row, task_id: null })))
  })

  it('запись у файла ровно одна и своего проекта', async () => {
    const { deal, task } = own()
    const id = await file({ task_id: task })
    expect((await rows()).find((row) => row.id === id)).toMatchObject({
      task_id: task,
      deal_id: null,
    })
    await expect(file({})).rejects.toMatchObject({ constraint: 'file_one_target' })
    await expect(file({ task_id: task, deal_id: deal })).rejects.toMatchObject({
      constraint: 'file_one_target',
    })
    await expect(file({ task_id: own(other).task })).rejects.toMatchObject({
      constraint: 'file_task_fkey',
    })
    const seen = (inside: string) =>
      withProject(app, inside, (trx) =>
        trx.selectFrom('file').select('id').where('id', '=', id).execute(),
      )
    expect(await seen(project)).toEqual([{ id }])
    expect(await seen(other)).toEqual([])
  })

  it('файл задачи не сдвигает время её сделки, файл сделки — сдвигает', async () => {
    const { deal, task } = own()
    const touched = async () => {
      const row = await owner
        .selectFrom('deal')
        .select('updated_at')
        .where('id', '=', deal)
        .executeTakeFirstOrThrow()
      return new Date(row.updated_at).getTime()
    }
    const was = await touched()
    await file({ task_id: task })
    expect(await touched()).toBe(was)
    await file({ deal_id: deal })
    expect(await touched()).toBeGreaterThan(was)
  })

  it('стёртая задача уносит свои файлы, остальные на месте', async () => {
    const task = await createTask(project, null)
    const gone = await file({ task_id: task })
    const kept = (await rows()).filter((row) => row.id !== gone)
    await owner.deleteFrom('task').where('id', '=', task).execute()
    expect(await rows()).toEqual(kept)
  })

  it('назад: с файлами задач — отказ с их числом, данные те же; без них — откат и снова вперёд', async () => {
    const kept = await rows()
    const count = kept.filter((row) => row.task_id !== null).length
    expect(count).toBeGreaterThan(0)
    const refused = await createMigrator(owner).migrateTo(before)
    expect(String(refused.error)).toContain(`файлов у задач — ${count}`)
    expect(await rows()).toEqual(kept)

    await owner.deleteFrom('file').where('task_id', 'is not', null).execute()
    const others = await rows()
    expect((await createMigrator(owner).migrateTo(before)).error).toBeUndefined()
    expect(await rows()).toEqual(others.map(({ task_id: _, ...row }) => row))
    await expect(
      sql`insert into file (id, project_id, name, external_url, author_id)
          values (gen_random_uuid(), ${project}, 'Файл', 'https://drive.example.com/file',
            'author')`.execute(owner),
    ).rejects.toMatchObject({ constraint: 'file_one_target' })
    await migrateToLatest(owner)
    expect(await rows()).toEqual(others)
  })
})
