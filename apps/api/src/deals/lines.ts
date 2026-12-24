import type { Database } from '@alpi/db'
import {
  DISCOUNT_TYPES,
  type DiscountType,
  discountFits,
  LINE_PERCENT_DECIMALS,
  LINE_QUANTITY_DECIMALS,
  linesTotal,
  MAX_LINE_COMMENT_LENGTH,
  MAX_LINE_QUANTITY,
  roundDecimal,
  TAX_METHODS,
  type TaxMethod,
} from '@alpi/shared'
import type { UpdateObject } from 'kysely'
import { sql } from 'kysely'
import { diffFields, recordChanges } from '../change-log/record.ts'
import { type Ctx, ok, optionalText, readBody, refuse, UUID } from '../contacts/http.ts'
import { PRICE_COLUMN, readPrice } from '../products/products.ts'
import {
  type DealContext,
  type DealCurrency,
  type DealRow,
  type DealView,
  dealView,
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

const LINE_FIELDS = [
  'quantity',
  'unitPrice',
  'discount',
  'discountType',
  'tax',
  'taxMethod',
  'comment',
] as const satisfies readonly (keyof LineInput)[]

/** От чего зависит, помещается ли скидка в строку. */
const PRICE_FIELDS = ['quantity', 'unitPrice', 'discount', 'discountType'] as const

/** Тело строки: только `allowed` ключи; ошибка называет поле. */
async function readLine(c: Ctx, allowed: readonly string[]): Promise<Result<LineInput>> {
  const body = await readBody(c)
  if (!body) return invalid('')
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
): Promise<Result<DealView>> {
  const found = await writableDeal(ctx, id)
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

export async function addLine(c: Ctx, ctx: DealContext, id: string): Promise<Result<DealView>> {
  const line = await readLine(c, ['productId', ...LINE_FIELDS])
  if (!line.ok) return line
  const { productId, quantity, unitPrice, discount = 0, discountType = 'percentage' } = line.value
  if (productId === undefined) return invalid('productId')
  if (quantity === undefined) return invalid('quantity')
  return changeLines(ctx, id, async (row) => {
    // FOR SHARE: товар не уйдёт в архив, пока строка не записана (тот же замок берёт триггер
    // deal_product_active в migrations/0011_products.ts).
    const product = await ctx.db
      .selectFrom('product')
      .select(['archived_at', 'price_eur', 'price_uah', 'price_usd'])
      .where('id', '=', productId)
      .forShare()
      .executeTakeFirst()
    if (!product) return refuse(404, 'PRODUCT_NOT_FOUND')
    if (product.archived_at !== null) return refuse(422, 'PRODUCT_ARCHIVED')
    const price = unitPrice ?? product[PRICE_COLUMN[row.currency as DealCurrency]]
    if (price === null) return refuse(422, 'PRICE_REQUIRED')
    const checked = checkDiscount({ quantity, unitPrice: Number(price), discount, discountType })
    if (!checked.ok) return checked
    await ctx.db
      .insertInto('deal_product')
      .values({
        project_id: ctx.projectId,
        deal_id: row.id,
        product_id: productId,
        ...lineColumns(line.value),
        quantity,
        unit_price: price,
        created_by: ctx.actorId,
      })
      .execute()
    return ok(null)
  })
}

export async function updateLine(
  c: Ctx,
  ctx: DealContext,
  id: string,
  lineId: string,
): Promise<Result<DealView>> {
  const line = await readLine(c, LINE_FIELDS)
  if (!line.ok) return line
  const input = line.value
  if (LINE_FIELDS.every((field) => input[field] === undefined)) return invalid('')
  return changeLines(ctx, id, async (row) => {
    const current = UUID.test(lineId)
      ? await ctx.db
          .selectFrom('deal_product')
          .select(['quantity', 'unit_price', 'discount', 'discount_type', 'tax', 'tax_method'])
          .where('id', '=', lineId)
          .where('deal_id', '=', row.id)
          .forUpdate()
          .executeTakeFirst()
      : undefined
    if (!current) return refuse(404, 'LINE_NOT_FOUND')
    // Примечание и налог правятся и у строки, где скидка уже не помещается (цену снизил перенос).
    if (PRICE_FIELDS.some((field) => input[field] !== undefined)) {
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

export async function removeLine(
  ctx: DealContext,
  id: string,
  lineId: string,
): Promise<Result<DealView>> {
  return changeLines(ctx, id, async (row) => {
    const removed = UUID.test(lineId)
      ? await ctx.db
          .deleteFrom('deal_product')
          .where('id', '=', lineId)
          .where('deal_id', '=', row.id)
          .executeTakeFirst()
      : undefined
    return removed && removed.numDeletedRows > 0n ? ok(null) : refuse(404, 'LINE_NOT_FOUND')
  })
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
    .select(['quantity', 'unit_price', 'discount', 'discount_type', 'tax', 'tax_method'])
    .where('deal_id', '=', row.id)
    .execute()
  if (lines.length === 0) return refuse(422, 'DEAL_HAS_NO_PRODUCTS')
  const total = linesTotal(lines.map(lineAmounts))
  if (total > MAX_AMOUNT) return refuse(422, 'PRODUCTS_TOTAL_TOO_LARGE')
  if (total < 0) return refuse(422, 'PRODUCTS_TOTAL_NEGATIVE')
  return total === Number(row.amount) ? ok(null) : ok({ amount: total })
}
