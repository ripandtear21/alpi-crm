import { MAX_PRODUCT_NAME_LENGTH } from '@alpi/shared'
import { z } from '@hono/zod-openapi'
import { requirePermission } from '../middleware/permissions.ts'
import {
  IdSchema,
  IsoTimeSchema,
  jsonBody,
  jsonContent,
  keyRoute,
  pathParams,
} from '../openapi/openapi.ts'

// Каталог товаров для ключа API: чтение (тикет crm-integrations-api/02), создание и изменение (тикет
// crm-integrations-api/31) — с правами «товари» его роли. Список отдаётся целиком, массивом, как поля
// и метки: его же читает apps/web. Те же маршруты обслуживают и сессию. Примеры — выдуманные.

const PRODUCT_ID = 'c4a7e1d9-3b6f-4d28-9e5a-7f0b2c8d6e41'

const PriceSchema = z.number().nullable()

const ProductSchema = z
  .object({
    id: IdSchema.openapi({ description: 'Его принимает `productId` строки товара сделки' }),
    name: z.string(),
    prices: z
      .object({ EUR: PriceSchema, UAH: PriceSchema, USD: PriceSchema })
      .catchall(PriceSchema)
      .openapi({
        description:
          'Цена за единицу по валютам; null — цены в этой валюте нет. EUR, UAH и USD есть всегда, ' +
          'другая валюта проекта — ещё один ключ, только если цена в ней есть',
      }),
    archivedAt: IsoTimeSchema.nullable().openapi({
      description: 'Архивный товар в новую строку сделки не ставится; null — действует',
    }),
    createdAt: IsoTimeSchema,
  })
  .openapi('Product')

const PRODUCT_EXAMPLE = {
  id: PRODUCT_ID,
  name: 'Бронь',
  prices: { EUR: 50, UAH: 2100, USD: null },
  archivedAt: null,
  createdAt: '2026-01-15T09:30:00.000Z',
}

const view = requirePermission('products', 'view')

export const listProductsRoute = keyRoute({
  method: 'get',
  path: '/',
  tags: ['Справочники'],
  summary: 'Товары',
  description:
    'Каталог товаров проекта по названию. Пакеты, брони и оплаты — тоже товары: их строки в ' +
    'сделку добавляет `POST /v1/deals/{id}/products`. Без права «товары: смотреть» — 403.',
  middleware: [view],
  request: {
    query: z.object({
      includeArchived: z
        .enum(['true', 'false'])
        .optional()
        .openapi({ description: 'true — вместе с архивными; по умолчанию только действующие' }),
    }),
  },
  responses: {
    200: { description: 'Товары', content: jsonContent(z.array(ProductSchema), [PRODUCT_EXAMPLE]) },
  },
})

const PriceValue = z.number().min(0).nullable()
const PriceInput = PriceValue.optional().openapi({
  description: 'До двух знаков после запятой; null — убрать цену',
})

const ProductInput = {
  name: z.string().openapi({ maxLength: MAX_PRODUCT_NAME_LENGTH }),
  prices: z
    .object({ EUR: PriceInput, UAH: PriceInput, USD: PriceInput })
    .catchall(PriceValue)
    .openapi({
      description:
        'Ключ — код валюты из `GET /v1/currencies`. Меняются только названные валюты. Валюты нет в ' +
        'списке проекта — 400 `INVALID_PRODUCT`; новая цена в архивной — 422 `CURRENCY_ARCHIVED`',
    }),
}

const CreateProductBody = z.strictObject({
  name: ProductInput.name,
  prices: ProductInput.prices.optional(),
})

const UpdateProductBody = z.strictObject({
  name: ProductInput.name.optional(),
  prices: ProductInput.prices.optional(),
  archived: z
    .boolean()
    .optional()
    .openapi({ description: 'true — в архив, false — вернуть из архива' }),
})

const productResponse = (description: string) => ({
  description,
  content: jsonContent(ProductSchema, PRODUCT_EXAMPLE),
})

export const createProductRoute = keyRoute({
  method: 'post',
  path: '/',
  tags: ['Справочники'],
  summary: 'Добавить товар',
  description:
    'Новый товар каталога. Название может повторяться: проверки «такой уже есть» нет, повтор ' +
    'запроса защищает `Idempotency-Key`. Неверное тело — 400 `INVALID_PRODUCT` с путём в ' +
    '`details.path`. Право «товары: создавать».',
  middleware: [requirePermission('products', 'create')],
  request: jsonBody(CreateProductBody, { name: 'Бронь', prices: { EUR: 50, UAH: 2100 } }),
  responses: { 201: productResponse('Товар добавлен') },
})

export const updateProductRoute = keyRoute({
  method: 'put',
  path: '/{id}',
  tags: ['Справочники'],
  summary: 'Изменить товар',
  description:
    'Меняются только переданные поля. Товар не удаляется, а уходит в архив: `archived: true`. ' +
    'Строки сделок с этим товаром не меняются. Право «товары: изменять».',
  middleware: [requirePermission('products', 'edit')],
  request: {
    params: pathParams({ id: PRODUCT_ID }),
    ...jsonBody(UpdateProductBody, { prices: { USD: 55 } }),
  },
  responses: { 200: productResponse('Товар после изменения') },
})

export const getProductRoute = keyRoute({
  method: 'get',
  path: '/{id}',
  tags: ['Справочники'],
  summary: 'Товар',
  description:
    'Один товар, в том числе архивный. Товара нет в проекте — 404 `PRODUCT_NOT_FOUND`. Без ' +
    'права «товары: смотреть» — 403.',
  middleware: [view],
  request: { params: pathParams({ id: PRODUCT_ID }) },
  responses: {
    200: { description: 'Товар', content: jsonContent(ProductSchema, PRODUCT_EXAMPLE) },
  },
})
