import { describe, expect, it } from 'vitest'
import type { CustomFilterField } from '../filters/index.ts'
import {
  availableFilterColumns,
  filterColumnKeys,
  parseFilterColumns,
  SAVED_FILTER_COLUMNS_MAX,
  TASK_COLUMNS,
} from './index.ts'

// Столбцы, сохранённые с фильтром (тикет crm-filters/23): ключи сущности, порядок, пределы,
// пользовательские поля своей сущности.

const SCORE = '00000000-0000-4000-9600-000000000001'
const CITY = '00000000-0000-4000-9600-000000000002'
/** Каталог фильтра сделок: своё поле score и поле контакта city (`via`). */
const CATALOG: CustomFilterField[] = [
  { id: SCORE, code: 'score', type: 'number' },
  { id: CITY, code: 'city', type: 'text', via: 'contact' },
]

describe('parseFilterColumns', () => {
  it('null — без столбцов; набор — в том же порядке, код поля — как `custom.<id>`', () => {
    expect(parseFilterColumns('deals', null)).toEqual({ ok: true, columns: null })
    expect(parseFilterColumns('deals', ['amount', 'custom.score', 'title'], CATALOG)).toEqual({
      ok: true,
      columns: ['amount', `custom.${SCORE}`, 'title'],
    })
    expect(parseFilterColumns('contacts', ['email', 'name'])).toEqual({
      ok: true,
      columns: ['email', 'name'],
    })
    expect(parseFilterColumns('tasks', ['subject', 'done', 'owner'])).toEqual({
      ok: true,
      columns: ['subject', 'done', 'owner'],
    })
  })

  it('системные ключи — столбцы списка своей сущности; у задач — TASK_COLUMNS', () => {
    expect(filterColumnKeys('tasks')).toBe(TASK_COLUMNS)
    expect(filterColumnKeys('deals')).toContain('stage')
    expect(filterColumnKeys('organizations')).not.toContain('phone')
  })

  it('незнакомый ключ и столбец другой сущности — ошибка с путём к элементу', () => {
    expect(parseFilterColumns('deals', ['title', 'nope'])).toMatchObject({
      ok: false,
      path: 'columns.1',
    })
    // phone — столбец контактов, у сделок его нет.
    expect(parseFilterColumns('deals', ['title', 'phone'])).toMatchObject({
      ok: false,
      path: 'columns.1',
    })
    expect(parseFilterColumns('tasks', ['subject', 'title'])).toMatchObject({
      ok: false,
      path: 'columns.1',
    })
    // У задач пользовательских столбцов нет: ключ просто незнакомый (400, не 422).
    const task = parseFilterColumns('tasks', ['custom.score'], CATALOG)
    expect(task).toMatchObject({ ok: false, path: 'columns.0' })
    expect(task).not.toHaveProperty('unknownCustomField')
  })

  it('поле не из каталога, поле связанной записи и часть периода — unknownCustomField или ошибка', () => {
    expect(parseFilterColumns('deals', ['custom.gone'], CATALOG)).toMatchObject({
      ok: false,
      path: 'columns.0',
      unknownCustomField: 'custom.gone',
    })
    // city — поле контакта: у фильтра сделок своим столбцом оно не бывает.
    expect(parseFilterColumns('deals', ['title', `custom.${CITY}`], CATALOG)).toMatchObject({
      ok: false,
      path: 'columns.1',
      unknownCustomField: `custom.${CITY}`,
    })
    // Поле контакта своим столбцом у контактов не ищется: у фильтра контактов нет `via` contact.
    expect(parseFilterColumns('contacts', ['contact.custom.city'], CATALOG)).toMatchObject({
      ok: false,
      path: 'columns.0',
    })
  })

  it('у сделок — колонки полей основного контакта и организации (тикет crm-pipedrive-look/16)', () => {
    expect(
      parseFilterColumns(
        'deals',
        ['title', 'contact.phone', 'contact.custom.city', 'organization.website'],
        CATALOG,
      ),
    ).toEqual({
      ok: true,
      columns: ['title', 'contact.phone', `contact.custom.${CITY}`, 'organization.website'],
    })
    // Поле контакта не бывает полем организации; своё поле сделки — не `contact.custom.…`.
    expect(parseFilterColumns('deals', ['organization.custom.city'], CATALOG)).toMatchObject({
      ok: false,
      path: 'columns.0',
      unknownCustomField: 'organization.custom.city',
    })
    expect(parseFilterColumns('deals', ['title', 'contact.custom.score'], CATALOG)).toMatchObject({
      ok: false,
      path: 'columns.1',
      unknownCustomField: 'contact.custom.score',
    })
    // Поле, скрытое от роли, в каталог не попадает.
    expect(parseFilterColumns('deals', ['contact.custom.city'], [])).toMatchObject({
      ok: false,
      path: 'columns.0',
      unknownCustomField: 'contact.custom.city',
    })
    // Повтор по коду и id — ошибка повтора; `deal.custom.…` у сделок — незнакомый столбец.
    expect(
      parseFilterColumns('deals', ['contact.custom.city', `contact.custom.${CITY}`], CATALOG),
    ).toMatchObject({ ok: false, path: 'columns.1' })
    const own = parseFilterColumns('deals', ['deal.custom.score'], CATALOG)
    expect(own).toMatchObject({ ok: false, path: 'columns.0' })
    expect(own).not.toHaveProperty('unknownCustomField')
    // Колонки контакта сделки у контактов и организаций нет.
    expect(parseFilterColumns('contacts', ['contact.phone'])).toMatchObject({ ok: false })
  })

  it('не массив, пустой, больше 50, не строка, повтор — ошибка', () => {
    expect(SAVED_FILTER_COLUMNS_MAX).toBe(50)
    const many = Array.from({ length: 51 }, () => 'title')
    for (const [raw, path] of [
      ['title', 'columns'],
      [{ 0: 'title' }, 'columns'],
      [[], 'columns'],
      [many, 'columns'],
      [['title', 3], 'columns.1'],
      [['title', 'amount', 'title'], 'columns.2'],
      [['custom.score', `custom.${SCORE}`], 'columns.1'],
    ] as const) {
      expect(parseFilterColumns('deals', raw, CATALOG), JSON.stringify(raw)).toMatchObject({
        ok: false,
        path,
      })
    }
  })
})

describe('availableFilterColumns', () => {
  it('убирает столбцы полей не из каталога; ничего не осталось — null', () => {
    const gone = '00000000-0000-4000-9600-0000000000ff'
    expect(
      availableFilterColumns(['title', `custom.${gone}`, `custom.${SCORE}`, 'amount'], CATALOG),
    ).toEqual(['title', `custom.${SCORE}`, 'amount'])
    expect(availableFilterColumns([`custom.${gone}`], CATALOG)).toBeNull()
    // Поля контакта и организации сделки (тикет crm-pipedrive-look/16) — так же.
    expect(
      availableFilterColumns(
        ['contact.phone', `contact.custom.${CITY}`, `organization.custom.${CITY}`],
        CATALOG,
      ),
    ).toEqual(['contact.phone', `contact.custom.${CITY}`])
    expect(availableFilterColumns(null, CATALOG)).toBeNull()
  })
})
