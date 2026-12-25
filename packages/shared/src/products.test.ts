import { describe, expect, it } from 'vitest'
import { productPriceCurrency, productPriceField } from './index.ts'

// Имена полей цены в истории товара (тикет crm-build/39): прежние три не меняются, новые — по тому же
// правилу, и по имени узнаётся валюта.

describe('поле цены в истории товара', () => {
  it('прежние имена те же, у другой валюты — такое же', () => {
    const names = { EUR: 'priceEur', UAH: 'priceUah', USD: 'priceUsd', PLN: 'pricePln' }
    for (const [currency, field] of Object.entries(names)) {
      expect(productPriceField(currency)).toBe(field)
      expect(productPriceCurrency(field)).toBe(currency)
    }
  })

  it('остальные поля — не цена', () => {
    for (const field of ['name', 'archivedAt', 'price', 'prices', 'priceEUR', 'unitPriceEur']) {
      expect(productPriceCurrency(field), field).toBeNull()
    }
  })
})
