import type { Database } from '@alpi/db'
import {
  type CurrencyCode,
  DISCOUNT_TYPES,
  type DiscountType,
  discountFits,
  LINE_DISCOUNT_FIELDS,
  LINE_PERCENT_DECIMALS,
  LINE_QUANTITY_DECIMALS,
  LINE_VALUE_FIELDS,
  lineTotal,
  MAX_LINE_COMMENT_LENGTH,
  MAX_LINE_QUANTITY,
  MAX_NEW_DEAL_LINES,
  roundDecimal,
  sumLineTotals,
  TAX_METHODS,
  type TaxMethod,
} from '@alpi/shared'
import type { InsertObject, UpdateObject } from 'kysely'
import { sql } from 'kysely'
import { diffFields, recordChanges } from '../change-log/record.ts'
import { type Ctx, ok, optionalText, readBody, refuse, UUID } from '../contacts/http.ts'
import { pricesIn } from '../products/prices.ts'
import { readPrice } from '../products/products.ts'
import {
  type DealContext,
  type DealRow,
  type DealView,
  dealView,
  LINE_AMOUNT_COLUMNS,
  lineAmounts,
  MAX_AMOUNT,
  type Result,
  writableDeal,
} from './store.ts'

// Строки товаров в сделке (тикет crm-deals/06; spec.md MVP, раздел 3.2 — `deal_product`; ответ
// владельца 13.0.4): `/v1/deals/:id/products` и «підставити» — `/v1/deals/:id/apply-products-total`.
//
// - Права — «сделки: изменять» и сделка в охвате изменения (как участники, writableDeal).
// - Строки сумму сделки не меняют. Ответ сделки несёт «сума по товарах» (store.ts, dealViews);
//   «підставити» — отдельное действие, оно записывает эту сумму в сумму сделки и в историю
//   (deals.ts, changeDeal). Ничего не пересчитывается само (ADR 0003): смена валюты сделки цены
//   строк не пересчитывает (решено без владельца — подтвердить).
// - Цена новой строки — введённая, иначе из каталога в валюте сделки; нет и её — 422.
// - Скидка, налог, примечание и дробное количество — тикет crm-deals/22. Сумму строки считает
//   lineTotal (packages/shared/src/deal-lines.ts), SQL её не считает. Скидка суммой больше строки —
//   422, в том числе когда меняют только количество или цену.
// - Архивный товар в новую строку — 422; старые строки с ним остаются и меняются.
// - Каждое изменение строк пишется в историю сделки полем products: «было → стало» всем списком.
// - Оно же сдвигает «Час оновлення» сделки (`updated_at`, тикет crm-integrations-api/20), как
//   заметка, файл и выполненная задача (триггер deal_touch, 0040) и метка (labels.ts). Здесь, а не
//   триггером: не нужна миграция, и виден запрос, который ничего не изменил, — он время не
//   сдвигает. Перенос из Pipedrive пишет строки мимо этого файла: время там — из Pipedrive.
// - Создание сделки принимает строки сразу (`products` в `POST /v1/deals`, тикет crm-deals/31) — с
//   теми же правами и проверками. Отказ называет строку: `details.path` — `products.<номер с
//   нуля>.<поле>`. В историю они, как и остальные поля новой сделки, не пишутся.
// - Копия сделки и допродажа с товарами (тикет crm-deals/32) берут строки исходной: linesToCopy.

const invalid = (path: string) => refuse(400, 'INVALID_DEAL', { path })

/**
 * Число от нуля до `max`, не больше `decimals` знаков после запятой; иначе undefined. Допуск — на
 * погрешность двоичных дробей вида 0.1 + 0.2, лишние знаки при этом отбрасываются.
 */
function readDecimal(value: unknown, max: number, decimals: number): number | undefined {
  if (typeof value !== 'number' || !(value >= 0 && value <= max)) return undefined
  const rounded = roundDecimal(value, decimals)
  return Math.abs(rounded - value) <= value * 4 * Number.EPSILON ? rounded : undefined
}

/** Что запрос меняет в строке. */
interface LineInput {
  productId?: string
  quantity?: number
  unitPrice?: number
  discount?: number
  discountType?: DiscountType
  tax?: number
  taxMethod?: TaxMethod
  comment?: string | null
}

/** Поля строки: только `allowed` ключи; ошибка называет поле. */
function parseLine(body: Record<string, unknown>, allowed: readonly string[]): Result<LineInput> {
  const extra = Object.keys(body).find((key) => !allowed.includes(key))
  if (extra !== undefined) return invalid(extra)
  const line: LineInput = {}
  if (body.productId !== undefined) {
    if (typeof body.productId !== 'string' || !UUID.test(body.productId)) {
      return invalid('productId')
    }
    line.productId = body.productId.toLowerCase()
  }
  if (body.quantity !== undefined) {
    const quantity = readDecimal(body.quantity, MAX_LINE_QUANTITY, LINE_QUANTITY_DECIMALS)
    if (!quantity) return invalid('quantity')
    line.quantity = quantity
  }
  if (body.unitPrice !== undefined) {
    const unitPrice = readPrice(body.unitPrice)
    if (unitPrice === undefined) return invalid('unitPrice')
    line.unitPrice = roundDecimal(unitPrice, 2)
  }
  if (body.discount !== undefined) {
    // Предел процента и копейки суммы зависят от вида скидки: checkDiscount.
    const discount = readDecimal(body.discount, MAX_AMOUNT, LINE_PERCENT_DECIMALS)
    if (discount === undefined) return invalid('discount')
    line.discount = discount
  }
  if (body.discountType !== undefined) {
    const discountType = DISCOUNT_TYPES.find((type) => type === body.discountType)
    if (!discountType) return invalid('discountType')
    line.discountType = discountType
  }
  if (body.tax !== undefined) {
    const tax = readDecimal(body.tax, 100, LINE_PERCENT_DECIMALS)
    if (tax === undefined) return invalid('tax')
    line.tax = tax
  }
  if (body.taxMethod !== undefined) {
    const taxMethod = TAX_METHODS.find((method) => method === body.taxMethod)
    if (!taxMethod) return invalid('taxMethod')
    line.taxMethod = taxMethod
  }
  if (body.comment !== undefined) {
    const comment = optionalText(body.comment, MAX_LINE_COMMENT_LENGTH)
    if (comment === undefined) return invalid('comment')
    line.comment = comment
  }
  return ok(line)
}

/** Скидка строки, какой её запишет запрос: процент — до 100, сумма — с копейками и не больше строки. */
function checkDiscount(line: {
  quantity: number
  unitPrice: number
  discount: number
  discountType: DiscountType
}): Result<null> {
  if (line.discountType === 'percentage') {
    return line.discount <= 100 ? ok(null) : invalid('discount')
  }
  if (roundDecimal(line.discount, 2) !== line.discount) return invalid('discount')
  return discountFits(line) ? ok(null) : refuse(422, 'DISCOUNT_TOO_LARGE')
}

/** Столбцы строки для того, что назвал запрос. */
const lineColumns = (line: LineInput) => ({
  ...(line.quantity === undefined ? {} : { quantity: line.quantity }),
  ...(line.unitPrice === undefined ? {} : { unit_price: line.unitPrice }),
  ...(line.discount === undefined ? {} : { discount: line.discount }),
  ...(line.discountType === undefined ? {} : { discount_type: line.discountType }),
  ...(line.tax === undefined ? {} : { tax: line.tax }),
  ...(line.taxMethod === undefined ? {} : { tax_method: line.taxMethod }),
  ...(line.comment === undefined ? {} : { comment: line.comment }),
})

/** Изменение строк сделки: «Час оновлення» и история «было → стало» всем списком (поле products). */
async function changeLines(
  ctx: DealContext,
  id: string,
  change: (row: DealRow) => Promise<Result<unknown>>,
  options: { inTrash?: boolean } = {},
): Promise<Result<DealView>> {
  const found = await writableDeal(ctx, id, options)
  if (!found.ok) return found
  const before = await dealView(ctx, found.value)
  const changed = await change(found.value)
  if (!changed.ok) return changed
  const after = await dealView(ctx, found.value)
  const changes = diffFields(before, after, ['products'])
  if (changes.length === 0) return ok(after)
  const { updated_at } = await ctx.db
    .updateTable('deal')
    .set({ updated_at: sql`now()` })
    .where('id', '=', found.value.id)
    .returning('updated_at')
    .executeTakeFirstOrThrow()
  await recordChanges(ctx, { type: 'deal', id }, changes)
  return ok({ ...after, updatedAt: new Date(updated_at).toISOString() })
}

/**
 * Новая строка; цены нет — из каталога. `stored` — строка другой сделки проекта (linesToCopy): скидка
 * уже записана и проверку новой строки не проходит заново.
 */
export type NewLine = LineInput & { productId: string; quantity: number; stored?: true }

/**
 * Строки сделки `dealId` для копии и допродажи (тикет crm-deals/32): те же количество, цена, скидка,
 * налог и примечание, в том же порядке. Строк с архивным товаром нет — `dropped`. Скидка, которая уже не
 * помещается в строку (цену снизил перенос), копируется как есть.
 */
export async function linesToCopy(
  ctx: DealContext,
  dealId: string,
): Promise<{ lines: NewLine[]; dropped: boolean }> {
  const rows = await ctx.db
    .selectFrom('deal_product')
    .select(['product_id', 'comment'])
    .select(LINE_AMOUNT_COLUMNS)
    .where('deal_id', '=', dealId)
    .orderBy('created_at')
    .orderBy('id')
    .execute()
  if (rows.length === 0) return { lines: [], dropped: false }
  const live = await ctx.db
    .selectFrom('product')
    .select('id')
    .where('id', 'in', [...new Set(rows.map((row) => row.product_id))])
    .where('archived_at', 'is', null)
    .orderBy('id')
    .forShare()
    .execute()
  const ids = new Set(live.map((product) => product.id))
  const lines = rows
    .filter((row) => ids.has(row.product_id))
    .map(
      (row): NewLine => ({
        productId: row.product_id,
        ...lineAmounts(row),
        comment: row.comment,
        stored: true,
      }),
    )
  return { lines, dropped: lines.length < rows.length }
}

function parseNewLine(body: Record<string, unknown>): Result<NewLine> {
  const line = parseLine(body, ['productId', ...LINE_VALUE_FIELDS])
  if (!line.ok) return line
  const { productId, quantity } = line.value
  if (productId === undefined) return invalid('productId')
  if (quantity === undefined) return invalid('quantity')
  return ok({ ...line.value, productId, quantity })
}

/** Поле строки, о котором говорит отказ без своего `path`. */
const REFUSED_FIELD: Record<string, string> = {
  PRODUCT_NOT_FOUND: 'productId',
  PRODUCT_ARCHIVED: 'productId',
  PRICE_REQUIRED: 'unitPrice',
  DISCOUNT_TOO_LARGE: 'discount',
}

/** Отказ строки новой сделки: `products.1.discount` — скидка второй строки. */
function refuseLine(index: number, refusal: LineRefusal): LineRefusal {
  const field = refusal.details?.path ?? REFUSED_FIELD[refusal.code] ?? ''
  return { ...refusal, details: { path: `products.${index}${field === '' ? '' : `.${field}`}` } }
}

type LineRefusal = Exclude<Result<never>, { ok: true }>

/** Строки товаров новой сделки (`products` тела); поля нет — без строк. */
export function readNewLines(value: unknown): Result<NewLine[]> {
  if (value === undefined) return ok([])
  if (!Array.isArray(value) || value.length > MAX_NEW_DEAL_LINES) return invalid('products')
  const lines: NewLine[] = []
  for (const [index, item] of value.entries()) {
    const line =
      typeof item === 'object' && item !== null && !Array.isArray(item)
        ? parseNewLine(item as Record<string, unknown>)
        : invalid('')
    if (!line.ok) return refuseLine(index, line)
    lines.push(line.value)
  }
  return ok(lines)
}

/** Строки новой сделки одним запросом; отказ называет первую негодную, и не записана ни одна. */
export async function insertNewLines(
  ctx: DealContext,
  deal: { id: string; currency: CurrencyCode },
  lines: readonly NewLine[],
): Promise<Result<null>> {
  const refused = await insertLines(ctx, deal, lines)
  return refused === null ? ok(null) : refuseLine(refused.index, refused.refusal)
}

/** Вставляет строки в порядке `lines`; отказ — null или первая негодная строка. */
async function insertLines(
  ctx: DealContext,
  deal: { id: string; currency: CurrencyCode },
  lines: readonly NewLine[],
): Promise<{ index: number; refusal: LineRefusal } | null> {
  if (lines.length === 0) return null
  // FOR SHARE: товар не уйдёт в архив, пока строка не записана (тот же замок берёт триггер
  // deal_product_active в migrations/0011_products.ts).
  const found = await ctx.db
    .selectFrom('product')
    .select(['id', 'archived_at'])
    .where('id', 'in', [...new Set(lines.map((line) => line.productId))])
    .orderBy('id')
    .forShare()
    .execute()
  const products = new Map(found.map((product) => [product.id, product]))
  // Цены — одним запросом на все строки и после блокировки товаров (products/prices.ts).
  const priceless = lines.filter((line) => line.unitPrice === undefined)
  const prices = await pricesIn(
    ctx.db,
    [...new Set(priceless.map((line) => line.productId))],
    deal.currency,
  )
  const rows: InsertObject<Database, 'deal_product'>[] = []
  for (const [index, line] of lines.entries()) {
    const product = products.get(line.productId)
    if (!product) return { index, refusal: refuse(404, 'PRODUCT_NOT_FOUND') }
    if (product.archived_at !== null) return { index, refusal: refuse(422, 'PRODUCT_ARCHIVED') }
    const price = line.unitPrice ?? prices.get(product.id)
    if (price === undefined) return { index, refusal: refuse(422, 'PRICE_REQUIRED') }
    const checked = line.stored
      ? ok(null)
      : checkDiscount({
          quantity: line.quantity,
          unitPrice: Number(price),
          discount: line.discount ?? 0,
          discountType: line.discountType ?? 'percentage',
        })
    if (!checked.ok) return { index, refusal: checked }
    rows.push({
      project_id: ctx.projectId,
      deal_id: deal.id,
      product_id: line.productId,
      ...lineColumns(line),
      quantity: line.quantity,
      unit_price: price,
      // Строки сделки стоят по времени добавления, а у одной вставки оно общее.
      created_at: sql<string>`now() + ${index} * interval '1 microsecond'`,
      created_by: ctx.actorId,
    })
  }
  await ctx.db.insertInto('deal_product').values(rows).execute()
  return null
}

/** Дописать строки сделке с историей — форма обязательных полей этапа (deals.ts, `fill`). */
export const addLines = (
  ctx: DealContext,
  id: string,
  lines: readonly NewLine[],
): Promise<Result<DealView>> => changeLines(ctx, id, (row) => insertNewLines(ctx, row, lines))

export async function addLine(c: Ctx, ctx: DealContext, id: string): Promise<Result<DealView>> {
  const body = await readBody(c)
  const line = body ? parseNewLine(body) : invalid('')
  if (!line.ok) return line
  return changeLines(ctx, id, async (row) => {
    const refused = await insertLines(ctx, row, [line.value])
    return refused === null ? ok(null) : refused.refusal
  })
}

export async function updateLine(
  c: Ctx,
  ctx: DealContext,
  id: string,
  lineId: string,
): Promise<Result<DealView>> {
  const body = await readBody(c)
  const line = body ? parseLine(body, LINE_VALUE_FIELDS) : invalid('')
  if (!line.ok) return line
  const input = line.value
  if (LINE_VALUE_FIELDS.every((field) => input[field] === undefined)) return invalid('')
  return changeLines(ctx, id, async (row) => {
    const current = UUID.test(lineId)
      ? await ctx.db
          .selectFrom('deal_product')
          .select(LINE_AMOUNT_COLUMNS)
          .where('id', '=', lineId)
          .where('deal_id', '=', row.id)
          .forUpdate()
          .executeTakeFirst()
      : undefined
    if (!current) return refuse(404, 'LINE_NOT_FOUND')
    // Примечание и налог правятся и у строки, где скидка уже не помещается (цену снизил перенос).
    if (LINE_DISCOUNT_FIELDS.some((field) => input[field] !== undefined)) {
      const was = lineAmounts(current)
      const checked = checkDiscount({
        quantity: input.quantity ?? was.quantity,
        unitPrice: input.unitPrice ?? was.unitPrice,
        discount: input.discount ?? was.discount,
        discountType: input.discountType ?? was.discountType,
      })
      if (!checked.ok) return checked
    }
    await ctx.db
      .updateTable('deal_product')
      .set({ ...lineColumns(input), updated_at: sql`now()` })
      .where('id', '=', lineId)
      .execute()
    return ok(null)
  })
}

/** `inTrash` — и у сделки в корзине: так отмена убирает строку до возврата самой сделки. */
export async function removeLine(
  ctx: DealContext,
  id: string,
  lineId: string,
  options: { inTrash?: boolean } = {},
): Promise<Result<DealView>> {
  return changeLines(
    ctx,
    id,
    async (row) => {
      const removed = UUID.test(lineId)
        ? await ctx.db
            .deleteFrom('deal_product')
            .where('id', '=', lineId)
            .where('deal_id', '=', row.id)
            .executeTakeFirst()
        : undefined
      return removed && removed.numDeletedRows > 0n ? ok(null) : refuse(404, 'LINE_NOT_FOUND')
    },
    options,
  )
}

/**
 * «Підставити»: сумма строк сделки `row` (уже заблокированной) как новая сумма сделки; null —
 * она уже такая. Строк нет — 422: нажатие не должно обнулить сумму.
 */
export async function productsTotalChange(
  ctx: DealContext,
  row: DealRow,
): Promise<Result<UpdateObject<Database, 'deal'> | null>> {
  const lines = await ctx.db
    .selectFrom('deal_product')
    .select(LINE_AMOUNT_COLUMNS)
    .where('deal_id', '=', row.id)
    .execute()
  if (lines.length === 0) return refuse(422, 'DEAL_HAS_NO_PRODUCTS')
  const total = sumLineTotals(lines.map((line) => lineTotal(lineAmounts(line))))
  if (total > MAX_AMOUNT) return refuse(422, 'PRODUCTS_TOTAL_TOO_LARGE')
  if (total < 0) return refuse(422, 'PRODUCTS_TOTAL_NEGATIVE')
  return total === Number(row.amount) ? ok(null) : ok({ amount: total })
}
