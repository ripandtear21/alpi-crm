import {
  type FilterCondition,
  type FilterGroup,
  fullPermissions,
  parseFilter,
  ROLE_TEMPLATES,
  type RolePermissions,
} from '@alpi/shared'
import { describe, expect, it } from 'vitest'
import { allowedVisibilities, selectionQuery, selectionTree } from './selection.ts'

// Выбор меню «Фільтр» → параметры запроса и одно дерево (тикет crm-filters/07, пункт 2).

const FILTER_ID = '00000000-0000-4000-9700-000000000001'
const TEAM_ID = '00000000-0000-4000-9700-0000000000b1'
const QUICK: FilterCondition = { field: 'amount', op: 'gt', value: 500 }
const FILTERS: { id: string; conditions: FilterGroup }[] = [
  { id: FILTER_ID, conditions: { or: [{ field: 'status', op: 'eq', value: 'lost' }] } },
]

function permissions(standalone: boolean, dealsRead: 'own' | 'team' | 'all'): RolePermissions {
  const full = fullPermissions()
  return {
    ...full,
    standalone: standalone
      ? full.standalone
      : full.standalone.filter((p) => p !== 'shared_filters'),
    scopes: { ...full.scopes, deals: { read: dealsRead, write: dealsRead } },
  }
}

describe('выбор меню → запрос', () => {
  it('«Усі» без быстрых условий — ни filter_id, ни дерева', () => {
    expect(selectionQuery({ selection: { kind: 'all' }, quick: [] })).toEqual({
      filterId: null,
      filter: null,
    })
  })

  it('сохранённый фильтр уходит filter_id, быстрое условие — деревом рядом (через «І» на сервере)', () => {
    expect(
      selectionQuery({ selection: { kind: 'filter', id: FILTER_ID }, quick: [QUICK] }),
    ).toEqual({ filterId: FILTER_ID, filter: { and: [QUICK] } })
  })

  it('владелец — условие owner eq, «я» — значение me', () => {
    expect(selectionQuery({ selection: { kind: 'owner', userId: 'me' }, quick: [] })).toEqual({
      filterId: null,
      filter: { and: [{ field: 'owner', op: 'eq', value: 'me' }] },
    })
  })

  it('команда — условие owner in_team, быстрые условия следом через «І»', () => {
    const query = selectionQuery({ selection: { kind: 'team', teamId: TEAM_ID }, quick: [QUICK] })
    expect(query).toEqual({
      filterId: null,
      filter: { and: [{ field: 'owner', op: 'in_team', value: TEAM_ID }, QUICK] },
    })
    expect(query.filter && parseFilter('deals', query.filter).ok).toBe(true)
  })

  it('поле ответственного задаётся: у задач — своё', () => {
    expect(
      selectionQuery({ selection: { kind: 'owner', userId: 'user-2' }, quick: [] }, 'assignee'),
    ).toEqual({
      filterId: null,
      filter: { and: [{ field: 'assignee', op: 'eq', value: 'user-2' }] },
    })
  })
})

describe('выбор меню → одно дерево', () => {
  it('фильтр предельной вложенности с быстрым условием — не глубже предела: корень «І» раскрыт', () => {
    const deep: FilterGroup = {
      and: [{ or: [{ and: [{ field: 'status', op: 'eq', value: 'open' }] }, QUICK] }],
    }
    expect(parseFilter('deals', deep).ok).toBe(true)
    const tree = selectionTree({ selection: { kind: 'filter', id: FILTER_ID }, quick: [QUICK] }, [
      { id: FILTER_ID, conditions: deep },
    ])
    expect(tree).toEqual({ and: [...deep.and, QUICK] })
    expect(tree && parseFilter('deals', tree).ok).toBe(true)
  })

  it('условия сохранённого фильтра и быстрое условие — через «І», дерево принимает parseFilter', () => {
    const tree = selectionTree(
      { selection: { kind: 'filter', id: FILTER_ID }, quick: [QUICK] },
      FILTERS,
    )
    expect(tree).toEqual({ and: [{ or: [{ field: 'status', op: 'eq', value: 'lost' }] }, QUICK] })
    expect(tree && parseFilter('deals', tree).ok).toBe(true)
  })

  it('выбранного фильтра нет среди видимых — null', () => {
    expect(
      selectionTree({ selection: { kind: 'filter', id: TEAM_ID }, quick: [] }, FILTERS),
    ).toBeNull()
  })

  it('«Усі» без условий — пустая группа', () => {
    expect(selectionTree({ selection: { kind: 'all' }, quick: [] }, FILTERS)).toEqual({ and: [] })
  })
})

describe('видимости при сохранении', () => {
  const ownTeams = (id: string | null) => (id === null ? [] : [{ id, name: 'Франч' }])
  /** Видимости не администратора проекта (`isAdmin: false`) с этими правами и командой. */
  const ofMember = (permissions: RolePermissions, teamId: string | null) =>
    allowedVisibilities({ permissions, teams: ownTeams(teamId), isAdmin: false })
  const ofAdmin = (permissions: RolePermissions, teamId: string | null) =>
    allowedVisibilities({ permissions, teams: ownTeams(teamId), isAdmin: true })

  it('без права «общие фильтры» — только «Тільки я», даже в команде', () => {
    expect(ofMember(permissions(false, 'all'), TEAM_ID)).toEqual(['personal'])
    expect(ofMember(permissions(false, 'team'), TEAM_ID)).toEqual(['personal'])
  })

  it('тимлид: право и своя команда, охват сделок «команда» — «Моя команда», без «Увесь проєкт» (crm-filters/31)', () => {
    expect(ofMember(permissions(true, 'team'), TEAM_ID)).toEqual(['personal', 'team'])
  })

  it('с правом без своей команды — без «Моя команда»', () => {
    expect(ofMember(permissions(true, 'team'), null)).toEqual(['personal'])
  })

  it('руководитель: право и охват сделок «все», но не администратор — без «Увесь проєкт» (crm-filters/41)', () => {
    const head = ROLE_TEMPLATES.find((t) => t.key === 'head')?.permissions as RolePermissions
    expect(head.scopes.deals.read).toBe('all')
    expect(ofMember(head, null)).toEqual(['personal'])
    expect(ofMember(head, TEAM_ID)).toEqual(['personal', 'team'])
    // Почти все права, но без одного отдельного — тоже не администратор.
    const almost: RolePermissions = {
      ...fullPermissions(),
      standalone: ['export', 'shared_filters'],
    }
    expect(ofMember(almost, null)).toEqual(['personal'])
  })

  it('роль со всеми правами, но не администратор — без «Увесь проєкт» (crm-filters/42)', () => {
    expect(ofMember(fullPermissions(), null)).toEqual(['personal'])
    expect(ofMember(fullPermissions(), TEAM_ID)).toEqual(['personal', 'team'])
  })

  it('администратор (все права) — «Увесь проєкт», с командой — и «Моя команда»', () => {
    expect(ofAdmin(fullPermissions(), null)).toEqual(['personal', 'project'])
    expect(ofAdmin(fullPermissions(), TEAM_ID)).toEqual(['personal', 'team', 'project'])
  })
})
