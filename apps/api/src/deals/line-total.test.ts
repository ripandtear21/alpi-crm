import {
  type AmountDiscountRule,
  DISCOUNT_TYPES,
  type LineAmounts,
  lineTotal,
  sumLineTotals,
  TAX_METHODS,
} from '@alpi/shared'
import { type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createRandom } from '../seed/random.ts'
import { type ApiHarness, startApiHarness } from '../testing/api-harness.ts'

// Сумма строки товара (тикет crm-deals/22): в запросах CRM её формулы нет, считает одна функция —
// lineTotal (packages/shared/src/deal-lines.ts). Здесь та же формула записана отдельно на SQL и
// посчитана PostgreSQL в numeric: на одном наборе строк функция обязана дать то же до копейки, для
// обоих правил скидки суммой.

const RULES: AmountDiscountRule[] = ['line', 'unit']

/** Цены и количества, на которых двоичные дроби ошибаются, и границы. */
const HARD_PRICES = [0, 0.01, 0.1, 0.2, 1.01, 2.67, 19.99, 333.33, 999_999_999_999.99]
const HARD_QUANTITIES = [1, 0.000001, 0.1, 0.333333, 1.005, 2.5, 2.675, 1_000_000]

function cases(): Required<LineAmounts>[] {
  const lines: Required<LineAmounts>[] = []
  for (const unitPrice of HARD_PRICES) {
    for (const quantity of HARD_QUANTITIES) {
      for (const discountType of DISCOUNT_TYPES) {
        for (const taxMethod of TAX_METHODS) {
          lines.push({ quantity, unitPrice, discount: 0.01, discountType, tax: 0.5, taxMethod })
        }
      }
    }
  }
  const random = createRandom(22)
  for (let i = 0; i < 1000; i++) {
    lines.push({
      quantity: random.int(1, 9_999_999) / 10 ** random.int(0, 6),
      unitPrice: random.int(0, 9_999_999) / 100,
      discount: random.int(0, 10_000) / 100,
      discountType: random.pick(DISCOUNT_TYPES),
      tax: random.int(0, 1_000_000) / 10_000,
      taxMethod: random.pick(TAX_METHODS),
    })
  }
  return lines
}

describe('сумма строки: функция и PostgreSQL', () => {
  let h: ApiHarness

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_line_total')
  })

  afterAll(async () => {
    await h?.stop()
  })

  async function inSql(db: Kysely<never>, lines: LineAmounts[], rule: AmountDiscountRule) {
    const { rows } = await sql<{ total: string; all: string }>`
      with line as (
        select n, (l->>'quantity')::numeric as quantity, (l->>'unitPrice')::numeric as price,
          (l->>'discount')::numeric as discount, l->>'discountType' as discount_type,
          (l->>'tax')::numeric as tax, l->>'taxMethod' as tax_method
        from jsonb_array_elements(${JSON.stringify(lines)}::jsonb) with ordinality as x(l, n)
      ), net as (
        select *, case
            when discount_type = 'percentage' then price * quantity * (100 - discount) * 0.01
            when ${rule}::text = 'line' then price * quantity - discount
            else (price - discount) * quantity
          end as net
        from line
      ), total as (
        select n, round(
          case when tax_method = 'exclusive' then net * (100 + tax) * 0.01 else net end, 2
        ) as total from net
      )
      select total::text, (sum(total) over ())::text as all from total order by n
    `.execute(db)
    return rows
  }

  it('одни и те же суммы строк и итог — для обоих правил', async () => {
    const lines = cases()
    const db = h.owner as unknown as Kysely<never>
    for (const rule of RULES) {
      const rows = await inSql(db, lines, rule)
      expect(rows).toHaveLength(lines.length)
      const wrong = lines.flatMap((line, i) => {
        const total = lineTotal(line, rule)
        return total === Number(rows[i]?.total) ? [] : [{ line, total, sql: rows[i]?.total }]
      })
      expect(wrong, rule).toEqual([])
    }
  })

  it('прежние строки — без скидки и налога, целое количество: сумма как у прежнего запроса', async () => {
    const lines = cases().map(({ unitPrice }, i) => ({ quantity: (i % 50) + 1, unitPrice }))
    const { rows } = await sql<{ total: string; all: string }>`
      select ((l->>'quantity')::int * (l->>'unitPrice')::numeric(14, 2))::text as total,
        (sum((l->>'quantity')::int * (l->>'unitPrice')::numeric(14, 2)) over ())::text as all
      from jsonb_array_elements(${JSON.stringify(lines)}::jsonb) with ordinality as x(l, n)
      order by n
    `.execute(h.owner)
    expect(lines.map((line) => lineTotal(line))).toEqual(rows.map((row) => Number(row.total)))
    expect(sumLineTotals(lines.map((line) => lineTotal(line)))).toBe(Number(rows[0]?.all))
  })
})
