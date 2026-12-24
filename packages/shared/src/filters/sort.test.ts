import { describe, expect, it } from 'vitest'
import {
  DEAL_REGISTRATION_COLUMNS,
  DEAL_RELATED_COLUMNS,
  DEFAULT_KANBAN_SORT,
  DEFAULT_LIST_COLUMNS,
  KANBAN_SORT_COLUMNS,
  LIST_COLUMNS,
  parseColumns,
  parseKanbanSort,
  parseSort,
  SORTABLE_COLUMNS,
} from './index.ts'

// Поля сортировки сделок (тикет crm-filters/24): любая колонка списка, поля «Сортувати за»
// канбана и сохранённый выбор канбана. SQL порядка — apps/api/src/deals/sort.test.ts.

describe('сортировка сделок', () => {
  it('каждая колонка списка сделок, кроме «Мітки», товаров и полей контакта, организации и заявки, сортируется, в обе стороны', () => {
    // Поля контакта и организации (тикет crm-pipedrive-look/16) — без сортировки:
    // deal-related-columns.test.ts; товары и последняя заявка — deal-list-columns.test.ts.
    const unsorted: readonly string[] = [
      'labels',
      'products',
      ...DEAL_RELATED_COLUMNS,
      ...DEAL_REGISTRATION_COLUMNS,
    ]
    for (const column of LIST_COLUMNS.deals) {
      if (unsorted.includes(column)) continue
      expect(parseSort('deals', `${column}:asc`), column).toEqual({ column, direction: 'asc' })
      expect(parseSort('deals', `${column}:desc`), column).toEqual({ column, direction: 'desc' })
    }
  })

  it('«Мітки» — колонка списка сделок без сортировки и не по умолчанию (тикет crm-pipedrive-look/27)', () => {
    expect(LIST_COLUMNS.deals).toContain('labels')
    expect(DEFAULT_LIST_COLUMNS.deals).not.toContain('labels')
    expect(SORTABLE_COLUMNS.deals).not.toContain('labels')
    expect(parseSort('deals', 'labels:asc')).toBeNull()
    expect(parseColumns('deals', ['title', 'labels'])).toEqual({
      ok: true,
      columns: ['title', 'labels'],
    })
  })

  it('поля канбана — среди полей сортировки сделок; у контактов и организаций их нет', () => {
    for (const column of KANBAN_SORT_COLUMNS) {
      expect(SORTABLE_COLUMNS.deals, column).toContain(column)
      expect(parseSort('deals', `${column}:asc`), column).not.toBeNull()
    }
    expect(parseSort('contacts', 'doneTaskCount:asc')).toBeNull()
    expect(parseSort('organizations', 'productCount:desc')).toBeNull()
  })

  it('неизвестная колонка и неверное направление — null', () => {
    expect(parseSort('deals', 'id:asc')).toBeNull()
    expect(parseSort('deals', 'wonAt:up')).toBeNull()
    expect(parseSort('deals', 'wonAt')).toBeNull()
    expect(parseSort('deals', 'wonAt:asc:x')).toBeNull()
  })

  it('варианты «Сортувати за» канбана — в порядке нашего Pipedrive', () => {
    expect(KANBAN_SORT_COLUMNS).toEqual([
      'nextTask',
      'title',
      'amount',
      'contact',
      'organization',
      'expectedCloseDate',
      'createdAt',
      'updatedAt',
      'doneTaskCount',
      'openTaskCount',
      'productCount',
      'owner',
    ])
  })

  it('сортировка канбана по умолчанию — «Створено», новые сверху', () => {
    expect(DEFAULT_KANBAN_SORT).toEqual({ column: 'createdAt', direction: 'desc' })
  })

  it('parseKanbanSort принимает только поле канбана и направление', () => {
    expect(parseKanbanSort({ column: 'amount', direction: 'asc' })).toEqual({
      column: 'amount',
      direction: 'asc',
    })
    expect(parseKanbanSort({ column: 'owner', direction: 'desc' })).toEqual({
      column: 'owner',
      direction: 'desc',
    })
    const bad: unknown[] = [
      null,
      'amount:asc',
      [],
      { column: 'amount' },
      { column: 'amount', direction: 'up' },
      // Колонка списка, но не вариант канбана.
      { column: 'wonAt', direction: 'asc' },
      { column: 'custom.score', direction: 'asc' },
      { column: 'toString', direction: 'asc' },
      { column: 1, direction: 'asc' },
    ]
    for (const raw of bad) expect(parseKanbanSort(raw), JSON.stringify(raw)).toBeNull()
  })
})
