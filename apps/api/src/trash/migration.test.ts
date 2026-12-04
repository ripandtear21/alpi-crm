import { createDb, createMigrator, type Database, migrateToLatest } from '@alpi/db'
import { startTestDatabase, type TestDatabase } from '@alpi/db/testing'
import { type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

// Миграция 0033_note_file_trash (тикет crm-history/02) на чистой базе embedded PostgreSQL:
// применяется, откатывается до 0032 без следов и применяется снова.

describe('миграция 0033_note_file_trash', () => {
  let testDb: TestDatabase
  let db: Kysely<Database>

  beforeAll(async () => {
    testDb = await startTestDatabase()
    db = createDb(testDb.connectionString)
  })

  afterAll(async () => {
    await db?.destroy()
    await testDb?.stop()
  })

  it('применяется на чистую базу и откатывается: столбцов, индексов и прав не остаётся', async () => {
    const applied = await migrateToLatest(db)
    expect(applied.map((r) => r.migrationName)).toContain('0033_note_file_trash')
    expect(await trashObjects(db)).toEqual({
      columns: ['file.deleted_at', 'file.deleted_by', 'note.deleted_at', 'note.deleted_by'],
      indexes: ['file_trash_idx', 'note_trash_idx'],
      grants: [
        'file.deleted_at:UPDATE',
        'file.deleted_by:UPDATE',
        'note.deleted_at:UPDATE',
        'note.deleted_by:UPDATE',
      ],
    })

    const down = await createMigrator(db).migrateTo('0032_history_undo')
    expect(down.error).toBeUndefined()
    expect(down.results?.map((r) => [r.migrationName, r.direction, r.status])).toEqual([
      ['0044_starter_filters', 'Down', 'Success'],
      ['0043_deal_stage_entry', 'Down', 'Success'],
      ['0042_builtin_filters', 'Down', 'Success'],
      ['0041_task_deal_idx', 'Down', 'Success'],
      ['0040_deal_touch', 'Down', 'Success'],
      ['0039_saved_filter_model', 'Down', 'Success'],
      ['0038_notifications', 'Down', 'Success'],
      ['0037_task_type_starter', 'Down', 'Success'],
      ['0036_tasks', 'Down', 'Success'],
      ['0035_exchange_rate', 'Down', 'Success'],
      ['0034_note_history_text', 'Down', 'Success'],
      ['0033_note_file_trash', 'Down', 'Success'],
    ])
    expect(await trashObjects(db)).toEqual({ columns: [], indexes: [], grants: [] })

    const again = await migrateToLatest(db)
    expect(again.map((r) => [r.migrationName, r.status])).toContainEqual([
      '0033_note_file_trash',
      'Success',
    ])
  })
})

/** Объекты миграции 0033: столбцы корзины у note и file, их индексы и право роли приложения. */
async function trashObjects(db: Kysely<Database>) {
  const columns = await sql<{ name: string }>`
    select table_name || '.' || column_name as name from information_schema.columns
    where table_schema = 'public' and table_name in ('note', 'file')
      and column_name in ('deleted_at', 'deleted_by')
    order by name
  `.execute(db)
  const indexes = await sql<{ name: string }>`
    select indexname as name from pg_indexes
    where schemaname = 'public' and indexname in ('note_trash_idx', 'file_trash_idx')
    order by name
  `.execute(db)
  const grants = await sql<{ name: string }>`
    select table_name || '.' || column_name || ':' || privilege_type as name
    from information_schema.column_privileges
    where table_schema = 'public' and grantee = 'alpi_app' and table_name in ('note', 'file')
      and column_name in ('deleted_at', 'deleted_by') and privilege_type = 'UPDATE'
    order by name
  `.execute(db)
  return {
    columns: columns.rows.map((r) => r.name),
    indexes: indexes.rows.map((r) => r.name),
    grants: grants.rows.map((r) => r.name),
  }
}
