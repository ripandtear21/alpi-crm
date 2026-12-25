import type { Database } from '@alpi/db'
import type { CurrencyCode } from '@alpi/shared'
import { type Kysely, sql } from 'kysely'

// Цены каталога в базе (тикет crm-build/39; packages/db/migrations/0097_product_prices.ts): строка —
// цена товара в одной валюте проекта, нет строки — нет цены, ноль — цена. Читают и пишут их каталог
// (products.ts), строки сделок (deals/lines.ts) и загрузка из Pipedrive.
//
// Цену меняет только тот, кто запер строку товара (FOR UPDATE или UPDATE), а новая строка сделки берёт
// её после FOR SHARE товара, отдельным запросом: в одном с блокировкой запросе цена была бы той, что
// до ожидания.

/** Цена товара в одной валюте; null — цены нет. */
export type PriceEntry = readonly [currency: CurrencyCode, price: number | null]

/** Цены товаров `ids` в валюте `currency`: id → цена; товара без цены в ней нет. */
export async function pricesIn(
  db: Kysely<Database>,
  ids: readonly string[],
  currency: CurrencyCode,
): Promise<ReadonlyMap<string, string>> {
  if (ids.length === 0) return new Map()
  const rows = await db
    .selectFrom('product_price')
    .select(['product_id', 'price'])
    .where('product_id', 'in', [...ids])
    .where('currency', '=', currency)
    .execute()
  return new Map(rows.map((row) => [row.product_id, row.price]))
}

/** Записывает цены `prices` товара `id`, null — стирает; валют, которых в списке нет, не трогает. */
export async function writePrices(
  db: Kysely<Database>,
  id: string,
  prices: readonly PriceEntry[],
): Promise<void> {
  const erased = prices.flatMap(([currency, price]) => (price === null ? [currency] : []))
  if (erased.length > 0) {
    await db
      .deleteFrom('product_price')
      .where('product_id', '=', id)
      .where('currency', 'in', erased)
      .execute()
  }
  const rows = prices.flatMap(([currency, price]) =>
    price === null
      ? []
      : [
          {
            project_id: sql<string>`nullif(current_setting('app.project_id', true), '')::uuid`,
            product_id: id,
            currency,
            price,
          },
        ],
  )
  if (rows.length === 0) return
  await db
    .insertInto('product_price')
    .values(rows)
    .onConflict((oc) =>
      oc
        .columns(['project_id', 'product_id', 'currency'])
        .doUpdateSet((eb) => ({ price: eb.ref('excluded.price') })),
    )
    .execute()
}
