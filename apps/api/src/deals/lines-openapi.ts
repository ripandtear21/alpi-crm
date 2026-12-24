import {
  AMOUNT_DISCOUNT_RULE,
  LINE_PERCENT_DECIMALS,
  LINE_QUANTITY_DECIMALS,
  MAX_LINE_COMMENT_LENGTH,
  MAX_LINE_QUANTITY,
} from '@alpi/shared'
import { z } from '@hono/zod-openapi'
import { requirePermission } from '../middleware/permissions.ts'
import { IdSchema, jsonBody, jsonContent, keyRoute, pathParams } from '../openapi/openapi.ts'
import { DEAL_EXAMPLE, DealSchema, DiscountTypeSchema, TaxMethodSchema } from './openapi.ts'
import { MAX_AMOUNT } from './store.ts'

// Строки товаров сделки для ключа API (тикет crm-integrations-api/02; логика — lines.ts): бронь,
// оплаты и пакеты сервисы пишут строками товаров, отдельных полей для них нет (решение владельца
// 2026-12-04). Те же маршруты обслуживают карточку сделки в apps/web. Ошибка схемы — 400
// INVALID_DEAL с `details.path` (dealInputHook, openapi.ts). «Підставити» —
// `/apply-products-total` — ключу не открыто: сумму сервис ставит сам, `PATCH /v1/deals/{id}`.
// Примеры — выдуманные.

const EXAMPLE_IDS = {
  deal: DEAL_EXAMPLE.id,
  line: 'e2d9b7c5-4a1f-4c83-b6e0-9d5f3a7c1b28',
  product: 'c4a7e1d9-3b6f-4d28-9e5a-7f0b2c8d6e41',
}

const DEAL_WITH_LINE = {
  ...DEAL_EXAMPLE,
  products: [
    {
      id: EXAMPLE_IDS.line,
      productId: EXAMPLE_IDS.product,
      name: 'Бронь',
      quantity: 1,
      unitPrice: 2100,
      discount: 10,
      discountType: 'percentage' as const,
      tax: 0,
      taxMethod: 'none' as const,
      comment: 'Знижка за ранню оплату',
      total: 1890,
      createdAt: '2026-11-04T10:15:00.000Z',
    },
  ],
  productsTotal: 1890,
}

const Quantity = z
  .number()
  .gt(0)
  .max(MAX_LINE_QUANTITY)
  .openapi({ description: `Больше нуля, до ${LINE_QUANTITY_DECIMALS} знаков после запятой` })
const UnitPrice = z.number().min(0).max(MAX_AMOUNT).openapi({
  description: 'Цена за единицу в валюте сделки, не больше двух знаков после запятой',
})

/** Скидка, налог и примечание: одни и те же поля у новой строки и у правки. */
const LINE_TERMS = {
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

const edit = requirePermission('deals', 'edit')
const DealParams = pathParams({ id: EXAMPLE_IDS.deal })
const LineParams = pathParams({ id: EXAMPLE_IDS.deal, lineId: EXAMPLE_IDS.line })

const LINE_RULES =
  'Сумма строки (`total`) — цена × количество, минус скидка, плюс налог при `taxMethod: exclusive`; ' +
  'округляется до копейки. Скидка суммой больше строки — 422 DISCOUNT_TOO_LARGE, в том числе когда ' +
  'меняют только количество или цену. ' +
  'Право — «сделки: изменять» и сделка в охвате изменения роли ключа (вне охвата чтения — 404). ' +
  'Сумма сделки (`amount`) не меняется: «сума по товарах» — в `productsTotal`. Изменение видно ' +
  'в истории сделки (поле `products`).'

export const addDealProductRoute = keyRoute({
  method: 'post',
  path: '/{id}/products',
  tags: ['Сделки'],
  summary: 'Добавить строку товара',
  description:
    'Бронь, оплата или пакет — строка с товаром из каталога `GET /v1/products`; время добавления ' +
    '— `createdAt` строки. Каждый запрос добавляет новую строку, даже с тем же товаром: повтор ' +
    'без дубля — только с `Idempotency-Key`. Товара нет в проекте — 404 PRODUCT_NOT_FOUND, товар ' +
    'в архиве — 422 PRODUCT_ARCHIVED. Без `unitPrice` — цена каталога в валюте сделки, нет и её — ' +
    '422 PRICE_REQUIRED. Без `discount`, `tax` и `comment` — строка без скидки, налога и ' +
    `примечания. ${LINE_RULES}`,
  middleware: [edit],
  request: {
    params: DealParams,
    ...jsonBody(
      z.strictObject({
        productId: IdSchema,
        quantity: Quantity,
        unitPrice: UnitPrice.optional(),
        ...LINE_TERMS,
      }),
      { productId: EXAMPLE_IDS.product, quantity: 1 },
    ),
  },
  responses: {
    201: {
      description: 'Сделка с новой строкой',
      content: jsonContent(DealSchema, DEAL_WITH_LINE),
    },
  },
})

export const updateDealProductRoute = keyRoute({
  method: 'put',
  path: '/{id}/products/{lineId}',
  tags: ['Сделки'],
  summary: 'Изменить строку товара',
  description:
    'Меняет переданные поля; непереданное остаётся, товар и `createdAt` строки не ' +
    `меняются. Строки нет в этой сделке — 404 LINE_NOT_FOUND. ${LINE_RULES}`,
  middleware: [edit],
  request: {
    params: LineParams,
    ...jsonBody(
      z.strictObject({
        quantity: Quantity.optional(),
        unitPrice: UnitPrice.optional(),
        ...LINE_TERMS,
      }),
      { quantity: 1, unitPrice: 2100, discount: 10, discountType: 'percentage' as const },
    ),
  },
  responses: {
    200: {
      description: 'Сделка после изменения',
      content: jsonContent(DealSchema, DEAL_WITH_LINE),
    },
  },
})

export const deleteDealProductRoute = keyRoute({
  method: 'delete',
  path: '/{id}/products/{lineId}',
  tags: ['Сделки'],
  summary: 'Удалить строку товара',
  description: `Строки нет в этой сделке, в том числе уже удалённой, — 404 LINE_NOT_FOUND. ${LINE_RULES}`,
  middleware: [edit],
  request: { params: LineParams },
  responses: { 204: { description: 'Строка удалена' } },
})
