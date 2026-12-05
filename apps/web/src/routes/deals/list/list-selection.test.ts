import type { FilterCondition, FilterGroup } from '@alpi/shared'
import { describe, expect, it } from 'vitest'
import {
  bulkFilter,
  EMPTY_MENU_STATE,
  hasMenuSearch,
  type ListMenuState,
  listScope,
  menuSearchOf,
  menuStateFromSearch,
  pipelineConditions,
  previewTree,
} from './list-selection.ts'

// Выбор над списком (тикет crm-filters/08): адрес ↔ выбор, параметры выдачи и одно дерево для
// «все по фильтру».

const PIPELINE = '00000000-0000-4000-9400-000000000001'
const STAGE = '00000000-0000-4000-9400-000000000011'
const FILTER = '00000000-0000-4000-9700-000000000101'
const TEAM = '00000000-0000-4000-9700-0000000000b1'
const LOST: FilterCondition = { field: 'status', op: 'eq', value: 'lost' }
const BIG: FilterCondition = { field: 'amount', op: 'gt', value: 500 }
const WON: FilterGroup = { and: [{ field: 'status', op: 'eq', value: 'won' }] }

const state = (patch: Partial<ListMenuState>): ListMenuState => ({ ...EMPTY_MENU_STATE, ...patch })

describe('выбор в адресе', () => {
  it('сохранённый фильтр, воронка и быстрые условия — туда и обратно', () => {
    const chosen = state({
      selection: { kind: 'filter', id: FILTER },
      quick: [BIG],
      pipeline: PIPELINE,
    })
    const search = menuSearchOf(chosen)
    expect(search).toEqual({ filter_id: FILTER, pipeline: PIPELINE, q: JSON.stringify([BIG]) })
    expect(menuStateFromSearch('deals', search)).toEqual(chosen)
  })

  it('незбережений фильтр (условия редактора) — `filter`, в меню при нём «Усі»; туда и обратно', () => {
    const chosen = state({ quick: [BIG], tree: WON, pipeline: PIPELINE })
    const search = menuSearchOf(chosen)
    expect(search).toEqual({
      pipeline: PIPELINE,
      q: JSON.stringify([BIG]),
      filter: JSON.stringify(WON),
    })
    expect(menuStateFromSearch('deals', search)).toEqual(chosen)
  })

  it('команда — `team`, владелец — `owner`; «Усі» без условий — пустой адрес', () => {
    expect(menuSearchOf(state({ selection: { kind: 'team', teamId: TEAM } }))).toEqual({
      team: TEAM,
    })
    expect(menuSearchOf(state({ selection: { kind: 'owner', userId: 'me' } }))).toEqual({
      owner: 'me',
    })
    expect(menuSearchOf(EMPTY_MENU_STATE)).toEqual({})
    expect(menuStateFromSearch('deals', { team: TEAM }).selection).toEqual({
      kind: 'team',
      teamId: TEAM,
    })
    expect(menuStateFromSearch('deals', { owner: 'me' }).selection).toEqual({
      kind: 'owner',
      userId: 'me',
    })
  })

  it('этап из ссылки колонки канбана — быстрое условие', () => {
    expect(menuStateFromSearch('deals', { pipeline: PIPELINE, stage: STAGE })).toEqual(
      state({ pipeline: PIPELINE, quick: [{ field: 'stage', op: 'eq', value: STAGE }] }),
    )
  })

  it('негодные значения (старая закладка) молча отбрасываются', () => {
    expect(
      menuStateFromSearch('deals', {
        filter_id: 'nope',
        team: '<script>',
        pipeline: 'x',
        q: '{broken',
        filter: '{"and":[{"field":"secret","op":"eq","value":1}]}',
      }),
    ).toEqual(EMPTY_MENU_STATE)
    expect(
      menuStateFromSearch('deals', { q: JSON.stringify([BIG, { field: 'x' }]) }).quick,
    ).toEqual([BIG])
  })

  it('фильтр и команда вместе в адресе: в меню фильтр, команда — быстрым условием, не пропадает', () => {
    const opened = menuStateFromSearch('deals', {
      filter_id: FILTER,
      team: TEAM,
      q: JSON.stringify([BIG]),
    })
    expect(opened).toEqual(
      state({
        selection: { kind: 'filter', id: FILTER },
        quick: [{ field: 'owner', op: 'in_team', value: TEAM }, BIG],
      }),
    )
    expect(menuSearchOf(opened)).toEqual({
      filter_id: FILTER,
      q: JSON.stringify([{ field: 'owner', op: 'in_team', value: TEAM }, BIG]),
    })
  })

  it('незбережений фильтр и владелец (ссылка канбана до тикета 19): в меню «Усі», владелец — быстрым условием', () => {
    expect(menuStateFromSearch('deals', { owner: 'me', filter: JSON.stringify(WON) })).toEqual(
      state({ tree: WON, quick: [{ field: 'owner', op: 'eq', value: 'me' }] }),
    )
    expect(menuStateFromSearch('deals', { owner: 'none' })).toEqual(
      state({ quick: [{ field: 'owner', op: 'empty' }] }),
    )
  })

  it('сохранённый фильтр и незбережений вместе не бывают: побеждает сохранённый', () => {
    expect(
      menuStateFromSearch('deals', { filter_id: FILTER, filter: JSON.stringify(WON) }),
    ).toEqual(state({ selection: { kind: 'filter', id: FILTER } }))
  })

  it('у контактов воронки нет', () => {
    expect(menuStateFromSearch('contacts', { pipeline: PIPELINE }).pipeline).toBeNull()
  })

  it('hasMenuSearch: любой параметр выбора, но не сортировка', () => {
    expect(hasMenuSearch({})).toBe(false)
    expect(hasMenuSearch({ q: '[]' })).toBe(true)
    expect(hasMenuSearch({ stage: STAGE })).toBe(true)
    expect(hasMenuSearch({ filter_id: FILTER })).toBe(true)
  })
})

describe('параметры выдачи', () => {
  it('«Усі» без условий — пустое дерево, без filter_id', () => {
    expect(listScope(EMPTY_MENU_STATE)).toEqual({ filter: { and: [] } })
  })

  it('фильтр — filterId; воронка и быстрые — одно дерево через «І»', () => {
    expect(
      listScope(
        state({ selection: { kind: 'filter', id: FILTER }, quick: [BIG], pipeline: PIPELINE }),
      ),
    ).toEqual({
      filterId: FILTER,
      filter: { and: [{ field: 'pipeline', op: 'eq', value: PIPELINE }, BIG] },
    })
    expect(listScope(state({ quick: [BIG], tree: WON, pipeline: PIPELINE }))).toEqual({
      filter: { and: [{ field: 'pipeline', op: 'eq', value: PIPELINE }, ...WON.and, BIG] },
    })
    expect(listScope(state({ selection: { kind: 'team', teamId: TEAM } }))).toEqual({
      filter: { and: [{ field: 'owner', op: 'in_team', value: TEAM }] },
    })
  })

  it('незбережений фильтр при выбранном пункте меню не действует: ни в адресе, ни в выдаче', () => {
    // Такого состояния экран не собирает (выбор пункта снимает дерево) — но если собрал бы,
    // дерево не ушло бы в адрес и в выдачу рядом с выбранным пунктом.
    const chosen = state({ selection: { kind: 'filter', id: FILTER }, tree: WON })
    expect(menuSearchOf(chosen)).toEqual({ filter_id: FILTER })
    expect(listScope(chosen)).toEqual({ filterId: FILTER, filter: { and: [] } })
    const team = state({ selection: { kind: 'team', teamId: TEAM }, tree: WON })
    expect(menuSearchOf(team)).toEqual({ team: TEAM })
    expect(listScope(team)).toEqual({
      filter: { and: [{ field: 'owner', op: 'in_team', value: TEAM }] },
    })
  })

  it('условия редактора с корнем «АБО» — одной группой', () => {
    const either: FilterGroup = { or: [LOST, BIG] }
    expect(listScope(state({ tree: either, quick: [WON.and[0] as FilterCondition] }))).toEqual({
      filter: { and: [either, WON.and[0]] },
    })
  })
})

describe('воронка выбора и «Попередній перегляд» (тикет crm-filters/36)', () => {
  it('pipelineConditions: пусто при «Усі воронки», одно `pipeline eq` с выбранной', () => {
    expect(pipelineConditions(EMPTY_MENU_STATE)).toEqual([])
    expect(pipelineConditions(state({ pipeline: PIPELINE }))).toEqual([
      { field: 'pipeline', op: 'eq', value: PIPELINE },
    ])
  })

  it('выдача списка берёт воронку тем же помощником', () => {
    const chosen = state({ pipeline: PIPELINE })
    expect(listScope(chosen).filter).toEqual({ and: pipelineConditions(chosen) })
  })

  it('previewTree: без воронки и быстрых условий — условия редактора как есть', () => {
    const either: FilterGroup = { or: [LOST, BIG] }
    expect(previewTree(EMPTY_MENU_STATE, WON)).toBe(WON)
    expect(previewTree(EMPTY_MENU_STATE, either)).toBe(either)
  })

  it('previewTree: с воронкой — она и условия редактора через «І», «АБО» — одной группой', () => {
    const chosen = state({ pipeline: PIPELINE })
    const pipeline = { field: 'pipeline', op: 'eq', value: PIPELINE }
    expect(previewTree(chosen, WON)).toEqual({ and: [pipeline, ...WON.and] })
    expect(previewTree(chosen, { and: [] })).toEqual({ and: [pipeline] })
    const either: FilterGroup = { or: [LOST, BIG] }
    expect(previewTree(chosen, either)).toEqual({ and: [pipeline, either] })
  })

  it('previewTree: быстрые условия меню — после условий редактора, и без воронки', () => {
    expect(previewTree(state({ quick: [BIG] }), WON)).toEqual({ and: [...WON.and, BIG] })
    const either: FilterGroup = { or: [LOST, BIG] }
    expect(previewTree(state({ quick: [BIG] }), either)).toEqual({ and: [either, BIG] })
  })

  it('previewTree совпадает с выдачей после «Зберегти»: воронка и быстрые остаются, команды нет', () => {
    const menu = state({
      selection: { kind: 'team', teamId: TEAM },
      quick: [BIG],
      pipeline: PIPELINE,
    })
    const tree = previewTree(menu, WON)
    expect(tree).toEqual({
      and: [{ field: 'pipeline', op: 'eq', value: PIPELINE }, ...WON.and, BIG],
    })
    // Состояние, которое даёт saveFilter (list-view.tsx): фильтр — пункт меню вместо команды,
    // быстрые условия и воронка — прежние, незбережений фильтр снят.
    const saved: ListMenuState = {
      ...menu,
      selection: { kind: 'filter', id: FILTER },
      tree: { and: [] },
    }
    expect(bulkFilter(saved, [{ id: FILTER, conditions: WON }])).toEqual(tree)
  })
})

describe('«все по фильтру»', () => {
  const saved = [{ id: FILTER, conditions: { and: [LOST] } satisfies FilterGroup }]

  it('сохранённый фильтр, воронка, команда (быстрым условием) — одно дерево без filter_id', () => {
    const team: FilterCondition = { field: 'owner', op: 'in_team', value: TEAM }
    expect(
      bulkFilter(
        state({ selection: { kind: 'filter', id: FILTER }, quick: [team], pipeline: PIPELINE }),
        saved,
      ),
    ).toEqual({ and: [{ field: 'pipeline', op: 'eq', value: PIPELINE }, LOST, team] })
  })

  it('команда меню; незбережений фильтр и быстрые; пустых групп нет', () => {
    expect(
      bulkFilter(state({ selection: { kind: 'team', teamId: TEAM }, quick: [] }), saved),
    ).toEqual({ and: [{ field: 'owner', op: 'in_team', value: TEAM }] })
    expect(bulkFilter(state({ tree: WON }), saved)).toEqual(WON)
    expect(bulkFilter(state({ tree: WON, quick: [BIG] }), saved)).toEqual({
      and: [...WON.and, BIG],
    })
  })

  it('выбранного фильтра нет среди видимых — null', () => {
    expect(bulkFilter(state({ selection: { kind: 'filter', id: TEAM } }), saved)).toBeNull()
  })
})
