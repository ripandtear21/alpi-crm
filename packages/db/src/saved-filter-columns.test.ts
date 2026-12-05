import { type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDb, type Database } from './index.ts'
import { createMigrator, migrateToLatest } from './migrate.ts'
import { migrationsAfter, startTestDatabase, type TestDatabase } from './testing/index.ts'

// Столбцы, сохранённые с фильтром (тикет crm-filters/23, миграция 0046_saved_filter_columns):
// миграция применяется на чистую базу и на базу с фильтрами, старые фильтры остаются без
// столбцов, проверка базы пускает только массив строк от 1 до 50, откат убирает столбец и
// применяется заново. Изоляция проектов под ролью приложения — project-isolation.test.ts.

const BEFORE = '0045_view_settings'
const MIGRATION = '0046_saved_filter_columns'
const EMPTY_FILTER = JSON.stringify({ and: [] })

describe('столбцы сохранённого фильтра (0046_saved_filter_columns)', () => {
  let testDb: TestDatabase
  let db: Kysely<Database>
  let projectId: string
  /** Фильтр, сохранённый до миграции. */
  let oldFilterId: string

  /** Новый личный фильтр автора со столбцами `columns` (строка JSON или null). */
  const insert = (columns: string | null) =>
    db
      .insertInto('saved_filter')
      .values({
        project_id: projectId,
        entity: 'deals',
        name: 'Фільтр',
        visibility: 'personal',
        team_id: null,
        owner_id: 'author',
        filter: EMPTY_FILTER,
        columns,
      })
      .returning(['id', 'columns'])
      .executeTakeFirstOrThrow()

  beforeAll(async () => {
    testDb = await startTestDatabase()
    db = createDb(testDb.connectionString)
    const before = await createMigrator(db).migrateTo(BEFORE)
    expect(before.error).toBeUndefined()

    projectId = (
      await db
        .insertInto('project')
        .values({ code: 'alpi', name: 'ALPI' })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id
    await db
      .insertInto('user')
      .values({ id: 'author', name: 'Автор', email: 'a@example.test' })
      .execute()
    await db
      .insertInto('project_member')
      .values({
        project_id: projectId,
        user_id: 'author',
        role_id: db
          .selectFrom('role')
          .select('id')
          .where('project_id', '=', projectId)
          .where('is_admin', '=', true),
      })
      .execute()
    // Строка до миграции: столбца columns ещё нет — вставка текстом SQL.
    const old = await sql<{ id: string }>`
      insert into saved_filter (project_id, entity, name, visibility, owner_id, filter)
      values (${projectId}, 'deals', 'Старий фільтр', 'personal', 'author', ${EMPTY_FILTER}::jsonb)
      returning id
    `.execute(db)
    oldFilterId = old.rows[0]?.id ?? ''

    const applied = await migrateToLatest(db)
    expect(applied.map((r) => [r.migrationName, r.status])).toContainEqual([MIGRATION, 'Success'])
  })

  afterAll(async () => {
    await db?.destroy()
    await testDb?.stop()
  })

  it('фильтр до миграции — без столбцов; стартовые фильтры проекта — тоже', async () => {
    const rows = await db
      .selectFrom('saved_filter')
      .select(['id', 'columns', 'builtin_key'])
      .where('project_id', '=', projectId)
      .execute()
    expect(rows.find((r) => r.id === oldFilterId)?.columns).toBeNull()
    expect(rows.filter((r) => r.builtin_key !== null).length).toBeGreaterThan(0)
    for (const row of rows) expect(row.columns, row.id).toBeNull()
  })

  it('массив ключей сохраняется в том же порядке', async () => {
    const columns = ['title', 'custom.00000000-0000-4000-9000-000000000001', 'amount']
    const row = await insert(JSON.stringify(columns))
    expect(row.columns).toEqual(columns)
  })

  it('пустой массив, больше 50, не строки и не массив — отказ проверки базы', async () => {
    const fifty = Array.from({ length: 50 }, (_, i) => `c${i}`)
    expect((await insert(JSON.stringify(fifty))).columns).toHaveLength(50)
    for (const bad of [
      [],
      [...fifty, 'c50'],
      ['title', 3],
      ['title', null],
      { title: true },
      'title',
    ]) {
      await expect(insert(JSON.stringify(bad)), JSON.stringify(bad)).rejects.toThrow(
        /saved_filter_columns_shape/,
      )
    }
  })

  it('откат убирает столбец, фильтры остаются; затем миграция применяется заново', async () => {
    await sql`create database columns_rollback`.execute(db)
    const url = new URL(testDb.connectionString)
    url.pathname = '/columns_rollback'
    const scratch = createDb(url.href)
    try {
      await migrateToLatest(scratch)
      const project = await scratch
        .insertInto('project')
        .values({ code: 'alpi', name: 'ALPI' })
        .returning('id')
        .executeTakeFirstOrThrow()
      await scratch
        .insertInto('user')
        .values({ id: 'author', name: 'Автор', email: 'a@example.test' })
        .execute()
      await scratch
        .insertInto('project_member')
        .values({
          project_id: project.id,
          user_id: 'author',
          role_id: scratch
            .selectFrom('role')
            .select('id')
            .where('project_id', '=', project.id)
            .where('is_admin', '=', true),
        })
        .execute()
      await scratch
        .insertInto('saved_filter')
        .values({
          project_id: project.id,
          entity: 'deals',
          name: 'Зі стовпцями',
          visibility: 'personal',
          team_id: null,
          owner_id: 'author',
          filter: EMPTY_FILTER,
          columns: JSON.stringify(['title']),
        })
        .execute()

      const after = await migrationsAfter(scratch, BEFORE)
      expect(after[0]).toBe(MIGRATION)
      const down = await createMigrator(scratch).migrateTo(BEFORE)
      expect(down.error).toBeUndefined()
      expect(down.results?.map((r) => [r.migrationName, r.direction, r.status])).toEqual(
        [...after].reverse().map((name) => [name, 'Down', 'Success']),
      )
      const column = await sql<{ name: string }>`
        select column_name as name from information_schema.columns
        where table_name = 'saved_filter' and column_name = 'columns'
      `.execute(scratch)
      expect(column.rows).toEqual([])
      const names = await sql<{ name: string }>`
        select name from saved_filter where builtin_key is null
      `.execute(scratch)
      expect(names.rows).toEqual([{ name: 'Зі стовпцями' }])

      const again = await migrateToLatest(scratch)
      expect(again.map((r) => [r.migrationName, r.status])).toEqual(
        after.map((name) => [name, 'Success']),
      )
    } finally {
      await scratch.destroy()
    }
  })
})
