import type { Database } from '@alpi/db'
import type { CurrencyCode } from '@alpi/shared'
import type { InsertObject, Kysely } from 'kysely'

// Только для тестов: товары каталога и их цены служебной ролью, мимо API (таблица цен —
// packages/db/migrations/0097_product_prices.ts).

/** Товар с ценами `prices` (валюта → цена); возвращает id. */
export async function insertProduct(
  owner: Kysely<Database>,
  product: InsertObject<Database, 'product'> & { project_id: string },
  prices: Readonly<Record<CurrencyCode, number | string>> = {},
): Promise<string> {
  const { id } = await owner
    .insertInto('product')
    .values(product)
    .returning('id')
    .executeTakeFirstOrThrow()
  const rows = Object.entries(prices).map(([currency, price]) => ({
    project_id: product.project_id,
    product_id: id,
    currency,
    price,
  }))
  if (rows.length > 0) await owner.insertInto('product_price').values(rows).execute()
  return id
}

/** Цены товара `id` как в базе: валюта → «10.00»; валюты без цены нет. */
export async function storedPrices(
  owner: Kysely<Database>,
  id: string,
): Promise<Record<CurrencyCode, string>> {
  const rows = await owner
    .selectFrom('product_price')
    .select(['currency', 'price'])
    .where('product_id', '=', id)
    .orderBy('currency')
    .execute()
  return Object.fromEntries(rows.map((row) => [row.currency, row.price]))
}
