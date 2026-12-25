import { randomBytes } from 'node:crypto'
import { createDb, createMigrator, type Database, ensureAppLoginRole } from '@alpi/db'
import { startTestDatabase, type TestDatabase } from '@alpi/db/testing'
import { type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

// Миграция 0035_exchange_rate (тикет crm-rates/01) на embedded PostgreSQL: применяется на чистую
// базу, откатывается до 0034 и применяется снова. Роль приложения читает и пишет exchange_rate,
// не удаляет из неё и не получает прав на другие таблицы сверх прежних. Там же — 0098 (тикет
// crm-build/40): курс любой валюты проектов.

const BEFORE = '0034_note_history_text'
const THIS = '0035_exchange_rate'

describe('миграция 0035_exchange_rate', () => {
  let testDb: TestDatabase
  let db: Kysely<Database>
  let app: Kysely<Database>

  beforeAll(async () => {
    testDb = await startTestDatabase()
    db = createDb(testDb.connectionString)
  })

  afterAll(async () => {
    await app?.destroy()
    await db?.destroy()
    await testDb?.stop()
  })

  /** Права alpi_app на таблицы схемы public: «таблица: ПРАВО» по порядку. */
  async function appGrants(): Promise<string[]> {
    const { rows } = await sql<{ grant: string }>`
      select table_name || ': ' || privilege_type as grant
      from information_schema.role_table_grants
      where table_schema = 'public' and grantee = 'alpi_app'
      order by 1
    `.execute(db)
    return rows.map((r) => r.grant)
  }

  /** Права alpi_app на столбцы схемы public: «таблица.столбец: ПРАВО» по порядку. */
  async function appColumnGrants(): Promise<string[]> {
    const { rows } = await sql<{ grant: string }>`
      select table_name || '.' || column_name || ': ' || privilege_type as grant
      from information_schema.role_column_grants
      where table_schema = 'public' and grantee = 'alpi_app'
      order by 1
    `.execute(db)
    return rows.map((r) => r.grant)
  }

  const tableExists = async () =>
    (
      await sql<{
        name: string | null
      }>`select to_regclass('public.exchange_rate')::text as name`.execute(db)
    ).rows[0]?.name ?? null

  it('up на чистую базу, down до 0034 и up снова: таблица и права только на неё', async () => {
    const toBefore = await createMigrator(db).migrateTo(BEFORE)
    expect(toBefore.error).toBeUndefined()
    const grantsBefore = await appGrants()
    const columnGrantsBefore = await appColumnGrants()
    expect(columnGrantsBefore.length).toBeGreaterThan(0)
    expect(await tableExists()).toBeNull()

    const up = await createMigrator(db).migrateTo(THIS)
    expect(up.error).toBeUndefined()
    expect(up.results?.map((r) => [r.migrationName, r.direction, r.status])).toEqual([
      [THIS, 'Up', 'Success'],
    ])
    expect(await tableExists()).toBe('exchange_rate')
    // Сверх прежнего — только чтение, добавление и правка exchange_rate.
    const grantsAfter = await appGrants()
    expect(grantsAfter.filter((g) => !grantsBefore.includes(g))).toEqual([
      'exchange_rate: INSERT',
      'exchange_rate: SELECT',
      'exchange_rate: UPDATE',
    ])
    expect(grantsBefore.filter((g) => !grantsAfter.includes(g))).toEqual([])
    // Права на столбцы: новые — только у столбцов exchange_rate, прежние на месте.
    const columnGrantsAfter = await appColumnGrants()
    const columnAdded = columnGrantsAfter.filter((g) => !columnGrantsBefore.includes(g))
    expect(columnAdded.length).toBeGreaterThan(0)
    expect(columnAdded.filter((g) => !g.startsWith('exchange_rate.'))).toEqual([])
    expect(columnGrantsBefore.filter((g) => !columnGrantsAfter.includes(g))).toEqual([])

    const down = await createMigrator(db).migrateTo(BEFORE)
    expect(down.error).toBeUndefined()
    expect(down.results?.map((r) => [r.migrationName, r.direction, r.status])).toEqual([
      [THIS, 'Down', 'Success'],
    ])
    expect(await tableExists()).toBeNull()
    expect(await appGrants()).toEqual(grantsBefore)
    expect(await appColumnGrants()).toEqual(columnGrantsBefore)

    const again = await createMigrator(db).migrateTo(THIS)
    expect(again.error).toBeUndefined()
    expect(await tableExists()).toBe('exchange_rate')
  })

  it('без project_id и RLS; ограничения: валюта, курс > 0, источник, одна строка на дату и валюту', async () => {
    const { rows } = await sql<{ rls: boolean; has_project: boolean }>`
      select c.relrowsecurity as rls,
        exists (
          select from pg_attribute a
          where a.attrelid = c.oid and a.attname = 'project_id' and not a.attisdropped
        ) as has_project
      from pg_class c where c.oid = 'public.exchange_rate'::regclass
    `.execute(db)
    expect(rows).toEqual([{ rls: false, has_project: false }])

    const insert = (values: {
      rate_date: string
      currency: string
      rate: number
      source?: 'nbu' | 'seed'
    }) => db.insertInto('exchange_rate').values(values).execute()
    await insert({ rate_date: '2026-11-27', currency: 'EUR', rate: 47.1234 })
    await expect(insert({ rate_date: '2026-11-27', currency: 'EUR', rate: 47.5 })).rejects.toThrow(
      /exchange_rate_pkey/,
    )
    await expect(insert({ rate_date: '2026-11-27', currency: 'UAH', rate: 1 })).rejects.toThrow(
      /exchange_rate_currency_check/,
    )
    await expect(insert({ rate_date: '2026-11-27', currency: 'USD', rate: 0 })).rejects.toThrow(
      /exchange_rate_rate_check/,
    )
    await expect(
      sql`insert into exchange_rate (rate_date, currency, rate, source) values ('2026-11-27', 'USD', 41.5, 'manual')`.execute(
        db,
      ),
    ).rejects.toThrow(/exchange_rate_source_check/)

    const row = await db
      .selectFrom('exchange_rate')
      .select(['rate', 'source', sql<boolean>`fetched_at is not null`.as('fetched')])
      .where('currency', '=', 'EUR')
      .executeTakeFirstOrThrow()
    // numeric(18, 6): шесть знаков после запятой; по умолчанию источник — НБУ.
    expect(row).toEqual({ rate: '47.123400', source: 'nbu', fetched: true })
  })

  it('роль входа приложения читает, добавляет и правит курс, но не удаляет', async () => {
    const user = 'alpi_rates_migration_app'
    const password = randomBytes(12).toString('hex')
    await ensureAppLoginRole(db, { user, password })
    const url = new URL(testDb.connectionString)
    url.username = user
    url.password = password
    app = createDb(url.href)

    await app
      .insertInto('exchange_rate')
      .values({ rate_date: '2026-11-30', currency: 'USD', rate: 41.25 })
      .execute()
    await app
      .updateTable('exchange_rate')
      .set({ rate: 41.3 })
      .where('rate_date', '=', '2026-11-30')
      .where('currency', '=', 'USD')
      .execute()
    const rows = await app
      .selectFrom('exchange_rate')
      .select(['currency', 'rate'])
      .where('rate_date', '=', '2026-11-30')
      .execute()
    expect(rows).toEqual([{ currency: 'USD', rate: '41.300000' }])
    await expect(sql`delete from exchange_rate`.execute(app)).rejects.toThrow(/permission denied/)
  })

  it('0098: до неё — только EUR и USD, после — любая, кроме UAH; откат и возврат прежних курсов не меняют', async () => {
    const PLN = { rate_date: '2026-11-27', currency: 'PLN', rate: 11.2 }
    const insert = (values: { rate_date: string; currency: string; rate: number }) =>
      db.insertInto('exchange_rate').values(values).execute()
    const kept = () =>
      sql`select * from exchange_rate where currency in ('EUR', 'USD') order by rate_date, currency`
        .execute(db)
        .then(({ rows }) => rows)
    const all = async () =>
      (await sql<{ n: number }>`select count(*)::int as n from exchange_rate`.execute(db)).rows[0]
        ?.n
    const migrate = async (to: string) =>
      expect((await createMigrator(db).migrateTo(to)).error).toBeUndefined()

    await migrate('0097_product_prices')
    const before = await kept()
    expect(before).toHaveLength(2)
    await expect(insert(PLN)).rejects.toThrow(/exchange_rate_currency_check/)
    await migrate('0098_exchange_rate_currencies')
    expect(await kept()).toEqual(before)
    // Ролью приложения: пишут задача и проверка при добавлении валюты.
    await app.insertInto('exchange_rate').values(PLN).execute()
    for (const currency of ['UAH', 'pln', 'EURO', '']) {
      await expect(insert({ ...PLN, currency }), currency).rejects.toThrow(
        /exchange_rate_currency_check/,
      )
    }
    expect(await all()).toBe(3)
    await migrate('0097_product_prices')
    expect(await kept()).toEqual(before)
    expect(await all()).toBe(2)
    await expect(insert(PLN)).rejects.toThrow(/exchange_rate_currency_check/)
    await migrate('0098_exchange_rate_currencies')
    await insert(PLN)
  })
})
