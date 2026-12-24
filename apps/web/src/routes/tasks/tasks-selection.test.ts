import { describe, expect, it } from 'vitest'
import {
  DEFAULT_TASKS_MENU,
  hasTasksSearch,
  tasksMenuFromSearch,
  tasksSearchDay,
  tasksSearchOf,
} from './tasks-selection.ts'

// Адрес выбора меню «Фільтр» экрана «Задачі» (тикет crm-filters/18): умолчание «Я», «Усі» —
// `owner=all`, один пункт меню, уступившие команда и владелец — быстрыми условиями.

const FILTER = '00000000-0000-4000-9700-000000000001'
const TEAM = '00000000-0000-4000-9700-0000000000c1'
const TYPE = '00000000-0000-4000-9400-000000000004'

describe('выбор экрана «Задачі» ↔ адрес', () => {
  it('без параметров — «Я»; «Усі» пишется явно и читается обратно', () => {
    expect(hasTasksSearch({})).toBe(false)
    expect(tasksMenuFromSearch({})).toEqual(DEFAULT_TASKS_MENU)
    expect(tasksSearchOf(DEFAULT_TASKS_MENU)).toEqual({ owner: 'me' })
    const all = tasksMenuFromSearch({ owner: 'all' })
    expect(all.selection).toEqual({ kind: 'all' })
    expect(tasksSearchOf(all)).toEqual({ owner: 'all' })
  })

  it('день из ссылки — только настоящий день календаря', () => {
    expect(tasksSearchDay({ day: '2028-02-29' })).toBe('2028-02-29')
    for (const day of ['2026-02-30', '2026-13-01', '2026-2-3', 'tomorrow', '']) {
      expect(tasksSearchDay({ day }), day).toBeNull()
    }
    expect(tasksSearchDay({})).toBeNull()
  })

  it('фильтр, команда и быстрые условия — туда и обратно', () => {
    const q = JSON.stringify([{ field: 'type', op: 'eq', value: TYPE }])
    const filter = tasksMenuFromSearch({ filter_id: FILTER, q })
    expect(filter.selection).toEqual({ kind: 'filter', id: FILTER })
    expect(tasksSearchOf(filter)).toEqual({ filter_id: FILTER, q })
    const team = tasksMenuFromSearch({ team: TEAM })
    expect(team.selection).toEqual({ kind: 'team', teamId: TEAM })
    expect(tasksSearchOf(team)).toEqual({ team: TEAM })
  })

  it('несколько пунктов в адресе — один выбран, команда и владелец уступают быстрыми условиями', () => {
    const menu = tasksMenuFromSearch({ filter_id: FILTER, team: TEAM, owner: 'me' })
    expect(menu.selection).toEqual({ kind: 'filter', id: FILTER })
    expect(menu.quick).toEqual([
      { field: 'owner', op: 'in_team', value: TEAM },
      { field: 'owner', op: 'eq', value: 'me' },
    ])
  })

  it('негодные значения отбрасываются: не UUID, поле не задачи, не JSON', () => {
    const menu = tasksMenuFromSearch({
      filter_id: 'не-id',
      team: '1',
      q: JSON.stringify([{ field: 'status', op: 'eq', value: 'open' }]),
      filter: '{',
    })
    expect(menu).toEqual(DEFAULT_TASKS_MENU)
  })

  it('незбережений фильтр из редактора — «Усі» с условиями', () => {
    const tree = { and: [{ field: 'deal.stage', op: 'eq', value: TYPE }] }
    const menu = tasksMenuFromSearch({ owner: 'all', filter: JSON.stringify(tree) })
    expect(menu.selection).toEqual({ kind: 'all' })
    expect(menu.tree).toEqual(tree)
  })
})
