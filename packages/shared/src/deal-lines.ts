// Строка товара в сделке: скидка, налог и сумма строки (тикет crm-deals/22; решение владельца
// 2026-12-24, .scratch/crm-mvp/spec.md, 13.0.5, пункт 7).
//
// Сумму строки считает только этот файл: сервер, экран, «Підставити», слияние и сверка с Pipedrive
// берут её отсюда, SQL-запросы сумму строк не считают. Порядок: цена × количество, минус скидка,
// плюс налог, если он «сверху»; налог «в цене» сумму не меняет. Округление одно, в конце, — до
// копейки, половина копейки — от нуля (как numeric в PostgreSQL). Считается целыми числами
// (BigInt): в двоичных дробях 1,005 × 1 дало бы 1,00 вместо 1,01.

/** Вид скидки: процент или сумма в валюте сделки. Названия — как в API Pipedrive. */
export const DISCOUNT_TYPES = ['percentage', 'amount'] as const
export type DiscountType = (typeof DISCOUNT_TYPES)[number]

/** Налог: без налога, уже в цене, сверху цены. Названия — как в API Pipedrive. */
export const TAX_METHODS = ['none', 'inclusive', 'exclusive'] as const
export type TaxMethod = (typeof TAX_METHODS)[number]

/** К чему относится скидка суммой: ко всей строке или к каждой единице. */
export type AmountDiscountRule = 'line' | 'unit'

/**
 * Правило скидки суммой. `line` — рабочее предположение: так считает Pipedrive по сообщению
 * https://devcommunity.pipedrive.com/t/7460, официальной формулы нет, проверит пробный прогон
 * (crm-pipedrive-sync/33). Менять — здесь: расчёт, границы скидки и описание API следуют за ним.
 */
export const AMOUNT_DISCOUNT_RULE: AmountDiscountRule = 'line'

/** Наибольшее количество в строке. */
export const MAX_LINE_QUANTITY = 1_000_000
/**
 * Знаков после запятой у количества. Сколько отдаёт Pipedrive, он не пишет; столько же хранит база
 * (migrations/0078_line_discount_tax_comment.ts).
 */
export const LINE_QUANTITY_DECIMALS = 6
/** Знаков после запятой у процента скидки и ставки налога. */
export const LINE_PERCENT_DECIMALS = 4
/** Наибольшая длина примечания строки. */
export const MAX_LINE_COMMENT_LENGTH = 5_000
/** Сколько строк принимает создание сделки (`products`); остальные добавляются к готовой сделке. */
export const MAX_NEW_DEAL_LINES = 100
/** Сколько участников принимает создание сделки (`participants`); остальные — к готовой сделке. */
export const MAX_NEW_DEAL_PARTICIPANTS = 100

/** То, что в строке правит человек; товар и id строки не меняются. */
export const LINE_VALUE_FIELDS = [
  'quantity',
  'unitPrice',
  'discount',
  'discountType',
  'tax',
  'taxMethod',
  'comment',
] as const

/** От чего зависит, помещается ли скидка в строку (`discountFits`). */
export const LINE_DISCOUNT_FIELDS = ['quantity', 'unitPrice', 'discount', 'discountType'] as const

/** Десятичное число: из JSON или формы — number, из numeric базы — строка. */
export type DecimalInput = number | string

/** То, от чего зависит сумма строки. Без скидки и налога — просто цена × количество. */
export interface LineAmounts {
  quantity: DecimalInput
  unitPrice: DecimalInput
  discount?: DecimalInput
  discountType?: DiscountType
  /** Ставка налога, процент. */
  tax?: DecimalInput
  taxMethod?: TaxMethod
}

/** Точное десятичное: units / 10^scale. */
interface Exact {
  units: bigint
  scale: number
}

function exact(value: DecimalInput): Exact {
  const match = /^([+-]?)(\d+)(?:\.(\d*))?(?:e([+-]?\d+))?$/i.exec(String(value).trim())
  if (!match) throw new RangeError(`не десятичное число: ${value}`)
  const [, sign, whole = '', fraction = '', exponent = '0'] = match
  const units = BigInt(`${sign === '-' ? '-' : ''}${whole}${fraction}`)
  const scale = fraction.length - Number(exponent)
  return scale < 0 ? { units: units * 10n ** BigInt(-scale), scale: 0 } : { units, scale }
}

const times = (a: Exact, b: Exact): Exact => ({
  units: a.units * b.units,
  scale: a.scale + b.scale,
})

/** Единицы числа при `scale` знаках; `scale` не меньше, чем у самого числа. */
const unitsAt = (value: Exact, scale: number) => value.units * 10n ** BigInt(scale - value.scale)

function minus(a: Exact, b: Exact): Exact {
  const scale = Math.max(a.scale, b.scale)
  return { units: unitsAt(a, scale) - unitsAt(b, scale), scale }
}

/** `value` × (100 + `percent`) %; для скидки `percent` отрицательный. */
function addPercent(value: Exact, percent: Exact): Exact {
  const factor = { units: unitsAt(exact(100), percent.scale) + percent.units, scale: percent.scale }
  const product = times(value, factor)
  return { units: product.units, scale: product.scale + 2 }
}

/** Единицы числа при `digits` знаках; половина — от нуля. */
function rounded(value: Exact, digits: number): bigint {
  if (value.scale <= digits) return unitsAt(value, digits)
  const step = 10n ** BigInt(value.scale - digits)
  const half = value.units < 0n ? -step / 2n : step / 2n
  return (value.units + half) / step
}

const toNumber = (units: bigint, digits: number) => Number(`${units}e-${digits}`)

/** Число, округлённое до `digits` знаков без ошибок двоичных дробей: 1.005 до двух — 1.01. */
export function roundDecimal(value: DecimalInput, digits: number): number {
  return toNumber(rounded(exact(value), digits), digits)
}

/** Цена × количество минус скидка — точно, до налога и округления. */
function discounted(line: LineAmounts, rule: AmountDiscountRule): Exact {
  const quantity = exact(line.quantity)
  const price = exact(line.unitPrice)
  const discount = exact(line.discount ?? 0)
  if (line.discountType === 'amount') {
    return rule === 'unit'
      ? times(minus(price, discount), quantity)
      : minus(times(price, quantity), discount)
  }
  return addPercent(times(price, quantity), { units: -discount.units, scale: discount.scale })
}

/** Сумма строки с копейками. `rule` передаёт только сверка вариантов (pipedrive-sync/probe.ts). */
export function lineTotal(
  line: LineAmounts,
  rule: AmountDiscountRule = AMOUNT_DISCOUNT_RULE,
): number {
  const net = discounted(line, rule)
  const total = line.taxMethod === 'exclusive' ? addPercent(net, exact(line.tax ?? 0)) : net
  return toNumber(rounded(total, 2), 2)
}

/** «Сума по товарах» из готовых сумм строк (`lineTotal`): 0,1 + 0,2 = 0,3. */
export function sumLineTotals(totals: readonly number[]): number {
  return toNumber(
    totals.reduce((sum, total) => sum + rounded(exact(total), 2), 0n),
    2,
  )
}

/**
 * Скидка не больше того, с чего она снимается: сумма строки до налога не меньше нуля. `rule`
 * передают только тесты: предел закреплён для обоих правил.
 */
export function discountFits(
  line: LineAmounts,
  rule: AmountDiscountRule = AMOUNT_DISCOUNT_RULE,
): boolean {
  return discounted(line, rule).units >= 0n
}

/**
 * Скидка суммой, пересчитанная вместе с ценой строки: та же доля цены. Копейки отбрасываются, чтобы
 * скидка не стала больше строки.
 */
export function rescaledDiscount(
  discount: DecimalInput,
  priceBefore: DecimalInput,
  priceAfter: DecimalInput,
): number {
  const before = exact(priceBefore)
  if (before.units === 0n) return 0
  const product = times(exact(discount), exact(priceAfter))
  const scale = Math.max(product.scale, before.scale)
  return toNumber((unitsAt(product, scale) * 100n) / unitsAt(before, scale), 2)
}
