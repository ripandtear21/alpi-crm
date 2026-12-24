import { describe, expect, it } from 'vitest'
import {
  FILTER_FIELDS,
  type FilterOperator,
  LIST_COLUMNS,
  operatorsOf,
  parseColumns,
  parseFilter,
  parseSort,
} from './index.ts'

// Поле «день» — день рождения контакта (тикет crm-deals/23): значение — ГГГГ-ММ-ДД без времени и
// пояса, те же формы, что у пользовательского поля «дата». Должность и место — обычный текст.

const parse = (op: FilterOperator, value?: unknown, field = 'birthday', entity = 'contacts') =>
  parseFilter(entity as 'contacts', {
    and: [{ field, op, ...(value === undefined ? {} : { value }) }],
  })

describe('фильтр по дню рождения', () => {
  it('операторы — как у своего поля «дата»', () => {
    expect(operatorsOf(FILTER_FIELDS.contacts.birthday)).toEqual([
      'eq',
      'neq',
      'lt',
      'lte',
      'gt',
      'gte',
      'between',
      'empty',
      'not_empty',
    ])
  })

  it('принимает день, пару «між» и относительную дату и возвращает их без изменений', () => {
    for (const [op, value] of [
      ['eq', '1990-03-25'],
      ['between', ['1990-03-01', '1990-03-31']],
      ['lt', { relative: 'today' }],
      ['gte', { relative: 'days_ago', n: 30 }],
    ] as const) {
      expect(parse(op, value)).toEqual({
        ok: true,
        filter: { and: [{ field: 'birthday', op, value }] },
      })
    }
    expect(parse('empty').ok).toBe(true)
  })

  it('отказывает моменту с поясом, несуществующему дню, году вне границ, «час неактивності», паре наоборот', () => {
    for (const [op, value] of [
      ['eq', '1990-03-25T00:00:00Z'],
      ['eq', '1990-02-30'],
      ['eq', '0026-03-25'],
      ['eq', undefined],
      ['eq', ['1990-03-25']],
      ['between', '1990-03-25'],
      ['between', ['1990-03-31', '1990-03-01']],
      ['between', { relative: 'today' }],
      ['lt', { relative: 'rotting' }],
      ['eq', { relative: 'now' }],
      ['contains', '1990'],
    ] as const) {
      expect(parse(op, value).ok, `${op} ${JSON.stringify(value)}`).toBe(false)
    }
    // И у сделок: срок этапа ко дню рождения контакта не относится.
    expect(parse('lt', { relative: 'rotting' }, 'contact.birthday', 'deals').ok).toBe(false)
  })

  it('поля контакта есть у сделок, организаций и задач; место — только у самой задачи', () => {
    for (const entity of ['deals', 'organizations', 'tasks']) {
      expect(parse('eq', '1990-03-25', 'contact.birthday', entity).ok, entity).toBe(true)
      expect(parse('contains', 'директор', 'contact.jobTitle', entity).ok, entity).toBe(true)
    }
    expect(parse('contains', 'офіс', 'location', 'tasks').ok).toBe(true)
    // Место чужой задачи через фильтр сделок не перебрать.
    expect(parse('contains', 'офіс', 'task.location', 'deals').ok).toBe(false)
    expect(parse('contains', 'офіс', 'task.location', 'contacts').ok).toBe(false)
  })

  it('колонки списка контактов есть, сортировки по ним нет — как у телефона и языка', () => {
    expect(LIST_COLUMNS.contacts).toEqual(expect.arrayContaining(['jobTitle', 'birthday']))
    expect(parseColumns('contacts', ['jobTitle', 'birthday'])).toEqual({
      ok: true,
      columns: ['jobTitle', 'birthday'],
    })
    expect(parseSort('contacts', 'birthday:asc')).toBeNull()
  })
})
