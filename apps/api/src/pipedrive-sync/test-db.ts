// Только для тестов синхронизации с Pipedrive: настоящий PostgreSQL (embedded-postgres) с
// миграциями packages/db, подключение ролью приложения (член alpi_app, без BYPASSRLS) и два
// проекта — в каждом воронка с двумя этапами. Данные выдуманные.

import { randomBytes } from 'node:crypto'
import { createDb, type Database, migrateToLatest } from '@alpi/db'
import { startTestDatabase } from '@alpi/db/testing'
import { type Kysely, sql } from 'kysely'

export interface SyncProject {
  id: string
  pipelineId: string
  /** Этапы воронки по порядку. */
  stages: [string, string]
}

export interface SyncDatabase {
  /** Служебное подключение (владелец таблиц): подготовка и проверки теста. */
  owner: Kysely<Database>
  /** Роль приложения: ею идёт запись синхронизации. */
  appDb: Kysely<Database>
  projects: { a: SyncProject; b: SyncProject }
  /** Автор заметок. */
  userId: string
  /** Новый контакт проекта — служебной ролью. */
  createContact(project: SyncProject): Promise<string>
  /**
   * Новая сделка на первом этапе проекта со своим контактом (у контакта одна открытая сделка,
   * deal_one_open_per_contact) — служебной ролью.
   */
  createDeal(project: SyncProject, title?: string): Promise<string>
  stop(): Promise<void>
}

export async function startSyncDatabase(appUser: string): Promise<SyncDatabase> {
  const testDb = await startTestDatabase()
  const owner = createDb(testDb.connectionString)
  await migrateToLatest(owner)
  const password = randomBytes(16).toString('hex')
  await sql`create role ${sql.id(appUser)} login password ${sql.lit(password)} in role alpi_app`.execute(
    owner,
  )
  const url = new URL(testDb.connectionString)
  url.username = appUser
  url.password = password
  const appDb = createDb(url.href)

  const userId = 'sync-author'
  await owner
    .insertInto('user')
    .values({ id: userId, name: 'Автор', email: 'sync-author@example.test' })
    .execute()

  async function seedProject(code: string): Promise<SyncProject> {
    const { id } = await owner
      .insertInto('project')
      .values({ code, name: code })
      .returning('id')
      .executeTakeFirstOrThrow()
    const pipeline = await owner
      .insertInto('pipeline')
      .values({ project_id: id, code: 'sync', name: 'Синхронізація', position: 90 })
      .returning('id')
      .executeTakeFirstOrThrow()
    const rows = await owner
      .insertInto('stage')
      .values([
        { project_id: id, pipeline_id: pipeline.id, name: 'Новий', position: 1 },
        { project_id: id, pipeline_id: pipeline.id, name: 'Зустріч', position: 2 },
      ])
      .returning(['id', 'position'])
      .execute()
    const stage = (position: number) => rows.find((r) => r.position === position)?.id ?? ''
    return { id, pipelineId: pipeline.id, stages: [stage(1), stage(2)] }
  }

  const projects = { a: await seedProject('sync-a'), b: await seedProject('sync-b') }

  async function createContact(project: SyncProject): Promise<string> {
    const contact = await owner
      .insertInto('contact')
      .values({ project_id: project.id, first_name: 'Вигадана', last_name: 'Особа' })
      .returning('id')
      .executeTakeFirstOrThrow()
    return contact.id
  }

  async function createDeal(project: SyncProject, title = 'Угода'): Promise<string> {
    const deal = await owner
      .insertInto('deal')
      .values({
        project_id: project.id,
        title,
        pipeline_id: project.pipelineId,
        stage_id: project.stages[0],
        primary_contact_id: await createContact(project),
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return deal.id
  }

  return {
    owner,
    appDb,
    projects,
    userId,
    createContact,
    createDeal,
    async stop() {
      await appDb.destroy()
      await owner.destroy()
      await testDb.stop()
    },
  }
}
