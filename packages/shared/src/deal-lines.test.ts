import { describe, expect, it } from 'vitest'
import {
  AMOUNT_DISCOUNT_RULE,
  discountFits,
  type LineAmounts,
  lineTotal,
  rescaledDiscount,
  roundDecimal,
  sumLineTotals,
} from './deal-lines.ts'

// Сумма строки товара (тикет crm-deals/22). Порядок — как описывает Pipedrive: поля discount и tax
// строки — https://developers.pipedrive.com/docs/api/v1/openapi-v2.yaml, «цена × количество − скидка» —
// https://devcommunity.pipedrive.com/t/7460. Ожидаемые суммы посчитаны вручную.

const line = (fields: Partial<LineAmounts>): LineAmounts => ({
  quantity: 1,
  unitPrice: 100,
  ...fields,
})

describe('lineTotal', () => {
  it.each<[string, Partial<LineAmounts>, number]>([
    ['без скидки и налога', { quantity: 3, unitPrice: 19.99 }, 59.97],
    ['2,5 штуки', { quantity: 2.5, unitPrice: 40 }, 100],
    ['процент', { quantity: 3, discount: 10, discountType: 'percentage' }, 270],
    ['процент без вида скидки', { quantity: 3, discount: 10 }, 270],
    ['процент с дробью', { quantity: 2, discount: 12.5, discountType: 'percentage' }, 175],
    ['скидка 100 %', { quantity: 3, discount: 100, discountType: 'percentage' }, 0],
    ['сумма — на всю строку', { quantity: 3, discount: 10, discountType: 'amount' }, 290],
    ['сумма — вся строка', { quantity: 3, discount: 300, discountType: 'amount' }, 0],
    ['налог сверху', { quantity: 2, tax: 20, taxMethod: 'exclusive' }, 240],
    ['налог в цене', { quantity: 2, tax: 20, taxMethod: 'inclusive' }, 200],
    ['ставка есть, способ «без налога»', { quantity: 2, tax: 20, taxMethod: 'none' }, 200],
    ['ставка есть, способа нет', { quantity: 2, tax: 20 }, 200],
    [
      'скидка суммой, затем налог: (2 × 100 − 10) × 1,2',
      { quantity: 2, discount: 10, discountType: 'amount', tax: 20, taxMethod: 'exclusive' },
      228,
    ],
    [
      'скидка процентом, затем налог: 200 × 0,9 × 1,2',
      { quantity: 2, discount: 10, discountType: 'percentage', tax: 20, taxMethod: 'exclusive' },
      216,
    ],
    ['нулевая цена', { unitPrice: 0, tax: 20, taxMethod: 'exclusive' }, 0],
    ['строки из базы', { quantity: '2.500000', unitPrice: '40.10', discount: '0.0000' }, 100.25],
  ])('%s', (_name, fields, total) => {
    expect(lineTotal(line(fields))).toBe(total)
  })

  it.each<[string, Partial<LineAmounts>, number]>([
    // Двоичные дроби дали бы 1,00 и 2,67: 1.005 * 100 = 100.49999999999999.
    ['1,005', { quantity: 1.005, unitPrice: 1 }, 1.01],
    ['2,675', { quantity: 2.675, unitPrice: 1 }, 2.68],
    ['1,005 — цена с налогом', { unitPrice: 1, tax: 0.5, taxMethod: 'exclusive' }, 1.01],
    ['полкопейки процентом', { unitPrice: 0.01, discount: 50 }, 0.01],
    ['меньше полкопейки', { quantity: 0.499999, unitPrice: 0.01 }, 0],
    // Округление одно: 0,335 × 1,2 = 0,402, а с округлением до налога было бы 0,34 × 1,2 = 0,41.
    [
      'налог — до округления',
      { quantity: 0.5, unitPrice: 0.67, tax: 20, taxMethod: 'exclusive' },
      0.4,
    ],
    ['наибольшая цена', { unitPrice: 999_999_999_999.99 }, 999_999_999_999.99],
    [
      'большая сумма, скидка копейка',
      { unitPrice: 999_999_999_999.99, discount: 0.01, discountType: 'amount' },
      999_999_999_999.98,
    ],
    ['большое количество', { quantity: 1_000_000, unitPrice: 1234.56 }, 1_234_560_000],
    ['0,000001', { quantity: 0.000001, unitPrice: 5000 }, 0.01],
    ['запись с экспонентой', { quantity: 1e-7, unitPrice: 1e12 }, 100_000],
    // Отрицательную цену видит только сверка с Pipedrive: половина копейки — от нуля.
    ['отрицательная', { quantity: 1.005, unitPrice: -1 }, -1.01],
  ])('трудные числа: %s', (_name, fields, total) => {
    expect(lineTotal(line(fields))).toBe(total)
  })

  it('правило скидки суммой: на строку и на единицу; считает действующее, другое — по запросу', () => {
    const discounted = line({ quantity: 3, discount: 10, discountType: 'amount' })
    expect(lineTotal(discounted, 'line')).toBe(290)
    expect(lineTotal(discounted, 'unit')).toBe(270)
    expect(lineTotal(discounted)).toBe(lineTotal(discounted, AMOUNT_DISCOUNT_RULE))
    // 2,5 × (19,99 − 1,5) × 1,2 = 55,47; 2,5 × 19,99 − 1,5 = 48,475, с налогом 58,17.
    const taxed = line({
      quantity: 2.5,
      unitPrice: 19.99,
      discount: 1.5,
      discountType: 'amount',
      tax: 20,
      taxMethod: 'exclusive',
    })
    expect(lineTotal(taxed, 'unit')).toBe(55.47)
    expect(lineTotal(taxed, 'line')).toBe(58.17)
    // Процент от правила не зависит.
    const percent = line({ quantity: 3, discount: 10, discountType: 'percentage' })
    expect(lineTotal(percent, 'unit')).toBe(lineTotal(percent, 'line'))
  })

  it('не число — ошибка, а не сумма', () => {
    expect(() => lineTotal(line({ quantity: Number.NaN }))).toThrow(RangeError)
    expect(() => lineTotal(line({ unitPrice: '' }))).toThrow(RangeError)
  })
})

describe('sumLineTotals', () => {
  it('0,1 + 0,2 = 0,3; складываются округлённые суммы строк; строк нет — 0', () => {
    expect(sumLineTotals([0.1, 0.2])).toBe(0.3)
    const half = lineTotal(line({ quantity: 0.5, unitPrice: 0.01 }))
    expect(sumLineTotals([half, half, half])).toBe(0.03)
    expect(sumLineTotals([])).toBe(0)
    expect(sumLineTotals([1.01, -2.02])).toBe(-1.01)
    const big = 333_333_333_333.33
    expect(sumLineTotals([big, big, big])).toBe(999_999_999_999.99)
  })
})

describe('скидка и цена', () => {
  it('discountFits: скидка не больше строки — точно, без округления', () => {
    const fits = (fields: Partial<LineAmounts>, rule: 'line' | 'unit') =>
      discountFits(line({ discountType: 'amount', ...fields }), rule)
    expect(fits({ quantity: 3, discount: 300 }, 'line')).toBe(true)
    expect(fits({ quantity: 3, discount: 300.01 }, 'line')).toBe(false)
    expect(fits({ quantity: 3, discount: 100 }, 'unit')).toBe(true)
    expect(fits({ quantity: 3, discount: 100.01 }, 'unit')).toBe(false)
    expect(fits({ quantity: 3, unitPrice: 0.1, discount: 0.3 }, 'line')).toBe(true)
    // Полкопейки не хватает: 0,5 × 0,01 меньше 0,01.
    expect(fits({ quantity: 0.5, unitPrice: 0.01, discount: 0.01 }, 'line')).toBe(false)
  })

  it('rescaledDiscount: та же доля цены, лишнее отбрасывается', () => {
    expect(rescaledDiscount('10.0000', '100.00', '4000.00')).toBe(400)
    expect(rescaledDiscount(10, 30, 1300)).toBe(433.33)
    expect(rescaledDiscount(1, 3, 2)).toBe(0.66)
    expect(rescaledDiscount(30, 30, 7.77)).toBe(7.77)
    expect(rescaledDiscount(5, 0, 100)).toBe(0)
  })

  it('roundDecimal: половина — от нуля', () => {
    expect(roundDecimal(1.005, 2)).toBe(1.01)
    expect(roundDecimal(-1.005, 2)).toBe(-1.01)
    expect(roundDecimal(0.1 + 0.2, 2)).toBe(0.3)
    expect(roundDecimal(1e21, 2)).toBe(1e21)
  })
})
