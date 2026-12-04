import type { FilterCondition, FilterEntity, FilterGroup } from '@alpi/shared'
import type { FilterSelection } from '../../../components/filter-menu/selection.ts'
import type { ListScope } from './lists-api.ts'

// Выбор списка (тикет crm-filters/08; .scratch/crm-filters/spec.md, «Меню «Фільтр»»): пункт меню
// «Фільтр» (все, сохранённый фильтр, владелец или команда), быстрые условия «Додати умову»,
// условия, применённые из редактора без сохранения («Застосувати»; это фильтр адреса тикета
// crm-filters/12), и воронка списка сделок. Здесь же — перевод выбора в параметры адреса и
// обратно, в параметры выдачи (`filter_id` и `filter=`) и в одно дерево условий для массовых
// операций «все по фильтру».

/** Всё, что выбрано над списком. */
export interface ListMenuState {
  /** Пункт меню «Фільтр». */
  selection: FilterSelection
  /** Быстрые условия строки «Додати умову» — только заполненные. */
  quick: readonly FilterCondition[]
  /** Условия, применённые из редактора без сохранения; пустая группа — их нет. */
  tree: FilterGroup
  /** Воронка списка сделок; null — «Усі воронки» (у контактов и организаций всегда null). */
  pipeline: string | null
}

export const EMPTY_MENU_STATE: ListMenuState = {
  selection: { kind: 'all' },
  quick: [],
  tree: { and: [] },
  pipeline: null,
}

/**
 * Параметры адреса списка (spec.md, «Выбор сохраняется»): `filter_id` — сохранённый фильтр,
 * `owner` — владелец («me» или id), `team` — команда, `pipeline` — воронка, `q` — JSON быстрых
 * условий, `filter` — JSON условий из редактора (тикет crm-filters/12).
 */
export interface ListMenuSearch {
  filter_id?: string
  owner?: string
  team?: string
  pipeline?: string
  q?: string
  filter?: string
}

/** Параметры адреса канбана: выбор меню и ещё сортировка и «закрытые» (их читает тикет 19). */
export interface KanbanMenuSearch extends ListMenuSearch {
  sort?: string
  closed?: '1'
}

/** Есть ли в адресе хоть один параметр выбора (иначе экран берёт выбор из памяти браузера). */
export function hasMenuSearch(_search: ListMenuSearch & { stage?: string }): boolean {
  throw new Error('not implemented')
}

/**
 * Выбор из параметров адреса (или из памяти браузера — та же форма). Негодное значение (старая
 * закладка, чужая форма) молча отбрасывается. `stage` — этап из ссылки колонки канбана: он
 * становится условием `tree`.
 */
export function menuStateFromSearch(
  _entity: FilterEntity,
  _search: ListMenuSearch & { stage?: string },
): ListMenuState {
  throw new Error('not implemented')
}

/** Выбор → параметры адреса; пустые части не пишутся. */
export function menuSearchOf(_state: ListMenuState): ListMenuSearch {
  throw new Error('not implemented')
}

/**
 * Параметры выдачи списка, счётчика, итога и выгрузки: `filterId` выбранного фильтра и одно
 * дерево — воронка, условия редактора, владелец или команда и быстрые условия через «І».
 */
export function listScope(_state: ListMenuState, _ownerField = 'owner'): ListScope {
  throw new Error('not implemented')
}

/**
 * Весь выбор одним деревом для массовой операции «все по фильтру» (API массовых операций
 * принимает только `ids` или `filter`): условия сохранённого фильтра из `filters`, воронка,
 * условия редактора, владелец или команда и быстрые условия. null — выбранного фильтра нет
 * среди `filters` (удалён или стал невидим): операцию запускать не по чему.
 */
export function bulkFilter(
  _state: ListMenuState,
  _filters: readonly { id: string; conditions: FilterGroup }[],
  _ownerField = 'owner',
): FilterGroup | null {
  throw new Error('not implemented')
}
