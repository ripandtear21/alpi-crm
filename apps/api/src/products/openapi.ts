import { z } from '@hono/zod-openapi'
import { requirePermission } from '../middleware/permissions.ts'
import { IdSchema, IsoTimeSchema, jsonContent, keyRoute, pathParams } from '../openapi/openapi.ts'

// Каталог товаров для ключа API (тикет crm-integrations-api/02): только чтение, право «товари:
// бачити». Список отдаётся целиком, массивом, как поля и метки: его же читает apps/web.
// Создание и изменение товара ключу не открыты. Примеры — выдуманные.

const PRODUCT_ID = 'c4a7e1d9-3b6f-4d28-9e5a-7f0b2c8d6e41'

const PriceSchema = z.number().nullable()

const ProductSchema = z
  .object({
    id: IdSchema.openapi({ description: 'Его принимает `productId` строки товара сделки' }),
    name: z.string(),
    prices: z.object({ EUR: PriceSchema, UAH: PriceSchema, USD: PriceSchema }).openapi({
      description: 'Цена за единицу по валютам; null — цены в этой валюте нет',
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
