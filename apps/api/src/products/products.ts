import type { Database } from '@alpi/db'
import {
  type CurrencyCode,
  isCurrencyCode,
  MAX_PRODUCT_NAME_LENGTH,
  type ProductPrices,
  type ProductSummary,
  type ProductsErrorCode,
  productPriceField,
  roundDecimal,
  STARTER_CURRENCIES,
} from '@alpi/shared'
import { OpenAPIHono } from '@hono/zod-openapi'
import { type Kysely, sql, type UpdateObject } from 'kysely'
import {
  authorOf,
  type ChangeAuthor,
  createdByKey,
  diffFields,
  recordChanges,
} from '../change-log/record.ts'
import {
  type Ctx,
  fail,
  type Outcome,
  ok,
  readBody,
  refusalHook,
  refuse,
  requiredText,
  typed,
  UUID,
} from '../contacts/http.ts'
import { projectCurrencies } from '../currencies/store.ts'
import type { PermissionsEnv } from '../middleware/permissions.ts'
import {
  createProductRoute,
  getProductRoute,
  listProductsRoute,
  updateProductRoute,
} from './openapi.ts'
import { type PriceEntry, writePrices } from './prices.ts'

// Каталог товаров проекта (тикет crm-deals/06; spec.md MVP, раздел 3.2 — `product`):
// `/v1/products` (снаружи — /api/v1/products).
//
// - Права — часть системы `products`: смотреть каталог — `view` (у менеджеров по шаблону есть),
//   создать — `create`, изменить название, цены и архив — `edit`.
// - Цены — в валютах проекта (тикет crm-build/39), любая может быть пустой. Без вариаций и скидок.
//   В ответе EUR, UAH и USD есть всегда, как при трёх столбцах; другая валюта — только с ценой.
// - Цена в архивной валюте остаётся, читается и стирается; новую в ней не поставить — 422
//   CURRENCY_ARCHIVED. Прежнюю возвращает отмена изменений. Валюты нет в списке проекта — 400.
// - Товар не удаляется, а уходит в архив: архивный не ставится в новую строку сделки
//   (deals/lines.ts), старые строки с ним остаются. Список отдаёт архивные, с отметкой, только
//   с `?includeArchived=true`.
// - Создаёт и меняет товар и ключ API (тикет crm-integrations-api/31). Правки — человека и ключа —
//   пишутся в историю (change_log): отмена изменений ключа возвращает прежнее значение и не трогает
//   то, что потом сменил человек (history/key-undo/directories.ts).

/** numeric(14, 2): до триллиона без копейки. */
const MAX_PRICE = 999_999_999_999.99

type Result<T> = Outcome<T, ProductsErrorCode>

const invalid = (path: string) => refuse(400, 'INVALID_PRODUCT', { path })

export interface PriceChange {
  currency: CurrencyCode
  /** null — стереть цену. */
  price: number | null
  /** Цену в архивной валюте выбирает человек или ключ: годится только нынешняя. У отмены отметки нет. */
  archived?: boolean
}

/** Что меняется у товара; остальные столбцы и валюты не трогаются. */
export interface ProductChange {
  columns: UpdateObject<Database, 'product'>
  prices: readonly PriceChange[]
}

/** Цена или сумма сделки с копейками, не меньше нуля; иначе undefined. */
export function readPrice(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  if (value < 0 || value > MAX_PRICE) return undefined
  const cents = Math.round(value * 100)
  // Меньше копейки, но не ноль: допуск ниже пропустил бы её, а база записала бы 0,00.
  if (cents === 0 && value > 0) return undefined
  // Не больше двух знаков после запятой; допуск — на погрешность вида 0.1 + 0.2.
  return Math.abs(cents - value * 100) < 1e-6 ? value : undefined
}

/** Товары с ценами: валюта → цена строкой, null — цен нет вовсе. Один запрос на весь список. */
export function selectProducts(db: Kysely<Database>) {
  return db.selectFrom('product').select([
    'id',
    'name',
    'archived_at',
    'created_at',
    sql<Record<CurrencyCode, string> | null>`(
      select jsonb_object_agg(pp.currency, pp.price::text) from product_price pp
      where pp.project_id = product.project_id and pp.product_id = product.id
    )`.as('prices'),
  ])
}

type ProductRow = Awaited<ReturnType<ReturnType<typeof selectProducts>['executeTakeFirstOrThrow']>>

const readRow = (db: Kysely<Database>, id: string): Promise<ProductRow> =>
  selectProducts(db).where('id', '=', id).executeTakeFirstOrThrow()

function productSummary(row: ProductRow): ProductSummary {
  const prices: ProductPrices = { EUR: null, UAH: null, USD: null }
  for (const [currency, price] of Object.entries(row.prices ?? {})) {
    prices[currency] = Number(price)
  }
  return {
    id: row.id,
    name: row.name,
    prices,
    archivedAt: row.archived_at === null ? null : new Date(row.archived_at).toISOString(),
    createdAt: new Date(row.created_at).toISOString(),
  }
}

/**
 * Поля товара в истории: цена каждой валюты — отдельно (`priceEur`). Кроме трёх начальных, валюты без
 * цены здесь нет: это то же, что null.
 */
export function productHistory(row: ProductRow): Record<string, unknown> {
  const { name, prices, archivedAt } = productSummary(row)
  return {
    name,
    ...Object.fromEntries(
      Object.entries(prices).map(([currency, price]) => [productPriceField(currency), price]),
    ),
    archivedAt,
  }
}

/** Цены из тела: только названные валюты списка проекта; null — убрать цену. */
async function readPrices(db: Kysely<Database>, value: unknown): Promise<Result<PriceChange[]>> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return invalid('prices')
  const prices: PriceChange[] = []
  for (const [currency, raw] of Object.entries(value)) {
    const price = raw === null ? null : readPrice(raw)
    if (!isCurrencyCode(currency) || price === undefined) return invalid(`prices.${currency}`)
    prices.push({ currency, price: price === null ? null : roundDecimal(price, 2) })
  }
  if (prices.length === 0) return ok([])
  const known = await projectCurrencies(db, { lock: true })
  // Пустая цена в начальной валюте годится и без неё в списке, как при трёх столбцах: стирать нечего.
  const unknown = prices.find(
    ({ currency, price }) =>
      !known.has(currency) &&
      (price !== null || !STARTER_CURRENCIES.some((code) => code === currency)),
  )
  if (unknown) return invalid(`prices.${unknown.currency}`)
  return ok(
    prices.map((change) => ({
      ...change,
      archived: known.get(change.currency)?.archived === true,
    })),
  )
}

/** Новая цена в архивной валюте — отказ; `current` — нынешние цены товара. */
function checkArchived(
  prices: readonly PriceChange[],
  current: Readonly<Record<CurrencyCode, number | null>>,
): Result<null> {
  const chosen = prices.find(
    ({ archived, currency, price }) =>
      archived && price !== null && price !== (current[currency] ?? null),
  )
  return chosen ? refuse(422, 'CURRENCY_ARCHIVED', { path: `prices.${chosen.currency}` }) : ok(null)
}

const priceEntries = (prices: readonly PriceChange[]) =>
  prices.map(({ currency, price }): PriceEntry => [currency, price])

/** Что меняет запрос. `create` — название обязательно, архива нет. */
async function readProduct(
  db: Kysely<Database>,
  body: Record<string, unknown> | null,
  create: boolean,
): Promise<Result<ProductChange>> {
  if (!body) return invalid('')
  const allowed = create ? ['name', 'prices'] : ['name', 'prices', 'archived']
  const extra = Object.keys(body).find((key) => !allowed.includes(key))
  if (extra !== undefined) return invalid(extra)
  const columns: UpdateObject<Database, 'product'> = {}
  if (create || body.name !== undefined) {
    const name = requiredText(body.name, MAX_PRODUCT_NAME_LENGTH)
    if (name === undefined) return invalid('name')
    columns.name = name
  }
  const prices = body.prices === undefined ? ok([]) : await readPrices(db, body.prices)
  if (!prices.ok) return prices
  if (body.archived !== undefined) {
    if (typeof body.archived !== 'boolean') return invalid('archived')
    // Повторная архивация не сдвигает отметку.
    columns.archived_at = body.archived ? sql`coalesce(archived_at, now())` : null
  }
  if (Object.keys(columns).length === 0 && prices.value.length === 0) return invalid('')
  return ok({ columns, prices: prices.value })
}

async function createProduct(c: Ctx): Promise<Result<ProductSummary>> {
  const author = authorOf(c)
  const read = await readProduct(author.db, await readBody(c), true)
  if (!read.ok) return read
  const { columns, prices } = read.value
  const checked = checkArchived(prices, {})
  if (!checked.ok) return checked
  const { id } = await author.db
    .insertInto('product')
    .values({
      ...(columns as { name: string }),
      project_id: author.projectId,
      created_by: author.actorId,
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  await writePrices(author.db, id, priceEntries(prices))
  const row = await readRow(author.db, id)
  await recordChanges(author, { type: 'product', id }, createdByKey(author, productHistory(row)))
  return ok(productSummary(row))
}

/** Меняет товар `id` и пишет историю. */
export async function changeProduct(
  author: ChangeAuthor,
  id: string,
  { columns, prices }: ProductChange,
): Promise<Result<ProductSummary>> {
  const { db } = author
  // Сначала замок, потом цены (prices.ts).
  const locked = await db
    .selectFrom('product')
    .select('id')
    .where('id', '=', id)
    .forUpdate()
    .executeTakeFirst()
  if (!locked) return refuse(404, 'PRODUCT_NOT_FOUND')
  const before = await readRow(db, id)
  const checked = checkArchived(prices, productSummary(before).prices)
  if (!checked.ok) return checked
  await db
    .updateTable('product')
    .set({ ...columns, updated_at: sql`now()` })
    .where('id', '=', id)
    .execute()
  await writePrices(db, id, priceEntries(prices))
  const after = await readRow(db, id)
  const [was, now] = [productHistory(before), productHistory(after)]
  // Валюта, у которой цены не было или не стало, есть только в одном из двух.
  const changes = diffFields(was, now, Object.keys({ ...was, ...now }))
  await recordChanges(author, { type: 'product', id }, changes)
  return ok(productSummary(after))
}

async function updateProduct(c: Ctx, id: string): Promise<Result<ProductSummary>> {
  const read = await readProduct(c.get('db'), await readBody(c), false)
  if (!read.ok) return read
  if (!UUID.test(id)) return refuse(404, 'PRODUCT_NOT_FOUND')
  return changeProduct(authorOf(c), id, read.value)
}

/** Один товар каталога, в том числе архивный. */
async function findProduct(c: Ctx, id: string): Promise<Result<ProductSummary>> {
  const row = UUID.test(id)
    ? await selectProducts(c.get('db')).where('id', '=', id).executeTakeFirst()
    : undefined
  return row ? ok(productSummary(row)) : refuse(404, 'PRODUCT_NOT_FOUND')
}

/** Маршруты каталога товаров: `/v1/products`. */
export function productsRoutes() {
  const respond = <T>(c: Ctx, outcome: Result<T>, status: 200 | 201 = 200) =>
    outcome.ok ? c.json(outcome.value as object, status) : fail(c, outcome)
  const app = new OpenAPIHono<PermissionsEnv>({ defaultHook: refusalHook('INVALID_INPUT') })
  app.openapi(listProductsRoute, async (c) => {
    let query = selectProducts(c.get('db'))
    if (c.req.valid('query').includeArchived !== 'true') {
      query = query.where('archived_at', 'is', null)
    }
    const rows = await query.orderBy('name').orderBy('id').execute()
    return typed(c.json<ProductSummary[]>(rows.map(productSummary)))
  })
  app.openapi(getProductRoute, async (c) =>
    typed(respond(c, await findProduct(c, c.req.param('id') ?? ''))),
  )
  const hook = refusalHook('INVALID_PRODUCT')
  app.openapi(createProductRoute, async (c) => typed(respond(c, await createProduct(c), 201)), hook)
  app.openapi(
    updateProductRoute,
    async (c) => typed(respond(c, await updateProduct(c, c.req.param('id') ?? ''))),
    hook,
  )
  return app
}
