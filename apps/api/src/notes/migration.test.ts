import { createDb, createMigrator, type Database, migrateToLatest } from '@alpi/db'
import { startTestDatabase, type TestDatabase } from '@alpi/db/testing'
import { type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

// Миграция 0034_note_history_text (тикет crm-history/12) на embedded PostgreSQL с данными:
// заметки, ключ API и строки истории заметки до миграции. Применяется, откатывается до 0033 и
// применяется снова; роль приложения по-прежнему не меняет и не удаляет change_log.

describe('миграция 0034_note_history_text', () => {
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

  it('up и down на базе с данными: столбец, проверка, право, триггер стирания истории; заметки и прежняя история на месте', async () => {
    const to0033 = await createMigrator(db).migrateTo('0033_note_file_trash')
    expect(to0033.error).toBeUndefined()

    // Данные до миграции: проект, ключ, контакт, заметка ключа со строкой истории `updatedAt`
    // (как писал тикет crm-history/05) и заметка без истории.
    await db
      .insertInto('user')
      .values({ id: 'author', name: 'Автор', email: 'author@example.test' })
      .execute()
    const { id: projectId } = await db
      .insertInto('project')
      .values({ code: 'alpi', name: 'Альпі' })
      .returning('id')
      .executeTakeFirstOrThrow()
    const { id: apiKeyId } = await db
      .insertInto('api_key')
      .values({
        project_id: projectId,
        name: 'Автоматизація',
        secret_hash: '1'.repeat(64),
        secret_prefix: 'prefix01',
        created_by: 'author',
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    const { id: contactId } = await db
      .insertInto('contact')
      .values({ project_id: projectId, first_name: 'Вигадана' })
      .returning('id')
      .executeTakeFirstOrThrow()
    const note = async (author: { author_id: string } | { author_api_key_id: string }) =>
      (
        await db
          .insertInto('note')
          .values({ project_id: projectId, contact_id: contactId, text: 'Нотатка', ...author })
          .returning('id')
          .executeTakeFirstOrThrow()
      ).id
    const keyNote = await note({ author_api_key_id: apiKeyId })
    const userNote = await note({ author_id: 'author' })
    const history = (entityId: string, field: string, before: unknown, after: unknown) =>
      db
        .insertInto('change_log')
        .values({
          project_id: projectId,
          actor_id: null,
          actor_api_key_id: apiKeyId,
          entity_type: 'note',
          entity_id: entityId,
          field,
          before: JSON.stringify(before),
          after: JSON.stringify(after),
        })
        .execute()
    await history(keyNote, 'updatedAt', '2026-11-01T10:00:00.000Z', '2026-11-02T10:00:00.000Z')
    const fieldsOf = async (entityId: string) =>
      (
        await db
          .selectFrom('change_log')
          .select('field')
          .where('entity_type', '=', 'note')
          .where('entity_id', '=', entityId)
          .orderBy('field')
          .execute()
      ).map((row) => row.field)

    const up = await migrateToLatest(db)
    expect(up.map((r) => [r.migrationName, r.status])).toEqual([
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
    expect(await noteHistoryObjects(db)).toEqual({
      column: true,
      grants: ['UPDATE'],
      constraints: ['note_deleted_by_api_key_fkey', 'note_deleted_by_api_key_in_trash'],
      trigger: true,
      function: true,
      appChangeLog: { update: false, delete: false },
    })
    // Прежняя история заметки остаётся как есть.
    expect(await fieldsOf(keyNote)).toEqual(['updatedAt'])

    // Ключ — автор удаления только в корзине и не вместе с пользователем.
    await expect(
      db
        .updateTable('note')
        .set({ deleted_by_api_key_id: apiKeyId })
        .where('id', '=', keyNote)
        .execute(),
    ).rejects.toThrow(/note_deleted_by_api_key_in_trash/)
    await expect(
      db
        .updateTable('note')
        .set({ deleted_at: new Date(), deleted_by: 'author', deleted_by_api_key_id: apiKeyId })
        .where('id', '=', keyNote)
        .execute(),
    ).rejects.toThrow(/note_deleted_by_api_key_in_trash/)
    await db
      .updateTable('note')
      .set({ deleted_at: new Date(), deleted_by_api_key_id: apiKeyId })
      .where('id', '=', keyNote)
      .execute()
    await history(keyNote, 'text', 'Нотатка', 'Нова нотатка')
    await history(userNote, 'deletedAt', null, '2026-11-03T10:00:00.000Z')

    // Триггер: удаление строки note стирает строки истории этой заметки, и только их.
    await db.deleteFrom('note').where('id', '=', userNote).execute()
    expect(await fieldsOf(userNote)).toEqual([])
    expect(await fieldsOf(keyNote)).toEqual(['text', 'updatedAt'])

    const down = await createMigrator(db).migrateTo('0033_note_file_trash')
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
    ])
    expect(await noteHistoryObjects(db)).toEqual({
      column: false,
      grants: [],
      constraints: [],
      trigger: false,
      function: false,
      appChangeLog: { update: false, delete: false },
    })
    // Заметка в корзине остаётся (без ключа-автора удаления); текст из истории уходит.
    const kept = await db
      .selectFrom('note')
      .select(['id', 'deleted_at'])
      .where('id', '=', keyNote)
      .executeTakeFirstOrThrow()
    expect(kept.deleted_at).not.toBeNull()
    expect(await fieldsOf(keyNote)).toEqual(['updatedAt'])

    const again = await migrateToLatest(db)
    expect(again.map((r) => [r.migrationName, r.status])).toEqual([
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
    expect((await noteHistoryObjects(db)).trigger).toBe(true)
  })
})

/** Объекты миграции 0034 и права роли приложения на change_log. */
async function noteHistoryObjects(db: Kysely<Database>) {
  const column = await sql<{ name: string }>`
    select column_name as name from information_schema.columns
    where table_schema = 'public' and table_name = 'note' and column_name = 'deleted_by_api_key_id'
  `.execute(db)
  // SELECT роли приложения — на всю таблицу (0012), не от этой миграции.
  const grants = await sql<{ privilege: string }>`
    select privilege_type as privilege from information_schema.column_privileges
    where table_schema = 'public' and grantee = 'alpi_app' and table_name = 'note'
      and column_name = 'deleted_by_api_key_id' and privilege_type <> 'SELECT'
    order by privilege_type
  `.execute(db)
  const constraints = await sql<{ name: string }>`
    select conname as name from pg_constraint
    where conrelid = 'public.note'::regclass and conname like 'note_deleted_by_api_key%'
    order by conname
  `.execute(db)
  const trigger = await sql<{ name: string }>`
    select tgname as name from pg_trigger
    where tgrelid = 'public.note'::regclass and tgname = 'note_history_purge'
  `.execute(db)
  const fn = await sql<{ name: string }>`
    select p.proname as name from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname = 'note_history_purge'
  `.execute(db)
  const changeLog = await sql<{ update: boolean; delete: boolean }>`
    select has_table_privilege('alpi_app', 'public.change_log', 'update') as update,
      has_table_privilege('alpi_app', 'public.change_log', 'delete') as delete
  `.execute(db)
  return {
    column: column.rows.length > 0,
    grants: grants.rows.map((r) => r.privilege),
    constraints: constraints.rows.map((r) => r.name),
    trigger: trigger.rows.length > 0,
    function: fn.rows.length > 0,
    appChangeLog: changeLog.rows[0],
  }
}
