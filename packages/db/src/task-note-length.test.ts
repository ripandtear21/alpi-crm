import type { Kysely } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDb, type Database } from './index.ts'
import { createMigrator } from './migrate.ts'
import { createProject } from './project.ts'
import { startTestDatabase, type TestDatabase } from './testing/index.ts'

// Заметка задачи до 100 000 символов (тикет crm-deals/24, миграция 0071_task_note_length): прежние
// задачи целы, откат отказывает, пока есть более длинная заметка, — и у задачи в корзине. Имена —
// выдуманные.

const MIGRATION = '0071_task_note_length'

describe(`предел заметки задачи (${MIGRATION})`, () => {
  let testDb: TestDatabase
  let db: Kysely<Database>
  let project: string
  let typeId: string
  /** Миграция перед 0071: номера соседних тикетов сливаются отдельно. */
  let before: string

  beforeAll(async () => {
    testDb = await startTestDatabase()
    db = createDb(testDb.connectionString)
    const names = (await createMigrator(db).getMigrations()).map(({ name }) => name)
    before = names[names.indexOf(MIGRATION) - 1] ?? ''
    await migrateTo(before)
    await db
      .insertInto('user')
      .values({ id: 'author', name: 'Вигаданий Автор', email: 'author@example.com' })
      .execute()
    project = (await createProject(db, { code: 'main', name: 'Проєкт' })).id
    await db
      .insertInto('project_member')
      .values({
        project_id: project,
        user_id: 'author',
        role_id: (
          await db
            .selectFrom('role')
            .select('id')
            .where('project_id', '=', project)
            .limit(1)
            .executeTakeFirstOrThrow()
        ).id,
      })
      .execute()
    typeId = (
      await db
        .insertInto('task_type')
        .values({ project_id: project, name: 'Дзвінок (довжина)', icon: 'call', sort: 100 })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id
  })

  afterAll(async () => {
    await db?.destroy()
    await testDb?.stop()
  })

  async function migrateTo(name: string): Promise<void> {
    expect((await createMigrator(db).migrateTo(name)).error).toBeUndefined()
  }

  const insertTask = async (length: number, deleted = false) =>
    (
      await db
        .insertInto('task')
        .values({
          project_id: project,
          type_id: typeId,
          subject: 'Дзвінок',
          start_date: '2026-12-24',
          end_date: '2026-12-24',
          owner_id: 'author',
          created_by: 'author',
          note: 'ї'.repeat(length),
          ...(deleted ? { deleted_at: new Date() } : {}),
        })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id

  const lengths = async () =>
    (await db.selectFrom('task').select('note').execute())
      .map(({ note }) => note?.length ?? 0)
      .sort((a, b) => a - b)

  it('вперёд — 100 000; назад — отказ при длинной заметке, иначе снова 20 000', async () => {
    await insertTask(20_000)
    await expect(insertTask(20_001)).rejects.toThrow(/task_note_valid/)

    await migrateTo(MIGRATION)
    expect(await lengths()).toEqual([20_000])
    const long = await insertTask(100_000)
    const trashed = await insertTask(20_001, true)
    await expect(insertTask(100_001)).rejects.toThrow(/task_note_valid/)

    const blocked = await createMigrator(db).migrateTo(before)
    expect(String(blocked.error)).toMatch(/2 заметок задач длиннее 20 000/)
    // Отказ ничего не изменил: предел новый, заметки целы.
    expect(await lengths()).toEqual([20_000, 20_001, 100_000])

    await db.deleteFrom('task').where('id', '=', long).execute()
    expect(String((await createMigrator(db).migrateTo(before)).error)).toMatch(/1 заметок/)
    await db.deleteFrom('task').where('id', '=', trashed).execute()
    await migrateTo(before)
    expect(await lengths()).toEqual([20_000])
    await expect(insertTask(20_001)).rejects.toThrow(/task_note_valid/)
    await migrateTo(MIGRATION)
  })
})
