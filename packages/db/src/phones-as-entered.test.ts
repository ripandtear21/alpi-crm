import { type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDb, type Database } from './index.ts'
import { createMigrator } from './migrate.ts'
import { createProject } from './project.ts'
import { startTestDatabase, type TestDatabase } from './testing/index.ts'

// Телефоны как введены (тикет crm-deals/18, миграция 0075_phones_as_entered): прежние номера целы,
// ключ — их копия, новые столбцы доступны роли приложения; откат отказывает на каждом виде данных,
// которых прежняя схема не хранит, и ничего не меняет. Имена и номера — выдуманные.

const MIGRATION = '0075_phones_as_entered'
const OLD = '+380671234567'

describe('телефоны как введены (0075_phones_as_entered)', () => {
  let testDb: TestDatabase
  let db: Kysely<Database>
  /** Предыдущая миграция. */
  let before: string
  let appDb: Kysely<Database>
  let project: string
  let first: string
  let second: string

  beforeAll(async () => {
    testDb = await startTestDatabase()
    db = createDb(testDb.connectionString)
    const names = (await createMigrator(db).getMigrations()).map((migration) => migration.name)
    before = names[names.indexOf(MIGRATION) - 1] ?? ''
    expect((await createMigrator(db).migrateTo(before)).error).toBeUndefined()
    const password = 'app-password'
    await sql`alter role alpi_app with login password ${sql.lit(password)}`.execute(db)
    const url = new URL(testDb.connectionString)
    url.username = 'alpi_app'
    url.password = password
    appDb = createDb(url.toString())
    await db
      .insertInto('user')
      .values({ id: 'author', name: 'Вигаданий Автор', email: 'author@example.com' })
      .execute()
    project = (await createProject(db, { code: 'main', name: 'Проєкт' })).id
    first = await contactOf('Перший')
    second = await contactOf('Другий')
    // Прежняя таблица ключа не знает: вставка прежнего вида.
    await sql`
      insert into contact_phone (project_id, contact_id, phone, is_primary)
        values (${project}, ${first}, ${OLD}, true)
    `.execute(db)
    expect((await createMigrator(db).migrateTo(MIGRATION)).error).toBeUndefined()
  })

  afterAll(async () => {
    await appDb?.destroy()
    await db?.destroy()
    await testDb?.stop()
  })

  async function contactOf(name: string): Promise<string> {
    const { id } = await db
      .insertInto('contact')
      .values({ project_id: project, first_name: name })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  const phones = () =>
    db
      .selectFrom('contact_phone')
      .select([
        'contact_id',
        'phone',
        'phone_key',
        'phone_digits',
        'phone_tail',
        'label',
        'is_primary',
      ])
      .orderBy('phone')
      .execute()

  const add = (contact: string, phone: string, key: string, label: string | null = null) =>
    db
      .insertInto('contact_phone')
      .values({ project_id: project, contact_id: contact, phone, phone_key: key, label })
      .execute()

  const drop = (phone: string) =>
    db.deleteFrom('contact_phone').where('phone', '=', phone).execute()

  const columns = async (): Promise<string[]> =>
    (
      await sql<{ name: string }>`
        select column_name as name from information_schema.columns
          where table_name = 'contact_phone' order by 1
      `.execute(db)
    ).rows.map((row) => row.name)

  it('прежний номер цел: ключ — его копия, цифры и последние 9 посчитала база', async () => {
    expect(await phones()).toEqual([
      {
        contact_id: first,
        phone: OLD,
        phone_key: OLD,
        phone_digits: '380671234567',
        phone_tail: '671234567',
        label: null,
        is_primary: true,
      },
    ])
  })

  it('роль приложения пишет номер любого вида с подписью и находит его по цифрам; длиннее 100 знаков, без ключа и тот же текст второй раз — отказ базы', async () => {
    await appDb.transaction().execute(async (trx) => {
      await sql`select set_config('app.project_id', ${project}, true)`.execute(trx)
      await trx
        .insertInto('contact_phone')
        .values({
          project_id: project,
          contact_id: second,
          phone: '612 345 678 доб. 9',
          phone_key: '6123456789',
          label: 'робочий',
        })
        .execute()
      const { rows } = await sql<{ id: string; text: string }>`
        select id, text from contact_phone_search where text like '%45678%'
      `.execute(trx)
      expect(rows).toEqual([{ id: second, text: '6123456789' }])
      await trx
        .insertInto('change_log')
        .values({
          project_id: project,
          entity_type: 'contact',
          entity_id: second,
          field: 'phones',
          before: JSON.stringify(['1']),
          after: JSON.stringify([]),
          phone_labels: JSON.stringify({ '1': 'робочий' }),
          actor_id: null,
        })
        .execute()
    })
    await expect(add(second, '1'.repeat(101), '1'.repeat(101))).rejects.toMatchObject({
      code: '23514',
    })
    await expect(add(second, '12 34', '12 34')).rejects.toMatchObject({ code: '23514' })
    await expect(add(second, '612 345 678 доб. 9', '6123456789')).rejects.toMatchObject({
      code: '23505',
    })
  })

  it('откат отказывает на каждом виде новых данных, называет его и ничего не меняет; без них — прежняя схема и путь обратно вперёд', async () => {
    const refusal = async (): Promise<string> => {
      const stored = await phones()
      const { error } = await createMigrator(db).migrateTo(before)
      expect(error).toBeDefined()
      expect(await phones()).toEqual(stored)
      return String(error)
    }
    // Номер не международного вида, подпись у номера и подписи в истории — сразу.
    const all = await refusal()
    expect(all).toContain('номеров не в международном виде — 1')
    expect(all).toContain('подписей номеров — 2')
    expect(all).not.toContain('у нескольких контактов')

    await drop('612 345 678 доб. 9')
    expect(await refusal()).toMatch(/\(подписей номеров — 1\)/)
    await sql`delete from change_log`.execute(db)

    // Международный номер в другой записи: прежняя проверка его не пропустит.
    await add(second, '067 765 43 21', '+380677654321')
    expect(await refusal()).toMatch(/\(номеров не в международном виде — 1\)/)
    await drop('067 765 43 21')

    await add(second, '+380677654321', '+380677654321', 'робочий')
    expect(await refusal()).toMatch(/\(подписей номеров — 1\)/)
    await drop('+380677654321')

    await add(second, OLD, OLD)
    expect(await refusal()).toMatch(/\(номеров у нескольких контактов — 1\)/)

    // Тот же номер у контакта в корзине был возможен и до миграции: откату он не мешает.
    await db
      .updateTable('contact')
      .set({ deleted_at: sql`now()` })
      .where('id', '=', second)
      .execute()
    expect((await createMigrator(db).migrateTo(before)).error).toBeUndefined()
    expect(await columns()).toEqual(
      expect.not.arrayContaining(['phone_key', 'phone_digits', 'phone_tail', 'label']),
    )
    const old = await sql<{ phone: string }>`select phone from contact_phone`.execute(db)
    expect(old.rows).toEqual([{ phone: OLD }, { phone: OLD }])
    await expect(
      sql`
        insert into contact_phone (project_id, contact_id, phone)
          values (${project}, ${first}, '612 345 678')
      `.execute(db),
    ).rejects.toMatchObject({ code: '23514' })

    expect((await createMigrator(db).migrateTo(MIGRATION)).error).toBeUndefined()
    expect((await phones()).map((row) => row.phone_key)).toEqual([OLD, OLD])
  })
})
