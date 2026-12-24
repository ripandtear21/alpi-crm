import { describe, expect, it } from 'vitest'
import {
  formatPhone,
  internationalPhone,
  normalizeEmail,
  normalizePhone,
  phoneKey,
  phoneLinks,
  phoneSearchDigits,
  phoneSpellings,
  phoneTail,
  phoneText,
  UA_MOBILE_CODES,
} from './phone.ts'

// Телефон и email контакта (тикеты crm-deals/03 и crm-deals/18): номер хранится как введён,
// сравнивается ключом; email — в нижнем регистре. Номера вымышленные.

describe('phoneKey', () => {
  it.each([
    // «+» или «00» в начале — «+» и цифры.
    ['+380671234567', '+380671234567'],
    ['+38 (067) 123-45-67', '+380671234567'],
    ['(+380) 67 123 45 67', '+380671234567'],
    ['00380671234567', '+380671234567'],
    ['+34 612 345 678', '+34612345678'],
    ['0034 612 345 678', '+34612345678'],
    ['＋380671234567', '+380671234567'],
    // Неполный номер с «+» — тоже «+» и цифры.
    ['+38067123', '+38067123'],
    // Ноль междугороднего набора внутри международного номера.
    ['+380 (067) 123-45-67', '+380671234567'],
    ['+44 (0)20 7946 0958', '+442079460958'],
    // 380 и ещё 9 цифр.
    ['380671234567', '+380671234567'],
    ['38 067 123 45 67', '+380671234567'],
    // 11–15 цифр без «+», с «+» номер верный.
    ['34612345678', '+34612345678'],
    ['48 601 234 567', '+48601234567'],
    // … и неверный.
    ['80671234567', '80671234567'],
    ['999 999 999 99', '99999999999'],
    // 0 и 9 цифр с кодом украинского мобильного оператора.
    ['0671234567', '+380671234567'],
    ['067 123 45 67', '+380671234567'],
    ['(099) 123-45-67', '+380991234567'],
    // Остальное — сами цифры: 0… с другим кодом, 9 цифр без нуля, короткий.
    ['032 212 34 56', '0322123456'],
    ['0612345678', '0612345678'],
    ['671234567', '671234567'],
    ['612 345 678', '612345678'],
    ['102', '102'],
    // Добавочный номер входит в ключ.
    ['+380671234567 доб. 12', '+38067123456712'],
    ['067 123 45 67 доб. 12', '067123456712'],
    ['612 345 678 доб. 99', '61234567899'],
    ['Іван: 067 123 45 67', '+380671234567'],
  ])('«%s» → %s', (input, key) => {
    expect(phoneKey(input)).toBe(key)
  })

  it.each(['', '   ', 'телефон', '+', '()-'])('без цифр «%s» — null', (input) => {
    expect(phoneKey(input)).toBeNull()
  })

  it('«612345678» не равен ни испанскому, ни украинскому номеру', () => {
    const key = phoneKey('612345678')
    expect(key).not.toBe(phoneKey('+34612345678'))
    expect(key).not.toBe(phoneKey('+380612345678'))
  })

  it('каждый код мобильного оператора — украинский номер', () => {
    for (const code of UA_MOBILE_CODES) {
      expect(phoneKey(`${code}1234567`)).toBe(`+38${code}1234567`)
    }
  })

  it('ключ номера, который CRM записала раньше (E.164), — он сам', () => {
    for (const input of ['0671234567', '+390612345678', '+4915112345678', '+6834000']) {
      const stored = normalizePhone(input) as string
      expect(phoneKey(stored)).toBe(stored)
    }
  })
})

describe('phoneText', () => {
  it('номер как введён, без пробелов по краям', () => {
    expect(phoneText('  067 123-45-67, доб. 12 ')).toBe('067 123-45-67, доб. 12')
    expect(phoneText('7')).toBe('7')
  })

  it('без цифр, длиннее 100 знаков, с нулевым символом — null', () => {
    expect(phoneText('немає')).toBeNull()
    expect(phoneText('1'.repeat(100))).toBe('1'.repeat(100))
    expect(phoneText('1'.repeat(101))).toBeNull()
    expect(phoneText('067\u0000123')).toBeNull()
  })
})

describe('последние 9 цифр', () => {
  it('одни у разных записей номера', () => {
    for (const input of ['+380671234567', '0671234567', '671234567', '80671234567']) {
      expect(phoneTail(phoneKey(input) as string)).toBe('671234567')
    }
  })

  it('короткий номер двух клиентов не связывает', () => {
    expect(phoneTail('102')).toBe('102')
    expect(phoneLinks('12345678')).toBe(false)
    expect(phoneLinks('123456789')).toBe(true)
    expect(phoneLinks('+38067123')).toBe(false)
  })
})

describe('internationalPhone', () => {
  it('известная страна — E.164', () => {
    expect(internationalPhone('067 123 45 67')).toBe('+380671234567')
    expect(internationalPhone('00 34 612 345 678')).toBe('+34612345678')
  })

  it.each(['612 345 678', '102', '+38067123', '+380671234567 доб. 12', 'немає'])(
    '«%s» — null',
    (input) => {
      expect(internationalPhone(input)).toBeNull()
    },
  )
})

describe('phoneSearchDigits', () => {
  it.each([
    ['067 123', '067123'],
    ['+38067123', '38067123'],
    ['67123', '67123'],
    ['0038067123', '38067123'],
    ['0012', '0012'],
  ])('«%s» → %s', (input, digits) => {
    expect(phoneSearchDigits(input)).toBe(digits)
  })
})

describe('phoneSpellings', () => {
  it('записи номера с тем же ключом', () => {
    expect(phoneSpellings('+380671234567').sort()).toEqual(
      [
        '+380671234567',
        '00380671234567',
        '380671234567',
        '+3800671234567',
        '003800671234567',
        '3800671234567',
        '0671234567',
      ].sort(),
    )
    expect(phoneSpellings('+34612345678')).not.toContain('0612345678')
    expect(phoneSpellings('612345678')).toEqual(['612345678'])
  })
})

describe('normalizePhone', () => {
  it.each([
    '0671234567',
    '067 123 45 67',
    '(067) 123-45-67',
    '+380671234567',
    '380671234567',
    '+38 (067) 123-45-67',
  ])('украинский номер «%s» → +380671234567', (input) => {
    expect(normalizePhone(input)).toBe('+380671234567')
  })

  it('польский номер сохраняется польским', () => {
    expect(normalizePhone('+48 601 234 567')).toBe('+48601234567')
    expect(normalizePhone('+48601234567')).toBe('+48601234567')
  })

  it.each(['', '   ', 'abc', '123', '067', '+380', '0671234567890123', 'телефон', '+0671234567'])(
    'мусор «%s» не разбирается',
    (input) => {
      expect(normalizePhone(input)).toBeNull()
    },
  )
})

describe('normalizeEmail', () => {
  it('приводит к нижнему регистру и обрезает пробелы', () => {
    expect(normalizeEmail('  Test.User@Example.COM ')).toBe('test.user@example.com')
  })

  it.each(['', 'not-an-email', 'a@b', '@example.com', `${'a'.repeat(250)}@example.com`])(
    'не email «%s» — null',
    (input) => {
      expect(normalizeEmail(input)).toBeNull()
    },
  )
})

describe('formatPhone', () => {
  it('номер с «+» — в международном виде своей страны', () => {
    expect(formatPhone('+380671234567')).toBe('+380 67 123 4567')
    expect(formatPhone('+48601234567')).toBe('+48 601 234 567')
  })

  it.each([
    '',
    'не номер',
    '+380',
    '067 123 45 67',
    '612345678',
    '+380671234567 доб. 12',
    '+380671234567 Іван',
  ])('«%s» — как введено', (input) => {
    expect(formatPhone(input)).toBe(input)
  })
})
