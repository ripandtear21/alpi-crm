import { createDb, createMigrator, type Database, migrateToLatest } from '@alpi/db'
import { startTestDatabase, type TestDatabase } from '@alpi/db/testing'
import { type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

// Миграция 0031_history_operation (тикет crm-history/01) на чистой базе embedded PostgreSQL:
// применяется, откатывается до 0030 без следов и применяется снова.

describe('миграция 0031_history_operation', () => {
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

  it('применяется на чистую базу и откатывается: таблиц, столбца, функций и триггеров не остаётся', async () => {
    const applied = await migrateToLatest(db)
    expect(applied.map((r) => r.migrationName)).toContain('0031_history_operation')
    expect(await historyObjects(db)).toEqual({
      tables: ['history_operation', 'history_operation_created', 'history_operation_record'],
      column: true,
      functions: [
        'change_log_operation',
        'history_operation_created_row',
        'history_operation_ensure',
      ],
      triggers: [
        'change_log_operation',
        'contact_history_operation',
        'deal_history_operation',
        'deal_product_history_operation',
        'file_history_operation',
        'note_history_operation',
        'organization_history_operation',
      ],
    })

    // Сначала откатываются более поздние миграции (0032 — отчёт отката, тикет crm-history/03).
    const down = await createMigrator(db).migrateTo('0030_webinar_views')
    expect(down.error).toBeUndefined()
    expect(down.results?.map((r) => [r.migrationName, r.direction, r.status])).toContainEqual([
      '0031_history_operation',
      'Down',
      'Success',
    ])
    expect(await historyObjects(db)).toEqual({
      tables: [],
      column: false,
      functions: [],
      triggers: [],
    })

    const again = await migrateToLatest(db)
    expect(again.map((r) => [r.migrationName, r.status])).toContainEqual([
      '0031_history_operation',
      'Success',
    ])
  })
})

/** Объекты миграции 0031 в базе: новые таблицы, change_log.operation_id, функции и триггеры. */
async function historyObjects(db: Kysely<Database>) {
  const tables = await sql<{ name: string }>`
    select table_name as name from information_schema.tables
    where table_schema = 'public' and table_name like 'history_operation%'
    order by table_name
  `.execute(db)
  const column = await sql<{ n: number }>`
    select count(*)::int as n from information_schema.columns
    where table_schema = 'public' and table_name = 'change_log' and column_name = 'operation_id'
  `.execute(db)
  const functions = await sql<{ name: string }>`
    select p.proname as name from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.proname in ('history_operation_ensure', 'history_operation_created_row',
        'change_log_operation')
    order by p.proname
  `.execute(db)
  const triggers = await sql<{ name: string }>`
    select tgname as name from pg_trigger
    where not tgisinternal and (tgname like '%history_operation' or tgname = 'change_log_operation')
    order by tgname
  `.execute(db)
  return {
    tables: tables.rows.map((r) => r.name),
    column: (column.rows[0]?.n ?? 0) > 0,
    functions: functions.rows.map((r) => r.name),
    triggers: triggers.rows.map((r) => r.name),
  }
}
