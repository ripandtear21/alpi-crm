import { type Insertable, type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDb, type Database } from './index.ts'
import { createMigrator } from './migrate.ts'
import { createProject } from './project.ts'
import type { TaskTable } from './schema.ts'
import { startTestDatabase, type TestDatabase } from './testing/index.ts'

// Задача без даты (тикет crm-tasks/16, миграция 0072_task_without_date): прежние задачи не
// меняются, стартовый фильтр «без задач» меняется только там, где его не правили, откат с задачами
// без даты отказывает и ничего не меняет. Имена — выдуманные.

const BEFORE = '0070_pipedrive_pipeline_skip'
const MIGRATION = '0072_task_without_date'

const OPEN = { field: 'status', op: 'eq', value: 'open' }
const OLD_FILTER = { and: [OPEN, { field: 'nextTaskDate', op: 'empty' }] }
const NEW_FILTER = { and: [OPEN, { field: 'nextTask', op: 'eq', value: 'none' }] }
const EDITED_FILTER = { and: [{ field: 'nextTaskDate', op: 'empty' }] }

describe('задача без даты (0072_task_without_date)', () => {
  let testDb: TestDatabase
  let db: Kysely<Database>
  let project: string
  /** Проект, в котором стартовый фильтр «без задач» правил человек. */
  let edited: string
  /** Проект, в котором стартовый фильтр «без задач» перенесён из Pipedrive. */
  let imported: string
  let type: string
  let counter = 0

  beforeAll(async () => {
    testDb = await startTestDatabase()
    db = createDb(testDb.connectionString)
    const before = await createMigrator(db).migrateTo(BEFORE)
    expect(before.error).toBeUndefined()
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
        role_id: db
          .selectFrom('role')
          .select('id')
          .where('project_id', '=', project)
          .where('is_admin', '=', true),
      })
      .execute()
    edited = (await createProject(db, { code: 'edited', name: 'Проєкт із правкою' })).id
    await setFilter(edited, EDITED_FILTER)
    imported = (await createProject(db, { code: 'imported', name: 'Проєкт із перенесенням' })).id
    await db
      .updateTable('saved_filter')
      .set({ source_pipedrive_id: 501 })
      .where('project_id', '=', imported)
      .where('builtin_key', '=', 'open_without_tasks')
      .execute()
    type = (
      await db
        .insertInto('task_type')
        .values({ project_id: project, name: 'Справа', icon: 'task', sort: 1 })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id
  })

  afterAll(async () => {
    await db?.destroy()
    await testDb?.stop()
  })

  async function insertTask(dates: Partial<Insertable<TaskTable>>): Promise<string> {
    const { id } = await db
      .insertInto('task')
      .values({
        project_id: project,
        type_id: type,
        subject: `Справа ${++counter}`,
        owner_id: 'author',
        created_by: 'author',
        ...dates,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  const tasks = () => db.selectFrom('task').selectAll().orderBy('id').execute()

  async function setFilter(projectId: string, filter: object) {
    await db
      .updateTable('saved_filter')
      .set({ filter: JSON.stringify(filter) })
      .where('project_id', '=', projectId)
      .where('builtin_key', '=', 'open_without_tasks')
      .execute()
  }

  const filterOf = async (projectId: string) =>
    (
      await db
        .selectFrom('saved_filter')
        .select('filter')
        .where('project_id', '=', projectId)
        .where('builtin_key', '=', 'open_without_tasks')
        .executeTakeFirstOrThrow()
    ).filter

  const up = () => createMigrator(db).migrateTo(MIGRATION)
  const down = () => createMigrator(db).migrateTo(BEFORE)

  it('до миграции даты обязательны; после — задачи прежние, дату можно не ставить, но не половину и не время без даты', async () => {
    await expect(insertTask({})).rejects.toMatchObject({ code: '23502' })
    await insertTask({
      start_date: '2026-12-10',
      start_time: '10:00',
      end_date: '2026-12-11',
      end_time: '09:00',
    })
    await insertTask({ start_date: '2026-12-10', end_date: '2026-12-10' })
    const before = await tasks()

    expect((await up()).error).toBeUndefined()
    expect(await tasks()).toEqual(before)

    const undated = await insertTask({})
    const row = await db
      .selectFrom('task')
      .select(['start_date', 'start_time', 'end_date', 'end_time'])
      .where('id', '=', undated)
      .executeTakeFirstOrThrow()
    expect(row).toEqual({ start_date: null, start_time: null, end_date: null, end_time: null })
    for (const [why, dates, constraint] of [
      ['только начало', { start_date: '2026-12-10' }, 'task_dates_together'],
      ['только конец', { end_date: '2026-12-10' }, 'task_dates_together'],
      ['время без даты', { start_time: '10:00' }, 'task_time_needs_date'],
      ['оба времени без даты', { start_time: '10:00', end_time: '11:00' }, 'task_time_needs_date'],
    ] as const) {
      await expect(insertTask(dates), why).rejects.toMatchObject({ code: '23514', constraint })
    }
  })

  it('стартовый фильтр «без задач»: нетронутый и у нового проекта — «немає задач»; правленый и перенесённый из Pipedrive — прежние', async () => {
    expect(await filterOf(project)).toEqual(NEW_FILTER)
    expect(await filterOf(edited)).toEqual(EDITED_FILTER)
    expect(await filterOf(imported)).toEqual(OLD_FILTER)
    const fresh = await createProject(db, { code: 'fresh', name: 'Новий проєкт' })
    expect(await filterOf(fresh.id)).toEqual(NEW_FILTER)
  })

  it('откат: есть задача без даты — отказ с их числом, всё прежнее; нет — даты снова обязательны, и путь обратно открыт', async () => {
    // Задача без даты в корзине — тоже данные.
    await db
      .updateTable('task')
      .set({ deleted_at: sql`now()` })
      .where('start_date', 'is', null)
      .execute()
    const before = await tasks()
    expect(String((await down()).error)).toContain('задач без даты в базе — 1')
    expect(await tasks()).toEqual(before)
    expect(await filterOf(project)).toEqual(NEW_FILTER)

    await db.deleteFrom('task').where('start_date', 'is', null).execute()
    expect((await down()).error).toBeUndefined()
    await expect(insertTask({})).rejects.toMatchObject({ code: '23502' })
    expect(await filterOf(project)).toEqual(OLD_FILTER)
    expect(await filterOf(edited)).toEqual(EDITED_FILTER)
    const old = await createProject(db, { code: 'old', name: 'Проєкт після відкату' })
    expect(await filterOf(old.id)).toEqual(OLD_FILTER)

    expect((await up()).error).toBeUndefined()
    await insertTask({})
    expect(await filterOf(old.id)).toEqual(NEW_FILTER)
  })
})
