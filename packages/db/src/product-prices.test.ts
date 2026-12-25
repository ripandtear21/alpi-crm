import { randomBytes } from 'node:crypto'
import { type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createDb, type Database } from './index.ts'
import { createMigrator, migrateToLatest } from './migrate.ts'
import { createProject, withProject } from './project.ts'
import { startTestDatabase, type TestDatabase } from './testing/index.ts'

// Цены товара отдельной таблицей (тикет crm-build/39, миграция 0097_product_prices) на существующих
// данных: каждая цена та же, пустая и ноль различаются, строки сделок и история не тронуты; откат
// возвращает столбцы, а с ценой в четвёртой валюте отказывает. Названия и суммы — выдуманные.

const MIGRATION = '0097_product_prices'
const APP_USER = 'alpi_test_product_prices'

type Prices = Record<string, string>

describe('цены товара отдельной таблицей (0097_product_prices)', () => {
  let testDb: TestDatabase
  let owner: Kysely<Database>
  let app: Kysely<Database>
  let before: string
  let a: string
  let b: string
  /** Товары: все виды цен, ноль, без цен — в проекте А; с ценой в удалённой валюте — в проекте Б. */
  let full: string
  let zero: string
  let empty: string
  let lost: string
  /** Схема товара до миграции и товары с их прежними столбцами. */
  let oldSchema: unknown
  let oldProducts: object[]

  /** Товар прежней схемы: цены — столбцами. */
  async function oldProduct(project: string, name: string, columns: Record<string, number>) {
    const names = ['project_id', 'name', ...Object.keys(columns)]
    const { rows } = await sql<{ id: string }>`
      insert into product (${sql.join(names.map((column) => sql.ref(column)))})
      values (${sql.join([project, name, ...Object.values(columns)])}) returning id
    `.execute(owner)
    return rows[0]?.id ?? ''
  }

  const products = async () =>
    (await sql`select * from product order by name`.execute(owner)).rows as object[]

  /** Цены товара `id`: валюта → цена; валюты без цены нет. */
  async function prices(id: string): Promise<Prices> {
    const rows = await owner
      .selectFrom('product_price')
      .select(['currency', 'price'])
      .where('product_id', '=', id)
      .orderBy('currency')
      .execute()
    return Object.fromEntries(rows.map((row) => [row.currency, row.price]))
  }

  const currencies = (project: string) =>
    owner
      .selectFrom('project_currency')
      .select(['code', 'position', 'is_default', 'archived_at', 'first_used_at'])
      .where('project_id', '=', project)
      .orderBy('position')
      .execute()

  const price = (project_id: string, product_id: string, currency: string, value: number) => ({
    project_id,
    product_id,
    currency,
    price: value,
  })

  /** Столбцы, проверки и триггеры товара и функция отметки валюты — без порядка столбцов. */
  async function schema() {
    const { rows } = await sql`
      select 'column' as kind, column_name::text as name,
          concat_ws(' ', data_type, numeric_precision, numeric_scale, is_nullable, column_default) as body
        from information_schema.columns where table_schema = 'public' and table_name = 'product'
      union all
      select 'constraint', conname, pg_get_constraintdef(oid) from pg_constraint
        where conrelid = 'product'::regclass
      union all
      select 'trigger', tgname, pg_get_triggerdef(oid) from pg_trigger
        where tgrelid = 'product'::regclass and not tgisinternal
      union all
      select 'function', proname, prosrc || proacl::text from pg_proc
        where proname = 'project_currency_used'
      order by 1, 2
    `.execute(owner)
    return rows
  }

  const lines = () => sql`select * from deal_product order by id`.execute(owner)
  const history = () => sql`select * from change_log order by id`.execute(owner)

  beforeAll(async () => {
    testDb = await startTestDatabase()
    owner = createDb(testDb.connectionString)
    const all = (await createMigrator(owner).getMigrations()).map((m) => m.name)
    before = all[all.indexOf(MIGRATION) - 1] ?? ''
    expect((await createMigrator(owner).migrateTo(before)).error).toBeUndefined()
    const password = randomBytes(16).toString('hex')
    await sql`create role ${sql.id(APP_USER)} login password ${sql.lit(password)} in role alpi_app`.execute(
      owner,
    )
    const url = new URL(testDb.connectionString)
    url.username = APP_USER
    url.password = password
    app = createDb(url.href)

    await owner
      .insertInto('user')
      .values({ id: 'author', name: 'Олена Приклад', email: 'olena@example.com' })
      .execute()
    a = (await createProject(owner, { code: 'prices-a', name: 'Проєкт A' })).id
    b = (await createProject(owner, { code: 'prices-b', name: 'Проєкт B' })).id
    full = await oldProduct(a, 'Курс', { price_eur: 100, price_uah: 4200.5 })
    zero = await oldProduct(a, 'Подарунок', { price_eur: 0, price_usd: 999999999999.99 })
    empty = await oldProduct(a, 'Без ціни', {})
    // Доллар удалили из списка, а цена в нём осталась: столбец списка не проверял.
    await owner
      .deleteFrom('project_currency')
      .where('project_id', '=', b)
      .where('code', '=', 'USD')
      .execute()
    lost = await oldProduct(b, 'Вебінар', { price_uah: 5, price_usd: 7.25 })

    const pipeline = await owner
      .insertInto('pipeline')
      .values({ project_id: a, code: 'main', name: 'Воронка', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stage = await owner
      .insertInto('stage')
      .values({ project_id: a, pipeline_id: pipeline.id, name: 'Новий', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    const deal = await owner
      .insertInto('deal')
      .values({ project_id: a, title: 'Угода', pipeline_id: pipeline.id, stage_id: stage.id })
      .returning('id')
      .executeTakeFirstOrThrow()
    // Цена строки — своя, не из каталога.
    await owner
      .insertInto('deal_product')
      .values({
        project_id: a,
        deal_id: deal.id,
        product_id: full,
        quantity: 2,
        unit_price: 77.7,
        discount: 5,
      })
      .execute()
    await owner
      .insertInto('change_log')
      .values({
        project_id: a,
        entity_type: 'product',
        entity_id: full,
        field: 'priceEur',
        before: JSON.stringify(90),
        after: JSON.stringify(100),
        actor_id: 'author',
      })
      .execute()
    oldSchema = await schema()
    oldProducts = await products()
  })

  afterAll(async () => {
    await app?.destroy()
    await owner?.destroy()
    await testDb?.stop()
  })

  it('вперёд: каждая цена та же, пустая — нет строки, ноль — строка; столбцов нет, остальное не тронуто', async () => {
    const kept = [(await lines()).rows, (await history()).rows]
    await migrateToLatest(owner)
    expect(await prices(full)).toEqual({ EUR: '100.00', UAH: '4200.50' })
    expect(await prices(zero)).toEqual({ EUR: '0.00', USD: '999999999999.99' })
    expect(await prices(empty)).toEqual({})
    expect(await prices(lost)).toEqual({ UAH: '5.00', USD: '7.25' })
    expect([(await lines()).rows, (await history()).rows]).toEqual(kept)
    expect(await products()).toEqual(
      oldProducts.map((row) =>
        Object.fromEntries(Object.entries(row).filter(([column]) => !column.startsWith('price_'))),
      ),
    )
  })

  it('цена в валюте, удалённой из списка, не теряется: валюта вернулась архивной и использованной', async () => {
    expect(await currencies(b)).toEqual([
      expect.objectContaining({ code: 'EUR', position: 1, is_default: true, archived_at: null }),
      expect.objectContaining({ code: 'UAH', position: 2, archived_at: null }),
      {
        code: 'USD',
        position: 3,
        is_default: false,
        archived_at: expect.any(Date),
        first_used_at: expect.any(Date),
      },
    ])
    expect((await currencies(a)).map((row) => [row.code, row.archived_at])).toEqual([
      ['EUR', null],
      ['UAH', null],
      ['USD', null],
    ])
  })

  it('база не примет валюту не из списка своего проекта, вторую цену в одной валюте и цену ниже нуля', async () => {
    await owner
      .insertInto('project_currency')
      .values({ project_id: b, code: 'PLN', position: 4 })
      .execute()
    const insert = (values: ReturnType<typeof price>) =>
      owner.insertInto('product_price').values(values).execute()
    await expect(insert(price(a, full, 'PLN', 1))).rejects.toMatchObject({
      constraint: 'product_price_project_id_currency_fkey',
    })
    // Товар другого проекта.
    await expect(insert(price(b, full, 'PLN', 1))).rejects.toMatchObject({
      constraint: 'product_price_project_id_product_id_fkey',
    })
    await expect(insert(price(a, full, 'EUR', 1))).rejects.toMatchObject({
      constraint: 'product_price_pkey',
    })
    await expect(insert(price(a, full, 'USD', -0.01))).rejects.toMatchObject({
      constraint: 'product_price_not_negative',
    })
    await owner.deleteFrom('project_currency').where('code', '=', 'PLN').execute()
  })

  it('цена отмечает валюту использованной, и отметка остаётся, когда цену стёрли', async () => {
    const add = (code: string) =>
      owner
        .insertInto('project_currency')
        .values({ project_id: a, code, position: 9, archived_at: null })
        .execute()
    const used = async (code: string) =>
      (await currencies(a)).find((row) => row.code === code)?.first_used_at ?? null
    await add('CZK')
    expect(await used('CZK')).toBeNull()
    // Роль приложения пишет цену, а отметку ставит триггер с правами владельца.
    await withProject(app, a, (trx) =>
      trx
        .insertInto('product_price')
        .values(price(a, empty, 'CZK', 0))
        .execute(),
    )
    expect(await used('CZK')).not.toBeNull()
    await withProject(app, a, (trx) =>
      trx.deleteFrom('product_price').where('currency', '=', 'CZK').execute(),
    )
    expect(await used('CZK')).not.toBeNull()
    await owner.deleteFrom('project_currency').where('code', '=', 'CZK').execute()
  })

  it('роль приложения: только цены своего проекта; менять можно только цену', async () => {
    const seen = await withProject(app, a, (trx) =>
      trx.selectFrom('product_price').select('product_id').execute(),
    )
    expect(new Set(seen.map((row) => row.product_id))).toEqual(new Set([full, zero]))
    const touched = await withProject(app, b, (trx) =>
      trx
        .updateTable('product_price')
        .set({ price: 1 })
        .where('product_id', '=', full)
        .executeTakeFirst(),
    )
    expect(touched.numUpdatedRows).toBe(0n)
    await expect(
      withProject(app, b, (trx) =>
        trx
          .insertInto('product_price')
          .values(price(a, full, 'USD', 1))
          .execute(),
      ),
    ).rejects.toThrow(/row-level security/)
    for (const column of ['project_id', 'product_id', 'currency']) {
      await expect(
        withProject(app, a, (trx) =>
          sql`update product_price set ${sql.ref(column)} = null`.execute(trx),
        ),
        column,
      ).rejects.toThrow(/permission denied/)
    }
    expect(await prices(full)).toEqual({ EUR: '100.00', UAH: '4200.50' })
  })

  it('удаление товара и проекта уносит цены', async () => {
    const { id } = await createProject(owner, { code: 'prices-c', name: 'Проєкт C' })
    const add = async (name: string) => {
      const product = await owner
        .insertInto('product')
        .values({ project_id: id, name })
        .returning('id')
        .executeTakeFirstOrThrow()
      await owner
        .insertInto('product_price')
        .values(price(id, product.id, 'USD', 3))
        .execute()
      return product.id
    }
    const [first, second] = [await add('Перший'), await add('Другий')]
    await owner.deleteFrom('product').where('id', '=', first).execute()
    expect([await prices(first), await prices(second)]).toEqual([{}, { USD: '3.00' }])
    // Очередь каскадов задаёт номер внешнего ключа: созданный заново товар встаёт после списка валют.
    // Цена должна уйти и тогда, раньше проверки ссылки на валюту.
    await sql`
      alter table product drop constraint product_project_id_fkey,
        add constraint product_project_id_fkey
          foreign key (project_id) references project (id) on delete cascade
    `.execute(owner)
    await owner.deleteFrom('project').where('id', '=', id).execute()
    expect(await prices(second)).toEqual({})
  })

  it('назад с ценой в четвёртой валюте — отказ, всё на месте', async () => {
    await owner
      .insertInto('project_currency')
      .values({ project_id: a, code: 'PLN', position: 4 })
      .execute()
    await owner
      .insertInto('product_price')
      .values(price(a, empty, 'PLN', 0))
      .execute()
    const kept = [await products(), await prices(full), await prices(empty), await currencies(a)]
    const refused = await createMigrator(owner).migrateTo(before)
    expect(String(refused.error)).toContain('у товаров есть цены в других валютах (PLN)')
    expect([
      await products(),
      await prices(full),
      await prices(empty),
      await currencies(a),
    ]).toEqual(kept)
    await owner.deleteFrom('product_price').where('currency', '=', 'PLN').execute()
    await owner.deleteFrom('project_currency').where('code', '=', 'PLN').execute()
  })

  it('назад без неё — прежние столбцы, цены и устройство; снова вперёд — цены те же', async () => {
    expect((await createMigrator(owner).migrateTo(before)).error).toBeUndefined()
    expect(await schema()).toEqual(oldSchema)
    expect(await products()).toEqual(oldProducts)
    await migrateToLatest(owner)
    expect(await prices(full)).toEqual({ EUR: '100.00', UAH: '4200.50' })
    expect(await prices(zero)).toEqual({ EUR: '0.00', USD: '999999999999.99' })
    expect(await prices(empty)).toEqual({})
    expect(await prices(lost)).toEqual({ UAH: '5.00', USD: '7.25' })
  })
})
