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

describe('сумма в деньгах заявки', () => {
  const list = listOf([...START, 'RUB'])

  it('точка или запятая прямо перед числом и после него — сумма не угадывается', () => {
    for (const text of [
      '.50',
      ',50',
      '-.50',
      '. 50',
      '$.50',
      '$,50',
      '$ .50',
      '$. 50',
      '$-.50',
      '.50 $',
      '.50 USD',
      'грн.50',
      'руб.50',
      'USD.50',
      '50.',
      '50,',
      '50,-',
      '50.-',
      '50,– €',
      '50. грн',
      '1.500 EUR',
      '€ 1,500',
    ]) {
      // Как есть, строкой: проверка поля ответит `type`.
      expect(read(text, list, 'UAH'), text).toBe(text)
    }
  })

  it('точка сокращения и дробная часть — как раньше', () => {
    for (const [text, amount, currency] of [
      ['грн. 50', 50, 'UAH'],
      ['руб. 50', 50, 'RUB'],
      ['50 грн.', 50, 'UAH'],
      ['0.50', 0.5, 'UAH'],
      ['0,50', 0.5, 'UAH'],
      ['$0.50', 0.5, 'USD'],
      ['$ 50.00', 50, 'USD'],
      ['€ 1 500,50', 1500.5, 'EUR'],
      ['-3.5 USD', -3.5, 'USD'],
    ] as const) {
      expect(read(text, list, 'UAH'), text).toEqual({ amount, currency })
    }
  })
})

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
        ['20 CZK', ''],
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
      ['SEK', '100 sek'],
      ['RUB', '100 ₽', '100 р.', '100 руб.', '100 руб'],
    ] as const) {
      for (const text of texts) {
        expect(read(text, listOf([...START, code])), text).toEqual({ amount: 100, currency: code })
      }
    }
    expect(read('100 zł', listOf(START))).toEqual({ amount: 100, currency: '' })
    expect(read('100 pln', listOf(START))).toEqual({ amount: 100, currency: '' })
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
      ['$100', 'USD', 'WST'],
      ['£100', 'GBP', 'EGP'],
      ['£100', 'GBP', 'SYP'],
      ['¥100', 'JPY', 'CNY'],
      ['100 lei', 'RON', 'MDL'],
      ['Rs 100', 'PKR', 'INR'],
      ['100 р.', 'RUB', 'BYN'],
      ['100 руб.', 'RUB', 'BYN'],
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
      ['$100', 'WST'],
      ['£100', 'EGP'],
      ['¥100', 'CNY'],
      ['1000 р.', 'BYN'],
      ['1000 р', 'BYN'],
      ['1000 руб.', 'BYN'],
    ] as const) {
      const amount = Number.parseInt(text.replace(/^\D/, ''), 10)
      expect(read(text, listOf(['EUR', code])), text).toEqual({ amount, currency: '' })
    }
    expect(read('100 CA$', listOf([...START, 'CAD']))).toEqual({ amount: 100, currency: 'CAD' })
  })

  it('неоднозначный в обиходе знак — отказ, хотя в списке подходит одна валюта', () => {
    for (const [sign, code] of [
      ['kr', 'SEK'],
      ['kr.', 'DKK'],
      ['L', 'HNL'],
      ['lei', 'RON'],
      ['Rs', 'PKR'],
      ['₩', 'KRW'],
      ['R', 'ZAR'],
      ['P', 'BWP'],
      ['K', 'MMK'],
      ['k', 'MMK'],
      ['Q', 'GTQ'],
      ['Bs', 'BOB'],
      ['C$', 'NIO'],
      ['CF', 'KMF'],
      ['FCFA', 'XAF'],
      ['F CFA', 'XOF'],
      ['F\u202fCFA', 'XOF'],
      ['Kz', 'AOA'],
      ['₮', 'MNT'],
    ] as const) {
      const list = listOf([...START, code])
      expect(read(`100 ${sign}`, list), sign).toEqual({ amount: 100, currency: '' })
      expect(read(`100 ${code}`, list), code).toEqual({ amount: 100, currency: code })
    }
  })

  it('знак, который Intl даёт двум валютам мира, никогда не достаётся чужой', () => {
    const owners = new Map([
      ['$', 'USD'],
      ['£', 'GBP'],
      ['¥', 'JPY'],
      ['р.', 'RUB'],
    ])
    const signs = new Map<string, Set<string>>()
    for (const code of Intl.supportedValuesOf('currency')) {
      for (const language of ['uk', 'ru', 'en']) {
        const format = new Intl.NumberFormat(language, {
          style: 'currency',
          currency: code,
          currencyDisplay: 'narrowSymbol',
        })
        const sign = format.formatToParts(1).find(({ type }) => type === 'currency')?.value
        if (sign) signs.set(sign, (signs.get(sign) ?? new Set<string>()).add(code))
      }
    }
    const shared = [...signs].filter(([sign, codes]) => codes.size > 1 || owners.has(sign))
    expect(shared.map(([sign]) => sign)).toEqual(expect.arrayContaining(['$', 'kr', 'р.']))
    for (const [sign, codes] of shared) {
      for (const code of codes) {
        const currency = owners.get(sign) === code ? code : ''
        expect(read(`100 ${sign}`, listOf([code])), `${sign} ${code}`).toEqual({
          amount: 100,
          currency,
        })
      }
    }
  })
})
