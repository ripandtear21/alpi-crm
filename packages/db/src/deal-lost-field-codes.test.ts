import { type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDb, type Database } from './index.ts'
import { createMigrator, migrateToLatest } from './migrate.ts'
import { migrationsAfter, startTestDatabase, type TestDatabase } from './testing/index.ts'

// Коды полей проигрыша заняты и базой (тикет crm-pipedrive-look/47, миграция
// 0054_deal_lost_field_codes): пользовательское поле сделки с кодом lost_reason_text или
// lost_comment не создаётся, у контакта — можно; поле с таким кодом, созданное до миграции, —
// миграция отказывает, а не переименовывает его молча; откат возвращает прежний список кодов.
// Совпадение списка базы со списком packages/shared — apps/api/src/fields/fields.test.ts.

const BEFORE = '0053_record_owner'
const MIGRATION = '0054_deal_lost_field_codes'

describe('коды полей проигрыша (0054_deal_lost_field_codes)', () => {
  let testDb: TestDatabase
  let db: Kysely<Database>
  let projectId: string
  const groups = new Map<string, string>()

  /** Пользовательское поле сущности `entity` с кодом `code`. */
  const insertField = (entity: 'deal' | 'contact', code: string) =>
    db
      .insertInto('field_definition')
      .values({
        project_id: projectId,
        entity,
        group_id: groups.get(entity) ?? '',
        code,
        name_uk: 'Поле',
        type: 'text',
      })
      .returning('id')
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
    for (const entity of ['deal', 'contact'] as const) {
      const group = await db
        .insertInto('field_group')
        .values({ project_id: projectId, entity, name_uk: 'Група' })
        .returning('id')
        .executeTakeFirstOrThrow()
      groups.set(entity, group.id)
    }
  })

  afterAll(async () => {
    await db?.destroy()
    await testDb?.stop()
  })

  it('поле сделки с занятым кодом до миграции — миграция отказывает и ничего не меняет', async () => {
    const taken = await insertField('deal', 'lost_comment')
    // Тот же код у контакта миграции не мешает.
    const contactField = await insertField('contact', 'lost_reason_text')
    const up = await createMigrator(db).migrateTo(MIGRATION)
    const message = String(up.error)
    // Отказ самой миграции, а не ошибка базы при пересоздании проверки («is violated by some
    // row»): в ней тоже есть имя проверки, но нет проекта и кода.
    expect(message).toMatch(
      /^Error: field_definition_code_not_system: коды lost_reason_text, lost_comment становятся системными у сделки/,
    )
    expect(message).not.toMatch(/violated/)
    expect(message).toContain(`(проект ${projectId}, код lost_comment)`)
    expect(message).not.toContain('код lost_reason_text')
    expect(up.results).toContainEqual(
      expect.objectContaining({ migrationName: MIGRATION, status: 'Error' }),
    )
    expect(await migrationsAfter(db, BEFORE)).toContain(MIGRATION)
    const { rows } = await sql`select name from kysely_migration where name = ${MIGRATION}`.execute(
      db,
    )
    expect(rows).toEqual([])
    await db.deleteFrom('field_definition').where('id', 'in', [taken.id, contactField.id]).execute()
  })

  it('после миграции коды проигрыша у сделки заняты, у контакта — нет; откат их освобождает', async () => {
    const up = await createMigrator(db).migrateTo(MIGRATION)
    expect(up.error).toBeUndefined()
    for (const code of ['lost_reason_text', 'lost_comment']) {
      await expect(insertField('deal', code), code).rejects.toThrow(
        /field_definition_code_not_system/,
      )
      await insertField('contact', code)
    }
    // Прежние коды заняты по-прежнему.
    await expect(insertField('deal', 'lost_reason_id')).rejects.toThrow(
      /field_definition_code_not_system/,
    )

    const down = await createMigrator(db).migrateTo(BEFORE)
    expect(down.error).toBeUndefined()
    await insertField('deal', 'lost_reason_text')
    await expect(insertField('deal', 'lost_reason_id')).rejects.toThrow(
      /field_definition_code_not_system/,
    )
    await db.deleteFrom('field_definition').where('entity', '=', 'deal').execute()
    const again = await migrateToLatest(db)
    expect(again.map((r) => [r.migrationName, r.status])).toContainEqual([MIGRATION, 'Success'])
  })
})
