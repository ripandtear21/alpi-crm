import { describe, expect, it } from 'vitest'
import { isCurrencyCode, PRODUCT_CURRENCIES, STARTER_CURRENCIES } from './index.ts'

// Валюты проекта (тикет crm-build/38): вид кода. Есть ли такая валюта в проекте, решает база.

describe('валюты проекта', () => {
  it('код — три заглавные латинские буквы', () => {
    for (const code of [...STARTER_CURRENCIES, 'PLN']) expect(isCurrencyCode(code)).toBe(true)
    for (const code of ['eur', 'EU', 'EURO', 'ЄВР', ' EUR', '', null, 5, ['EUR']]) {
      expect(isCurrencyCode(code), JSON.stringify(code)).toBe(false)
    }
  })

  // Пока цена товара — столбцы, а добавление валюты закрыто (crm-build/39, crm-build/40).
  it('начальный список — валюты цен товара в том же порядке', () => {
    expect(STARTER_CURRENCIES).toEqual(PRODUCT_CURRENCIES)
  })
})
