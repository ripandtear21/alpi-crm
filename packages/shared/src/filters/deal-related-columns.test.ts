import { describe, expect, it } from 'vitest'
import type { CustomFilterField } from './custom.ts'
import {
  DEAL_RELATED_COLUMNS,
  LIST_COLUMNS,
  parseColumns,
  parseDealRelatedColumn,
  parseSort,
  SORTABLE_COLUMNS,
} from './index.ts'

// Колонки полей основного контакта и организации в списке сделок (тикет crm-pipedrive-look/16):
// стандартные (телефон, email, адрес, сайт) — среди колонок списка сделок, свои поля —
// `contact.custom.<id|код>`, `organization.custom.<id|код>` из каталога сделок (поля с отметкой
// `via`). Сортировки по ним нет. Значения — apps/api/src/deals/related-columns.test.ts.

const CONTACT_FIELD = '0b6f5f0e-1c2d-4e3f-8a9b-000000000001'
const ORGANIZATION_FIELD = '0b6f5f0e-1c2d-4e3f-8a9b-000000000002'
const DEAL_FIELD = '0b6f5f0e-1c2d-4e3f-8a9b-000000000003'

/** Каталог сделок: своё поле сделки и поля контакта и организации с отметкой `via`. */
const CATALOG: CustomFilterField[] = [
  { id: DEAL_FIELD, code: 'dzherelo', type: 'text' },
  { id: CONTACT_FIELD, code: 'misto', type: 'text', via: 'contact' },
  { id: ORGANIZATION_FIELD, code: 'galuz', type: 'single_option', via: 'organization' },
]

describe('колонки полей контакта и организации в списке сделок', () => {
  it('стандартные поля контакта и организации — колонки списка сделок, но не контактов и организаций', () => {
    expect(DEAL_RELATED_COLUMNS).toEqual([
      'contact.phone',
      'contact.email',
      'organization.address',
      'organization.website',
    ])
    for (const column of DEAL_RELATED_COLUMNS) {
      expect(LIST_COLUMNS.deals).toContain(column)
      const refusal = { ok: false, unknownColumn: column }
      expect(parseColumns('contacts', [column])).toEqual(refusal)
      expect(parseColumns('organizations', [column])).toEqual(refusal)
    }
    expect(parseColumns('deals', ['title', 'contact.phone', 'organization.website'])).toEqual({
      ok: true,
      columns: ['title', 'contact.phone', 'organization.website'],
    })
  })

  it('своё поле контакта и организации — по id или коду из каталога, в ответе — с id', () => {
    expect(parseColumns('deals', ['contact.custom.misto'], CATALOG)).toEqual({
      ok: true,
      columns: [`contact.custom.${CONTACT_FIELD}`],
    })
    expect(
      parseColumns('deals', [`organization.custom.${ORGANIZATION_FIELD.toUpperCase()}`], CATALOG),
    ).toEqual({ ok: true, columns: [`organization.custom.${ORGANIZATION_FIELD}`] })
    // Повтор того же поля по коду и id — одна колонка.
    expect(
      parseColumns('deals', ['contact.custom.misto', `contact.custom.${CONTACT_FIELD}`], CATALOG),
    ).toEqual({ ok: true, columns: [`contact.custom.${CONTACT_FIELD}`] })
  })

  it('поле не из каталога (скрыто от роли, в архиве) и поле чужой записи — unknownCustomField', () => {
    // Поле контакта не ищется как поле организации и наоборот.
    expect(parseColumns('deals', ['organization.custom.misto'], CATALOG)).toEqual({
      ok: false,
      unknownCustomField: 'organization.custom.misto',
    })
    // Своё поле сделки не колонка `contact.custom.…`.
    expect(parseColumns('deals', ['contact.custom.dzherelo'], CATALOG)).toEqual({
      ok: false,
      unknownCustomField: 'contact.custom.dzherelo',
    })
    // Скрытое от роли поле в каталог не попадает.
    expect(parseColumns('deals', ['contact.custom.misto'], [])).toEqual({
      ok: false,
      unknownCustomField: 'contact.custom.misto',
    })
  })

  it('колонки контакта и организации только у сделок; `deal.custom.…` и часть интервала — не колонка', () => {
    // Незнакомая колонка названа в отказе (тикет crm-filters/43).
    for (const [entity, column] of [
      ['contacts', 'contact.custom.misto'],
      ['deals', 'deal.custom.dzherelo'],
      ['deals', 'contact.name'],
    ] as const) {
      expect(parseColumns(entity, [column], CATALOG)).toEqual({ ok: false, unknownColumn: column })
    }
    expect(parseColumns('deals', ['contact.custom.misto.start'], CATALOG).ok).toBe(false)
  })

  it('сортировки по колонкам контакта и организации нет', () => {
    for (const column of DEAL_RELATED_COLUMNS) {
      expect(SORTABLE_COLUMNS.deals as readonly string[]).not.toContain(column)
      expect(parseSort('deals', `${column}:asc`)).toBeNull()
    }
    expect(parseSort('deals', 'contact.custom.misto:asc', CATALOG)).toBeNull()
  })

  it('разбор ключа колонки: стандартное поле, своё поле записи, другая колонка — null', () => {
    expect(parseDealRelatedColumn('contact.phone')).toEqual({ record: 'contact', field: 'phone' })
    expect(parseDealRelatedColumn('contact.email')).toEqual({ record: 'contact', field: 'email' })
    expect(parseDealRelatedColumn('organization.address')).toEqual({
      record: 'organization',
      field: 'address',
    })
    expect(parseDealRelatedColumn('organization.website')).toEqual({
      record: 'organization',
      field: 'website',
    })
    expect(parseDealRelatedColumn(`contact.custom.${CONTACT_FIELD}`)).toEqual({
      record: 'contact',
      custom: CONTACT_FIELD,
    })
    expect(parseDealRelatedColumn('organization.custom.galuz')).toEqual({
      record: 'organization',
      custom: 'galuz',
    })
    for (const column of [
      'title',
      'contact',
      'organization',
      'custom.dzherelo',
      'deal.custom.dzherelo',
      'contact.address',
      'organization.phone',
      'contact.custom.misto.start',
    ]) {
      expect(parseDealRelatedColumn(column)).toBeNull()
    }
  })
})
