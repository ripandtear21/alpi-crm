import {
  AMOUNT_DISCOUNT_RULE,
  DISCOUNT_TYPES,
  LINE_PERCENT_DECIMALS,
  LINE_QUANTITY_DECIMALS,
  MAX_LINE_COMMENT_LENGTH,
  MAX_LINE_QUANTITY,
  TAX_METHODS,
} from '@alpi/shared'
import { z } from '@hono/zod-openapi'
import { IdSchema } from '../openapi/openapi.ts'
import { MAX_AMOUNT } from './store.ts'

// Поля строки товара в запросах ключа API: общие у маршрутов строк (lines-openapi.ts) и создания
// сделки со строками (openapi.ts, тикет crm-deals/31). Последнее слово — за разбором в lines.ts.

export const DiscountTypeSchema = z.enum(DISCOUNT_TYPES).openapi({
  description: 'Вид скидки: `percentage` — процент, `amount` — сумма в валюте сделки',
})

export const TaxMethodSchema = z.enum(TAX_METHODS).openapi({
  description:
    '`none` — без налога, `inclusive` — налог уже в цене, `exclusive` — налог сверху; сумму меняет только `exclusive`',
})

export const LineQuantitySchema = z
  .number()
  .gt(0)
  .max(MAX_LINE_QUANTITY)
  .openapi({ description: `Больше нуля, до ${LINE_QUANTITY_DECIMALS} знаков после запятой` })

export const LinePriceSchema = z.number().min(0).max(MAX_AMOUNT).openapi({
  description: 'Цена за единицу в валюте сделки, не больше двух знаков после запятой',
})

/** Скидка, налог и примечание: одни и те же поля у новой строки и у правки. */
export const LINE_TERMS = {
  discount: z
    .number()
    .min(0)
    .max(MAX_AMOUNT)
    .openapi({
      description:
        `Процент 0–100, до ${LINE_PERCENT_DECIMALS} знаков после запятой, или сумма в валюте ` +
        'сделки с копейками — по `discountType`. ' +
        (AMOUNT_DISCOUNT_RULE === 'line'
          ? 'Скидка суммой — на всю строку, не на единицу'
          : 'Скидка суммой — на каждую единицу'),
    })
    .optional(),
  discountType: DiscountTypeSchema.optional(),
  tax: z
    .number()
    .min(0)
    .max(100)
    .openapi({
      description: `Ставка налога в процентах, до ${LINE_PERCENT_DECIMALS} знаков после запятой`,
    })
    .optional(),
  taxMethod: TaxMethodSchema.optional(),
  comment: z
    .string()
    .nullable()
    .openapi({
      description: 'Примечание строки, без пробелов по краям; null или пустая строка — убрать',
      maxLength: MAX_LINE_COMMENT_LENGTH,
    })
    .optional(),
}

/** Новая строка: товар и количество обязательны, без цены — цена каталога. */
export const NewLineSchema = z.strictObject({
  productId: IdSchema,
  quantity: LineQuantitySchema,
  unitPrice: LinePriceSchema.optional(),
  ...LINE_TERMS,
})
