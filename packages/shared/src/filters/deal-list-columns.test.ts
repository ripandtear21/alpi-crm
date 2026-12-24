import { describe, expect, it } from 'vitest'
import {
  DEAL_REGISTRATION_COLUMNS,
  DEFAULT_LIST_COLUMNS,
  dealProductsText,
  dealRegistrationField,
  FILTER_FIELDS,
  type FilterFieldSpec,
  LIST_COLUMNS,
  operatorsOf,
  parseColumns,
  parseFilter,
  parseSort,
} from './index.ts'

// Условия по телефону, email, вебинару и UTM Content / Term и колонки списка сделок «дата
// закрытия», «Час оновлення», товары и последняя заявка (тикет crm-filters/43): формат фильтра и
// перечень колонок. SQL — apps/api/src/filters/contact-keys.test.ts, значения колонок —
// apps/api/src/deals/list-columns.test.ts.

const field = (entity: keyof typeof FILTER_FIELDS, name: string): FilterFieldSpec => {
  const spec = (FILTER_FIELDS[entity] as Record<string, FilterFieldSpec>)[name]
  if (!spec) throw new Error(`нет поля ${entity}.${name}`)
  return spec
}

describe('условия crm-filters/43', () => {
  it('телефон — «містить цифри», «немає», «є»; email — ещё «дорівнює»; одинаково во всех списках', () => {
    for (const [entity, prefix] of [
      ['contacts', ''],
      ['deals', 'contact.'],
      ['organizations', 'contact.'],
      ['tasks', 'contact.'],
    ] as const) {
      expect(operatorsOf(field(entity, `${prefix}phone`)), entity).toEqual([
        'contains',
        'empty',
        'not_empty',
      ])
      expect(operatorsOf(field(entity, `${prefix}email`)), entity).toEqual([
        'contains',
        'eq',
        'empty',
        'not_empty',
      ])
    }
  })

  it('вебинар, UTM Content и UTM Term — те же операторы, что у UTM Campaign', () => {
    const campaign = operatorsOf(field('deals', 'registration.utmCampaign'))
    expect(campaign.length).toBeGreaterThan(0)
    for (const name of ['webinar', 'utmContent', 'utmTerm']) {
      expect(operatorsOf(field('deals', `registration.${name}`)), name).toEqual(campaign)
    }
  })

  it('телефон без единой цифры, пустой и слишком длинный — отказ', () => {
    const parse = (value: unknown) =>
      parseFilter('contacts', { and: [{ field: 'phone', op: 'contains', value }] }).ok
    expect(parse('(067) 12')).toBe(true)
    expect(parse('+')).toBe(false)
    expect(parse(' () ')).toBe(false)
    expect(parse('%')).toBe(false)
    expect(parse('олена')).toBe(false)
    expect(parse(67)).toBe(false)
    expect(parse('6'.repeat(10_000))).toBe(false)
    expect(parseFilter('contacts', { and: [{ field: 'phone', op: 'eq', value: '067' }] }).ok).toBe(
      false,
    )
  })
})

describe('колонки списка сделок crm-filters/43', () => {
  const added = ['expectedCloseDate', 'updatedAt', 'products', ...DEAL_REGISTRATION_COLUMNS]

  it('новые колонки есть, но не по умолчанию', () => {
    expect(DEAL_REGISTRATION_COLUMNS).toEqual([
      'registration.webinar',
      'registration.utmSource',
      'registration.utmMedium',
      'registration.utmCampaign',
      'registration.utmContent',
      'registration.utmTerm',
    ])
    expect(parseColumns('deals', added)).toEqual({ ok: true, columns: added })
    for (const column of added) {
      expect(LIST_COLUMNS.deals as readonly string[]).toContain(column)
      expect(DEFAULT_LIST_COLUMNS.deals as readonly string[]).not.toContain(column)
    }
  })

  it('по товарам и последней заявке сортировки нет, по датам есть', () => {
    for (const column of ['products', ...DEAL_REGISTRATION_COLUMNS]) {
      expect(parseSort('deals', `${column}:asc`), column).toBeNull()
    }
    expect(parseSort('deals', 'expectedCloseDate:asc')).not.toBeNull()
    expect(parseSort('deals', 'updatedAt:desc')).not.toBeNull()
  })

  it('поле заявки — только у колонок списка', () => {
    expect(dealRegistrationField('registration.webinar')).toBe('webinar')
    for (const column of ['webinar', 'registration.pageUrl', 'registration.', 'title']) {
      expect(dealRegistrationField(column), column).toBeNull()
    }
  })

  it('незнакомая колонка названа в отказе, пустой перечень — без названия', () => {
    expect(parseColumns('deals', ['title', 'registration.pageUrl', 'x'])).toEqual({
      ok: false,
      unknownColumn: 'registration.pageUrl',
    })
    expect(parseColumns('deals', [])).toEqual({ ok: false })
  })

  it('ячейка товаров: названия и число строк; без товаров — пусто', () => {
    expect(dealProductsText({ names: ['Курс А', 'Курс Б'], lines: 3 })).toBe('Курс А, Курс Б (3)')
    expect(dealProductsText({ names: [], lines: 0 })).toBe('')
  })
})
