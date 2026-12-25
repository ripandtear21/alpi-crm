import type { ProjectCurrencies } from '@alpi/shared'
import { describe, expect, it } from 'vitest'
import { fieldInput } from './deal-fields.ts'

// Знаки валют в деньгах заявки (тикет crm-build/41): узнаются по списку валют проекта, неоднозначный не
// угадывается. Пустая валюта — отказ `currency` в журнале источника (deal-targets.test.ts).

const START = ['EUR', 'UAH', 'USD']

const listOf = (codes: readonly string[], archived: readonly string[] = []): ProjectCurrencies =>
  new Map([...codes, ...archived].map((code) => [code, { archived: archived.includes(code) }]))

const read = (text: string, currencies: ProjectCurrencies, currency = '') =>
  fieldInput('money', text, { timezone: 'Europe/Kyiv', currency, currencies })

describe('знак валюты в деньгах заявки', () => {
  it('прежние знаки и коды — как раньше, что бы ещё ни было в списке', () => {
    for (const list of [listOf(START), listOf([...START, 'PLN', 'SEK', 'GBP'])]) {
      for (const [text, currency] of [
        ['€ 20', 'EUR'],
        ['20 eur', 'EUR'],
        ['20 ₴', 'UAH'],
        ['20 грн', 'UAH'],
        ['20 грн.', 'UAH'],
        ['20 UAH', 'UAH'],
        ['$20', 'USD'],
        ['20 usd', 'USD'],
        ['20 CZK', 'CZK'],
        ['20 злотих', ''],
        ['20 constructor', ''],
      ] as const) {
        expect(read(text, list), text).toEqual({ amount: 20, currency })
      }
      expect(read('20', list, 'UAH')).toEqual({ amount: 20, currency: 'UAH' })
    }
  })

  it('знак валюты из списка проекта; валюты в списке нет — валюта не названа', () => {
    for (const [code, ...texts] of [
      ['PLN', '100 zł', 'zł100', '100 ZŁ', '100 zł.', '100 pln'],
      ['CZK', '100 Kč', '100 Kc\u030c'],
      ['BRL', 'R$ 100'],
      ['HUF', '100 Ft'],
      ['TRY', '₺100'],
      ['KZT', '100 ₸'],
      ['GBP', '£100'],
      ['SEK', '100 kr', '100 kr.'],
      ['RON', '100 lei'],
    ] as const) {
      for (const text of texts) {
        expect(read(text, listOf([...START, code])), text).toEqual({ amount: 100, currency: code })
      }
    }
    expect(read('100 zł', listOf(START))).toEqual({ amount: 100, currency: '' })
    expect(read('100 kr', listOf(START))).toEqual({ amount: 100, currency: '' })
  })

  it('архивная валюта узнаётся: отказ назовёт её', () => {
    expect(read('100 zł', listOf(START, ['PLN']))).toEqual({ amount: 100, currency: 'PLN' })
  })

  it('знак подходит двум валютам списка — не угадывается, и архивная тоже считается', () => {
    for (const [text, ...codes] of [
      ['100 kr', 'SEK', 'NOK'],
      ['100 kr.', 'DKK', 'SEK'],
      ['$100', 'USD', 'CAD'],
      ['$100', 'USD', 'AUD'],
      ['£100', 'GBP', 'EGP'],
      ['£100', 'GBP', 'SYP'],
      ['¥100', 'JPY', 'CNY'],
      ['100 lei', 'RON', 'MDL'],
      ['Rs 100', 'PKR', 'INR'],
    ] as const) {
      const [first = '', second = ''] = codes
      for (const list of [listOf(codes), listOf([first], [second]), listOf([second], [first])]) {
        expect(read(text, list), `${text}: ${codes}`).toEqual({ amount: 100, currency: '' })
      }
      // Код называет валюту и рядом с соседкой.
      expect(read(`100 ${second}`, listOf(codes))).toEqual({ amount: 100, currency: second })
    }
  })

  it('знак со своей валютой чужой не достаётся, даже если его валюты в списке нет', () => {
    for (const [text, code] of [
      ['$100', 'CAD'],
      ['£100', 'EGP'],
      ['¥100', 'CNY'],
    ] as const) {
      expect(read(text, listOf(['EUR', code])), text).toEqual({ amount: 100, currency: '' })
    }
    expect(read('100 CA$', listOf([...START, 'CAD']))).toEqual({ amount: 100, currency: 'CAD' })
  })
})
