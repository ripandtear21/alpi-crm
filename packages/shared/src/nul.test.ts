import { describe, expect, it } from 'vitest'
import { NUL, parseJsonWithoutNul, withoutNul } from './index.ts'

// Символ с кодом 0 в данных, которые нельзя отклонить (тикет crm-build/43): он убирается, остальное
// остаётся. Данные выдуманные.

describe('withoutNul', () => {
  it('убирает символ из строк и ключей на любой глубине, остальное не трогает', () => {
    const value = {
      name: `Оле${NUL}на${NUL}`,
      [`k${NUL}ey`]: [NUL, 1, null, true, { deep: `а${NUL}б` }],
    }
    expect(withoutNul(value)).toEqual({
      name: 'Олена',
      key: ['', 1, null, true, { deep: 'аб' }],
    })
  })
})

describe('parseJsonWithoutNul', () => {
  it('символ убран, текст \\u0000 шестью знаками остаётся', () => {
    const text = '{"a":"x\\u0000y","b":"\\\\u0000","c":{"d\\u0000":["\\u0000"]}}'
    expect(parseJsonWithoutNul(text)).toEqual({ a: 'xy', b: '\\u0000', c: { d: [''] } })
  })

  it('не JSON — та же ошибка, что у JSON.parse', () => {
    expect(() => parseJsonWithoutNul('{"a":')).toThrow(SyntaxError)
  })
})
