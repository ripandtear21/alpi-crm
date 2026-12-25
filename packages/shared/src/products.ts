import type { CurrencyCode, STARTER_CURRENCIES } from './currencies.ts'

// Каталог товаров проекта (тикет crm-deals/06; spec.md MVP, раздел 3.2 — `product`): общие типы
// API `/api/v1/products` и экрана «Настройки → Товари».

/** Наибольшая длина названия товара. */
export const MAX_PRODUCT_NAME_LENGTH = 200

/**
 * Цены товара по валютам: null — цены в этой валюте нет. Ключи EUR, UAH и USD есть всегда, другая
 * валюта — только с ценой (тикет crm-build/39).
 */
export type ProductPrices = Record<(typeof STARTER_CURRENCIES)[number], number | null> & {
  [currency: CurrencyCode]: number | null
}

/** Товар в ответах API. */
export interface ProductSummary {
  id: string
  name: string
  prices: ProductPrices
  /** Отметка архива; null — действующий. */
  archivedAt: string | null
  createdAt: string
}

/**
 * Коды ошибок API каталога товаров (вдобавок к PERMISSION_DENIED). INVALID_PRODUCT — тело
 * запроса не той формы или валюты нет в проекте, CURRENCY_ARCHIVED — новая цена в архивной валюте;
 * `details.path` — какое поле.
 */
export type ProductsErrorCode = 'INVALID_PRODUCT' | 'PRODUCT_NOT_FOUND' | 'CURRENCY_ARCHIVED'

const PRICE_FIELD = /^price([A-Z][a-z]{2})$/

/**
 * Поле цены в истории товара (change_log): `priceEur`. Имена те же, что до миграции 0097, поэтому
 * прежние записи читаются и отменяются наравне с новыми.
 */
export const productPriceField = (currency: CurrencyCode) =>
  `price${currency.charAt(0)}${currency.slice(1).toLowerCase()}`

/** Валюта поля цены из истории товара; null — это не цена. */
export const productPriceCurrency = (field: string): CurrencyCode | null =>
  PRICE_FIELD.exec(field)?.[1]?.toUpperCase() ?? null
