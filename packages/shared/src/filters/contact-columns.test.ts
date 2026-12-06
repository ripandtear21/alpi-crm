import { describe, expect, it } from 'vitest'
import { DEFAULT_LIST_COLUMNS, LIST_COLUMNS, parseColumns, parseSort } from './index.ts'

// Колонки списка контактов как в Pipedrive (тикет crm-pipedrive-look/19): закрытые и открытые
// сделки, дата следующей задачи и «Власник» — среди колонок, по умолчанию — набор и порядок
// Pipedrive; сортируется только «Власник» (по имени). Значения — apps/api/src/contacts/list-columns.test.ts.

describe('колонки списка контактов', () => {
  it('новые колонки есть среди колонок списка и выгрузки', () => {
    for (const column of ['closedDeals', 'openDeals', 'nextTaskDate', 'owner'] as const) {
      expect(LIST_COLUMNS.contacts).toContain(column)
    }
    expect(parseColumns('contacts', ['closedDeals', 'openDeals', 'nextTaskDate', 'owner'])).toEqual(
      { ok: true, columns: ['closedDeals', 'openDeals', 'nextTaskDate', 'owner'] },
    )
  })

  it('по умолчанию — набор и порядок Pipedrive', () => {
    expect(DEFAULT_LIST_COLUMNS.contacts).toEqual([
      'name',
      'organization',
      'email',
      'phone',
      'closedDeals',
      'openDeals',
      'nextTaskDate',
      'owner',
    ])
  })

  it('«Власник» сортируется, числа сделок и дата задачи — нет', () => {
    expect(parseSort('contacts', 'owner:asc')).toEqual({ column: 'owner', direction: 'asc' })
    expect(parseSort('contacts', 'openDeals:desc')).toBeNull()
    expect(parseSort('contacts', 'nextTaskDate:asc')).toBeNull()
  })
})
