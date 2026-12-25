import { UNACCEPTED_FIELDS, UNACCEPTED_REASONS } from '@alpi/shared'
import { describe, expect, it } from 'vitest'
import {
  contactKeys,
  customItem,
  fileItems,
  lineItems,
  publicText,
  standardItems,
  valueText,
} from './values.ts'

// Разбор разделов `pipedrive_unmapped` (тикет crm-pipedrive-sync/45) без базы: закрытый перечень, чужие и
// повреждённые значения, адреса без ключей. Данные выдуманные.

const KEY = 'X-Amz-Signature=0123abcd'

describe('перечень закрытый', () => {
  it('незнакомый раздел поля и служебные номера не показываются', () => {
    const extra = {
      label_ids: [5],
      origin_id: 'x1',
      channel_id: 7,
      lead_id: 'l1',
      content: '<p>текст</p>',
      зовсім_нове: 'x',
    }
    for (const type of ['deal', 'lead', 'contact', 'organization', 'task'] as const) {
      expect(standardItems(type, extra), type).toEqual([])
    }
    expect(lineItems({ 7001: { product_attachment_id: 5, sum: 10 } }, new Map())).toEqual([])
    expect(contactKeys({ im: ['x'] }, new Set())).toEqual([])
  })

  it('файл: прежняя причина `remote` ещё переносится, незнакомая — не показывается', () => {
    const file = (reason: unknown) => fileItems({ 1: { name: 'a.pdf', reason } })
    expect(file('remote')).toEqual([])
    expect(file('toString')).toEqual([])
    expect(file(null)).toEqual([])
    expect(file('no_url').map((item) => item.reason)).toEqual(['file_no_url'])
    expect(file('too_large').map((item) => item.reason)).toEqual(['file_too_large'])
    expect(file('empty').map((item) => item.reason)).toEqual(['file_empty'])
  })

  it('порядок строк — как в карточке, а не как в базе', () => {
    const section = { note: '<p>a</p>', subject: 's', priority: 264, due_date: 'd' }
    expect(standardItems('task', section).map((item) => item.field)).toEqual([
      'subject',
      'due_date',
      'priority',
      'note',
    ])
  })

  it('слова ответа — только из общего перечня', () => {
    const all = [
      ...standardItems('lead', { title: 'a', source_name: 'b', add_time: 'c' }),
      ...lineItems({ 1: { item_price: -1, tax: 5 } }, new Map([['1', 'Курс']])),
      ...contactKeys({ phones: ['x'], emails: ['y'] }, new Set()),
      customItem('k', 1, null),
    ]
    for (const item of all) {
      expect(UNACCEPTED_REASONS).toContain(item.reason)
      if (item.field !== null) expect(UNACCEPTED_FIELDS).toContain(item.field)
    }
  })
})

describe('повреждённое значение карточку не роняет', () => {
  it.each([null, undefined, 5, 'текст', [], [null], { a: null }])('раздел %j', (section) => {
    expect(standardItems('deal', section)).toEqual([])
    expect(contactKeys(section, new Set())).toEqual([])
    expect(lineItems(section, new Map())).toEqual([])
    expect(fileItems(section)).toEqual([])
  })

  it('значение не той формы — пустое', () => {
    expect(valueText({ a: { b: 1 } })).toBeNull()
    expect(valueText('  ')).toBeNull()
    expect(contactKeys({ phones: [null, {}], emails: 'x' }, new Set())).toMatchObject([
      { value: null, reason: 'bad_phone' },
      { value: null, reason: 'bad_phone' },
    ])
  })

  it('составные значения Pipedrive — текстом', () => {
    expect(valueText({ value: 10.5, currency: 'UAH' })).toBe('10.5 UAH')
    expect(valueText({ amount: -1, currency: 'EUR' })).toBe('-1 EUR')
    expect(valueText({ value: '2026-01-01', until: '2026-02-01' })).toBe('2026-01-01 – 2026-02-01')
    expect(valueText([3, 4])).toBe('3, 4')
    expect(valueText(false)).toBe('false')
  })
})

describe('адреса и ключи', () => {
  it('у адреса Pipedrive и у адреса с подписью параметров нет', () => {
    expect(publicText('https://vygadka.pipedrive.com/v1/files/5/download?api_token=abc')).toBe(
      'https://vygadka.pipedrive.com/v1/files/5/download',
    )
    expect(publicText(`Див. https://files.example.com/a.pdf?${KEY}&x=1#t далі`)).toBe(
      'Див. https://files.example.com/a.pdf далі',
    )
    expect(publicText('https://user:pass@files.example.com/a')).toBe('https://files.example.com/a')
    expect(publicText('api_token=abcdef і access_token=zzz')).toBe('api_token=… і access_token=…')
  })

  it.each([
    'upload_token',
    'client_secret',
    'password',
    'pwd',
    'Signature',
    'Credential',
    'Policy',
    'Expires',
    'sig',
    'X-Amz-Date',
    'key',
    'access-key',
    'apiKey',
    'apikey_v2',
    'rlkey',
    'resourcekey',
  ])('параметр %s один, без других признаков ключа, — адрес без параметров', (name) => {
    expect(publicText(`https://files.example.com/a?x=1&amp;${name}=0123abcd`)).toBe(
      'https://files.example.com/a',
    )
    expect(valueText(`Див. https://files.example.com/a?${name}=0123abcd`)).toBe(
      'Див. https://files.example.com/a',
    )
    expect(publicText(`https://files.example.com/a#${name}=0123abcd`)).toBe(
      'https://files.example.com/a',
    )
  })

  it.each([
    "https://example.com/об'єкт?page=2#b і ціна 5; а чи так? x=1",
    'ключ = 5, ціна=7; token та password без значення; знижка 10% (a&b)',
    'https://medium.com/@user і https://example.com/a%2Fb?q=50%25&n=%ZZ',
    'https://example.com/tokens?page=2',
    'рядок\nрядок\t\u00a0кінець',
  ])('обычный адрес и текст — как есть: %j', (text) => {
    expect(publicText(text)).toBe(text)
  })

  it('слово с `=` в обычном тексте: вырезан один кусок', () => {
    expect(publicText('Умови: policy=2026; решта = без змін?')).toBe(
      'Умови: policy=… решта = без змін?',
    )
  })

  it.each([
    ['https://site.example.com/login?next=/files/5?token=S', 'https://site.example.com/login'],
    ['https://files.example.com/a?page=2;sig=S', 'https://files.example.com/a'],
    ['files.example.com/a?page=2#sig=S', 'files.example.com/a'],
    ['https://files.example.com/a;sig=S', 'https://files.example.com/a'],
    ['files.example.com/a&key=S', 'files.example.com/a'],
    [
      'https://files.example.com/мій файл.pdf?page=2#token=S',
      'https://files.example.com/мій файл.pdf',
    ],
    [
      'https://www.google.com/url?q=https%3A%2F%2Ffiles.example.com%2Fa%3FX-Amz-Signature%3DS',
      'https://www.google.com/url',
    ],
    // Закодирован дважды и четырежды; рядом — негодная последовательность.
    ['https://example.com/go?n=%ZZ&u=a%253Fsig%253DS', 'https://example.com/go'],
    ['https://example.com/go?u=a%2525253Fto%2525256Ben%2525253DS', 'https://example.com/go'],
    // Разделители только закодированные, и разделителя нет вовсе.
    ['https://example.com/go/files%3Fsig%3DS', 'https://example.com/go/files'],
    ['api_token%3DS', 'api_token=…'],
    // Ключ раньше первого разделителя.
    ['api_token=S&page=2', 'api_token=…'],
    ['"api_token=S;page=2"', '"api_token=…'],
  ])('ключ внутри другого параметра или закодирован: %s', (text, shown) => {
    expect(publicText(text)).toBe(shown)
  })

  it('адрес Pipedrive без схемы, вложенный и закодированный — без параметров', () => {
    expect(publicText('vygadka.pipedrive.com/b?x=5')).toBe('vygadka.pipedrive.com/b')
    expect(publicText('https://example.com/go?u=https%3A%2F%2Fvygadka%2Epipedrive%2Ecom')).toBe(
      'https://example.com/go',
    )
  })

  it('имя и пароль — у любой схемы и в закодированном адресе', () => {
    expect(publicText('ftp://user:pass@files.example.com/a?page=2')).toBe(
      'ftp://files.example.com/a?page=2',
    )
    expect(publicText('https://user:p%2Fss@files.example.com/a')).toBe(
      'https://files.example.com/a',
    )
    expect(publicText('https://example.com/go?u=ftp%3A%2F%2Fuser%3Apass%40files.example.com')).toBe(
      'https://example.com/go?u=ftp://files.example.com',
    )
  })

  it('время растёт вместе с длиной, а не с её квадратом', () => {
    const LENGTH = 65_000
    const parts = ['a', 'token', '%', '%25', '25', '://', '://a:', 'a=', 'sig?', 'key;', '@']
    const started = performance.now()
    for (const part of parts) {
      publicText(part.repeat(LENGTH / part.length))
      publicText(`%${part.repeat(LENGTH / part.length)}=`)
    }
    expect(performance.now() - started).toBeLessThan(1_500)
  })

  it.each([
    ['апостроф', "'"],
    ['кавычка', '"'],
    ['<', '<'],
    ['>', '>'],
  ])('%s адреса не обрывает: подпись после него вырезана', (_, sign) => {
    expect(publicText(`Див. https://files.example.com/об${sign}єкт.pdf?${KEY} далі`)).toBe(
      `Див. https://files.example.com/об${sign}єкт.pdf далі`,
    )
    expect(publicText(`https://user:p${sign}ass@files.example.com/a`)).toBe(
      'https://files.example.com/a',
    )
    expect(publicText(`api_token=ab${sign}cdef далі`)).toBe('api_token=… далі')
  })

  it('адрес внутри разметки: подписи и всего после неё нет', () => {
    expect(publicText('<a href="https://files.example.com/a.pdf?sig=0123abcd">файл</a>')).toBe(
      '<a href="https://files.example.com/a.pdf',
    )
    expect(
      publicText('<a href="https://example.com/a">https://vygadka.pipedrive.com/b?x=0123</a>'),
    ).toBe('<a href="https://example.com/a">https://vygadka.pipedrive.com/b')
  })

  it('адрес с пробелом в пути, без `https://` или с негодным портом — тоже без ключа', () => {
    expect(publicText('https://files.example.com/мій файл.pdf?X-Amz-Date=1&sig=0123 далі')).toBe(
      'https://files.example.com/мій файл.pdf далі',
    )
    expect(publicText('files.example.com/a?page=2&key=0123abcd')).toBe('files.example.com/a')
    expect(publicText('https://user:pass@files.example.com:0123x/a?key=0123')).toBe(
      'https://files.example.com:0123x/a',
    )
  })
})

describe('причины', () => {
  it('телефон: записан, но без подписи; сверх предела; не номер', () => {
    const ten = new Set(Array.from({ length: 10 }, (_, i) => `+38050000001${i}`))
    const reason = (raw: unknown, phones: ReadonlySet<string>) =>
      contactKeys({ phones: [raw] }, phones)[0]?.reason
    const home = { value: '+380500000010', label: 'home' }
    expect(reason(home, ten)).toBe('phone_label')
    expect(reason({ value: '+380501112233', label: 'home' }, ten)).toBe('phone_limit')
    expect(reason('+380501112233', ten)).toBe('phone_limit')
    // Номер из CRM потом убрали: место есть, значит не принята была подпись.
    expect(reason(home, new Set())).toBe('phone_label')
    expect(reason({ value: 'немає', label: 'home' }, ten)).toBe('bad_phone')
  })

  it('своё поле: список и пользователь — номера, дата — дата, остальное — тип', () => {
    const reason = (type: string, raw: unknown) =>
      customItem('k', raw, { name: 'Поле', nameRu: null, type }).reason
    expect(reason('single_option', 99)).toBe('unknown_option')
    expect(reason('multi_option', '3,4')).toBe('unknown_option')
    expect(reason('user', { id: 5, name: 5 })).toBe('unknown_user')
    expect(reason('date', '20265-01-01')).toBe('bad_date')
    expect(reason('date_range', { value: 'x' })).toBe('bad_date')
    expect(reason('number', 'сто')).toBe('bad_value')
    expect(reason('single_option', 'сто')).toBe('bad_value')
  })

  it('скидка суммой — без знака процента', () => {
    const discount = (discount_type: string) =>
      lineItems({ 1: { discount: 5, discount_type } }, new Map())[0]?.value
    expect(discount('percentage')).toBe('5 %')
    expect(discount('amount')).toBe('5')
  })
})
