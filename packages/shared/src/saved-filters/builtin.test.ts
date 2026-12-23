import { describe, expect, it } from 'vitest'
import { mentionsField, parseFilter } from '../filters/index.ts'
import { BUILTIN_FILTER_KEYS, BUILTIN_FILTERS } from './index.ts'

// Константы стартовых фильтров (тикеты crm-filters/06, 29): по одному на каждый ключ, условия проходят
// проверку языка фильтров без изменений, по владельцу не фильтруют.

describe('стартовые фильтры', () => {
  it('по одному на каждый ключ BUILTIN_FILTER_KEYS, в том же порядке, все — сделок', () => {
    expect(BUILTIN_FILTERS.map((f) => f.key)).toEqual([...BUILTIN_FILTER_KEYS])
    for (const filter of BUILTIN_FILTERS) expect(filter.type).toBe('deals')
  })

  it('условия проходят parseFilter без изменений и не содержат условия по владельцу', () => {
    for (const filter of BUILTIN_FILTERS) {
      const parsed = parseFilter('deals', filter.conditions)
      expect(parsed, filter.key).toEqual({ ok: true, filter: filter.conditions })
      expect(mentionsField(filter.conditions, 'owner'), filter.key).toBe(false)
      // Статус задан явно: умолчание «только открытые» списков фильтр снимает (тикет 05).
      expect(mentionsField(filter.conditions, 'status'), filter.key).toBe(true)
    }
  })

  it('условия — по таблице spec.md «Встроенные фильтры»', () => {
    const byKey = Object.fromEntries(BUILTIN_FILTERS.map((f) => [f.key, f.conditions]))
    const open = { field: 'status', op: 'eq', value: 'open' }
    expect(byKey).toEqual({
      open_without_tasks: { and: [open, { field: 'nextTask', op: 'eq', value: 'none' }] },
      lost: { and: [{ field: 'status', op: 'eq', value: 'lost' }] },
      stale: { and: [open, { field: 'updatedAt', op: 'lt', value: { relative: 'rotting' } }] },
      older_than_3_months: {
        and: [open, { field: 'createdAt', op: 'lt', value: { relative: 'months_ago', n: 3 } }],
      },
    })
  })

  it('название одно — украинское, без перевода (тикет 29)', () => {
    expect(BUILTIN_FILTERS.map((f) => f.name)).toEqual([
      'Усі відкриті без задач',
      'Усі програні',
      'Застояні',
      'Старші трьох місяців',
    ])
  })
})
