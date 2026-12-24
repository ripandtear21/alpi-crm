import { describe, expect, it } from 'vitest'
import {
  type ParsedRegistration,
  parseRegistration,
  registrationE164,
  registrationEventId,
  registrationPhone,
} from './registration.ts'

// Разбор тела регистрации (тикет crm-intake/06) без базы: что уходит в столбцы, а что — в
// `extra`. Телефон и email — выдуманные.

const base = { event_id: 'evt-1', phone: '+380671234567' }

function parsed(body: Record<string, unknown>): ParsedRegistration {
  const result = parseRegistration(body)
  if (!result.ok) throw new Error(`тело отклонено: ${result.code}`)
  return result.value
}

describe('registered_at', () => {
  it.each([
    ['0001-01-01T00:00:00Z', '0001-01-01T00:00:00.000Z'],
    ['9999-12-31T23:59:59Z', '9999-12-31T23:59:59.000Z'],
    ['2026-11-27T09:15:00+02:00', '2026-11-27T07:15:00.000Z'],
  ])('год 1–9999 по UTC — в столбец: «%s»', (raw, iso) => {
    const value = parsed({ ...base, registered_at: raw })
    expect(value.registeredAt).toBe(iso)
    expect(value.extra).toEqual({})
  })

  it.each([
    '0000-01-01T00:00:00Z',
    '-000001-01-01T00:00:00Z',
    '+010000-01-01T00:00:00Z',
    '0001-01-01T00:00:00+01:00',
    'вчора',
  ])('год вне 1–9999 по UTC или не дата — null, как прислано — в extra: «%s»', (raw) => {
    const value = parsed({ ...base, registered_at: raw })
    expect(value.registeredAt).toBeNull()
    expect(value.extra).toEqual({ registered_at: raw })
  })
})

describe('телефон (тикет crm-intake/15)', () => {
  it.each([
    // Без dial_code — как прислан.
    [' 067 123 45 67 ', null, '067 123 45 67', '+380671234567'],
    ['612 345 678', null, '612 345 678', null],
    ['067-12', null, '067-12', null],
    ['067 123 45 67', 'Україна', '067 123 45 67', '+380671234567'],
    // Код страны из заявки.
    ['0671234567', '380', '+380671234567', '+380671234567'],
    ['380671234567', '+380', '+380671234567', '+380671234567'],
    ['(612) 345-678', '+34', '+34612345678', '+34612345678'],
    ['030/1234567', '49', '+49301234567', '+49301234567'],
    // 067… с кодом Франции — французский, а не украинский.
    ['0671234567', '33', '+33671234567', '+33671234567'],
    // Свой код у номера уже есть, добавочный или такого номера не бывает — как прислан.
    ['+380 67 123 45 67', '34', '+380 67 123 45 67', '+380671234567'],
    ['0049 30 1234567', '49', '0049 30 1234567', '+49301234567'],
    ['612 345 678 доб. 12', '34', '612 345 678 доб. 12', null],
    ['067-12', '380', '067-12', null],
    // «+38» — украинский код без нуля, который остался в номере, а не начало словенского +386.
    ['0671234567', '+38', '+380671234567', '+380671234567'],
    ['0441234567', '+38', '+380441234567', '+380441234567'],
    ['671234567', '38', '+380671234567', '+380671234567'],
    ['380671234567', '+38', '+380671234567', '+380671234567'],
    // Код записан иначе или уже стоит в номере, в том числе вместе с нулём.
    ['067 123 45 67', '00380', '+380671234567', '+380671234567'],
    ['067 123 45 67', ' + 380 ', '+380671234567', '+380671234567'],
    ['380 (067) 123-45-67', '+380', '+380671234567', '+380671234567'],
    ['34 612 345 678', '34', '+34612345678', '+34612345678'],
    ['0 0 49 30 1234567', '49', '0 0 49 30 1234567', '+49301234567'],
    // Ноль в начале — часть номера (Италия, Кот-д’Ивуар) или лишний (Польша).
    ['06 1234 5678', '39', '+390612345678', '+390612345678'],
    ['07 12 34 56 78', '225', '+2250712345678', '+2250712345678'],
    ['0 512 345 678', '48', '+48512345678', '+48512345678'],
    ['8 916 123 45 67', '7', '+79161234567', '+79161234567'],
    ['(202) 555-0123', '1', '+12025550123', '+12025550123'],
    // Код не страны: другую страну по нему не выбирают.
    ['1212345678', '35', '1212345678', null],
    // Верный номер, но длиннее 15 цифр: в столбец E.164 не идёт.
    ['+49 30123456789012', null, '+49 30123456789012', null],
    // Не номер.
    ['немає', '380', null, null],
    ['1'.repeat(101), null, null, null],
  ])('«%s» с dial_code %s — контакту «%s», E.164 %s', (raw, code, phone, e164) => {
    expect(registrationPhone(raw, code)).toBe(phone)
    expect(registrationE164(phone)).toBe(e164)
  })

  it.each([
    [{}, ['CONTACT_KEYS_MISSING']],
    [{ phone: '  ', email: '' }, ['CONTACT_KEYS_MISSING']],
    [{ phone: 'немає' }, ['PHONE_INVALID', 'CONTACT_KEYS_MISSING']],
    [{ phone: 'немає', email: 'a@b' }, ['PHONE_INVALID', 'CONTACT_KEYS_MISSING', 'EMAIL_INVALID']],
    [{ phone: 'немає', email: 'a@example.com' }, ['PHONE_INVALID']],
    [{ phone: '067-12' }, ['PHONE_INVALID']],
    [{ phone: '067-12', email: 'a@b' }, ['PHONE_INVALID', 'EMAIL_INVALID']],
    [{ phone: '0671234567' }, []],
  ])('%j принимается с предупреждениями %j', (body, warnings) => {
    expect(parsed({ event_id: 'evt-1', ...body }).warnings).toEqual(warnings)
  })
})

describe('строки, которые PostgreSQL не хранит', () => {
  const lone = String.fromCharCode(0xd83d)
  const low = String.fromCharCode(0xde00)
  const replacement = String.fromCharCode(0xfffd)
  const nul = String.fromCharCode(0)

  it('одиночная половинка суррогатной пары в extra (строки и ключи, вложенные тоже) — U+FFFD', () => {
    const value = parsed({
      ...base,
      comment: `abc${lone}`,
      [`key${low}`]: [`x${low}y`, { [`in${lone}`]: `${lone}${low}${low}` }],
    })
    expect(value.extra).toEqual({
      comment: `abc${replacement}`,
      [`key${replacement}`]: [
        `x${replacement}y`,
        { [`in${replacement}`]: `${lone}${low}${replacement}` },
      ],
    })
  })

  it('две старшие половинки подряд перед младшей — заменяется только первая', () => {
    expect(parsed({ ...base, comment: `${lone}${lone}${low}` }).extra).toEqual({
      comment: `${replacement}${lone}${low}`,
    })
  })

  it('полная суррогатная пара (эмодзи) не меняется', () => {
    expect(parsed({ ...base, comment: 'ok 😀' }).extra).toEqual({ comment: 'ok 😀' })
  })

  it('строковые поля — так же: без NUL, половинка — U+FFFD', () => {
    const value = parsed({ ...base, name: `Оле${nul}на${lone}`, form: `${low}форма` })
    expect(value.text.name).toBe(`Олена${replacement}`)
    expect(value.text.form).toBe(`${replacement}форма`)
  })
})

describe('язык общения (тикет crm-tasks/19)', () => {
  it('строка — как прислана и в extra: справочник проекта знает только сервер', () => {
    const value = parsed({ ...base, language: ' Українська ' })
    expect(value.language).toBe('Українська')
    expect(value.extra).toEqual({ language: ' Українська ' })
    expect(value.warnings).toEqual([])
  })

  it.each([undefined, null, ''])('не прислан (%j) — null без предупреждения', (language) => {
    const value = parsed({ ...base, language })
    expect([value.language, value.warnings]).toEqual([null, []])
  })

  it.each([[['uk']], [{ code: 'uk' }]])('не строка (%j) — предупреждение', (language) => {
    const value = parsed({ ...base, language })
    expect([value.language, value.warnings]).toEqual([null, ['LANGUAGE_UNKNOWN']])
    expect(value.extra).toEqual({ language })
  })
})

describe('ключ __proto__', () => {
  it('ключ __proto__ из тела — обычный ключ extra и попадает в JSON', () => {
    const body = JSON.parse(
      '{"event_id":"evt-1","phone":"+380671234567","__proto__":{"polluted":1},"a":{"__proto__":2}}',
    ) as Record<string, unknown>
    const { extra } = parsed(body)
    expect(Object.hasOwn(extra, '__proto__')).toBe(true)
    expect(Object.getOwnPropertyDescriptor(extra, '__proto__')?.value).toEqual({ polluted: 1 })
    expect(JSON.parse(JSON.stringify(extra))).toEqual(
      JSON.parse('{"__proto__":{"polluted":1},"a":{"__proto__":2}}'),
    )
    expect(JSON.stringify(extra)).toBe('{"__proto__":{"polluted":1},"a":{"__proto__":2}}')
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
  })
})

describe('registrationEventId', () => {
  const nul = String.fromCharCode(0)

  it.each([
    [{ event_id: '  evt-1 ' }, 'evt-1'],
    [{ event_id: 42 }, '42'],
    [{ event_id: true }, 'true'],
    [{ event_id: `ev${nul}t` }, 'evt'],
    [{ event_id: `${'x'.repeat(250)}${nul.repeat(10)}` }, 'x'.repeat(250)],
  ])('%j → «%s», как в разборе тела', (body, id) => {
    expect(registrationEventId(body)).toBe(id)
    expect(parsed({ ...base, ...body }).eventId).toBe(id)
  })

  it.each([
    [{}],
    [{ event_id: null }],
    [{ event_id: '   ' }],
    [{ event_id: ` ${nul} ` }],
    [{ event_id: 'x'.repeat(256) }],
    [{ event_id: { id: 1 } }],
    [null],
    [[1]],
  ])('%j → null, разбор — INVALID_EVENT_ID или INVALID_REGISTRATION', (body) => {
    expect(registrationEventId(body)).toBeNull()
    expect(parseRegistration(body).ok).toBe(false)
  })
})
