import { createDb, createMigrator, type Database, migrateToLatest } from '@alpi/db'
import { startTestDatabase, type TestDatabase } from '@alpi/db/testing'
import { type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

// Миграция 0032_history_undo (тикет crm-history/03) на чистой базе embedded PostgreSQL:
// применяется, откатывается до 0031 без следов и применяется снова.

describe('миграция 0032_history_undo', () => {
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

  it('применяется на чистую базу и откатывается: таблицы отчёта, функции начала отката и change_log.recorded_at не остаётся', async () => {
    const applied = await migrateToLatest(db)
    expect(applied.map((r) => r.migrationName)).toContain('0032_history_undo')
    expect(await undoObjects(db)).toEqual({
      table: true,
      rls: true,
      appPrivileges: ['INSERT', 'SELECT'],
      function: true,
      appExecute: true,
      recordedAt: 'clock_timestamp()',
    })

    const down = await createMigrator(db).migrateTo('0031_history_operation')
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
      ['0032_history_undo', 'Down', 'Success'],
    ])
    expect(await undoObjects(db)).toEqual({
      table: false,
      rls: false,
      appPrivileges: [],
      function: false,
      appExecute: false,
      recordedAt: null,
    })

    const again = await migrateToLatest(db)
    expect(again.map((r) => [r.migrationName, r.status])).toEqual([
      ['0032_history_undo', 'Success'],
      ['0033_note_file_trash', 'Success'],
      ['0034_note_history_text', 'Success'],
      ['0035_exchange_rate', 'Success'],
      ['0036_tasks', 'Success'],
      ['0037_task_type_starter', 'Success'],
      ['0038_notifications', 'Success'],
      ['0039_saved_filter_model', 'Success'],
      ['0040_deal_touch', 'Success'],
      ['0041_task_deal_idx', 'Success'],
      ['0042_builtin_filters', 'Success'],
      ['0043_deal_stage_entry', 'Success'],
      ['0044_starter_filters', 'Success'],
    ])
  })
})

/**
 * Объекты миграции 0032: таблица отчёта (RLS, права роли приложения), функция начала отката и
 * столбец change_log.recorded_at.
 */
async function undoObjects(db: Kysely<Database>) {
  const table = await sql<{ rls: boolean }>`
    select relrowsecurity as rls from pg_class
    where relname = 'history_undo_item' and relnamespace = 'public'::regnamespace
  `.execute(db)
  const privileges = await sql<{ privilege: string }>`
    select privilege_type as privilege from information_schema.role_table_grants
    where table_schema = 'public' and table_name = 'history_undo_item' and grantee = 'alpi_app'
    order by privilege_type
  `.execute(db)
  const fn = await sql<{ execute: boolean }>`
    select has_function_privilege('alpi_app', p.oid, 'execute') as execute
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname = 'history_undo_begin'
  `.execute(db)
  const recorded = await sql<{ fallback: string | null }>`
    select column_default as fallback from information_schema.columns
    where table_schema = 'public' and table_name = 'change_log' and column_name = 'recorded_at'
  `.execute(db)
  return {
    table: table.rows.length > 0,
    rls: table.rows[0]?.rls ?? false,
    appPrivileges: privileges.rows.map((r) => r.privilege),
    function: fn.rows.length > 0,
    appExecute: fn.rows[0]?.execute ?? false,
    /** Значение по умолчанию change_log.recorded_at; null — столбца нет. */
    recordedAt: recorded.rows[0]?.fallback ?? null,
  }
}
