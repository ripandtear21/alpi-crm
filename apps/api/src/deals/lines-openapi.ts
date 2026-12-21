import { z } from '@hono/zod-openapi'
import { requirePermission } from '../middleware/permissions.ts'
import { IdSchema, jsonBody, jsonContent, keyRoute, pathParams } from '../openapi/openapi.ts'
import { MAX_QUANTITY } from './lines.ts'
import { DEAL_EXAMPLE, DealSchema } from './openapi.ts'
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
      total: 2100,
      createdAt: '2026-11-04T10:15:00.000Z',
    },
  ],
  productsTotal: 2100,
}

const Quantity = z.number().int().min(1).max(MAX_QUANTITY)
const UnitPrice = z.number().min(0).max(MAX_AMOUNT)

const edit = requirePermission('deals', 'edit')
const DealParams = pathParams({ id: EXAMPLE_IDS.deal })
const LineParams = pathParams({ id: EXAMPLE_IDS.deal, lineId: EXAMPLE_IDS.line })

const LINE_RULES =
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
    'в архиве — 422 PRODUCT_ARCHIVED, нет ни `unitPrice`, ни цены каталога в валюте сделки — ' +
    `422 PRICE_REQUIRED. ${LINE_RULES}`,
  middleware: [edit],
  request: {
    params: DealParams,
    ...jsonBody(
      z.strictObject({
        productId: IdSchema,
        quantity: Quantity,
        unitPrice: UnitPrice.optional().openapi({
          description:
            'Цена за единицу в валюте сделки, не больше двух знаков после запятой; по умолчанию — из каталога',
        }),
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
    'Меняет количество, цену или оба; непереданное остаётся, товар и `createdAt` строки не ' +
    `меняются. Строки нет в этой сделке — 404 LINE_NOT_FOUND. ${LINE_RULES}`,
  middleware: [edit],
  request: {
    params: LineParams,
    ...jsonBody(
      z.strictObject({
        quantity: Quantity.optional(),
        unitPrice: UnitPrice.optional().openapi({
          description: 'Цена за единицу в валюте сделки, не больше двух знаков после запятой',
        }),
      }),
      { quantity: 1, unitPrice: 2100 },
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
