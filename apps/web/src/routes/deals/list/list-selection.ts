import {
  EMPTY_FILTER,
  type FilterCondition,
  type FilterEntity,
  type FilterGroup,
  type FilterNode,
  groupParts,
  isFilterGroup,
  parseFilter,
} from '@alpi/shared'
import {
  type FilterSelection,
  selectionQuery,
  selectionTree,
} from '../../../components/filter-menu/selection.ts'
import type { ListScope } from './lists-api.ts'

// Выбор списка (тикет crm-filters/08; .scratch/crm-filters/spec.md, «Меню «Фільтр»»): пункт меню
// «Фільтр» (все, сохранённый фильтр, владелец или команда), быстрые условия «Додати умову»,
// незбережений фильтр — условия, применённые из редактора без сохранения («Застосувати»; это
// фильтр адреса тикета crm-filters/12), — и воронка списка сделок. Здесь же — перевод выбора в
// параметры адреса и обратно, в параметры выдачи (`filter_id` и `filter=`) и в одно дерево
// условий для массовых операций «все по фильтру».
//
// В меню выбран один пункт (решение владельца 2026-12-03): незбережений фильтр тоже им считается.
// Поэтому `tree` бывает только при `selection.kind === 'all'`: «Застосувати» переводит меню на
// «Усі», выбор пункта меню снимает `tree`. Адрес, где пунктов несколько (ссылка канбана до тикета
// 19, ручная правка), читается так: сохранённый фильтр, затем незбережений, затем команда, затем
// владелец; команда и владелец, уступившие место, становятся быстрыми условиями — не пропадают.

/** Всё, что выбрано над списком. */
export interface ListMenuState {
  /** Пункт меню «Фільтр». */
  selection: FilterSelection
  /** Быстрые условия строки «Додати умову» — только заполненные. */
  quick: readonly FilterCondition[]
  /**
   * Незбережений фильтр: условия, применённые из редактора без сохранения; пустая группа — его
   * нет. Не пустой — только при `selection.kind === 'all'`.
   */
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
  /** undefined — разбор адреса отбросил другое значение (router.tsx, тикет crm-pipedrive-look/48). */
  closed?: '1' | undefined
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/** «me», «none» или id пользователя (как у канбана, тикет crm-filters/12). */
const OWNER_PARAM = /^[\w-]{1,100}$/
const OWNER_FIELD = 'owner'

const isEmpty = (group: FilterGroup) => groupParts(group).items.length === 0

/** Есть ли в адресе хоть один параметр выбора (иначе экран берёт выбор из памяти браузера). */
export function hasMenuSearch(search: ListMenuSearch & { stage?: string }): boolean {
  const keys = ['filter_id', 'owner', 'team', 'pipeline', 'q', 'filter', 'stage'] as const
  return keys.some((key) => search[key] !== undefined)
}

/** JSON из адреса; не JSON — undefined. */
function parseJson(raw: string | undefined): unknown {
  if (raw === undefined) return undefined
  try {
    return JSON.parse(raw)
  } catch {
    return undefined
  }
}

/**
 * Узел, который проверил parseFilter. Условие по пользовательскому полю здесь проверить не по
 * чему (полей ещё нет) — оно остаётся как есть, его проверит сервер (как dealFilterFromSearch).
 */
function checked(entity: FilterEntity, group: unknown): FilterGroup | null {
  const parsed = parseFilter(entity, group)
  if (parsed.ok) return parsed.filter
  return parsed.error.unknownCustomField ? (group as FilterGroup) : null
}

/** Быстрые условия `q`: массив условий; негодные отбрасываются по одному. */
function quickFromParam(entity: FilterEntity, raw: string | undefined): FilterCondition[] {
  const value = parseJson(raw)
  if (!Array.isArray(value)) return []
  return value.flatMap((item) => {
    const group = checked(entity, { and: [item] })
    const [only] = group ? groupParts(group).items : []
    return only && !isFilterGroup(only) ? [only] : []
  })
}

/** Незбережений фильтр `filter`: группа условий; негодная — пустая. */
function treeFromParam(entity: FilterEntity, raw: string | undefined): FilterGroup {
  return checked(entity, parseJson(raw)) ?? EMPTY_FILTER
}

/** Условие владельца для быстрых условий: «none» — без ответственного. */
function ownerQuick(owner: string): FilterCondition {
  return owner === 'none'
    ? { field: OWNER_FIELD, op: 'empty' }
    : { field: OWNER_FIELD, op: 'eq', value: owner }
}

export function menuStateFromSearch(
  entity: FilterEntity,
  search: ListMenuSearch & { stage?: string },
): ListMenuState {
  const filterId =
    search.filter_id !== undefined && UUID.test(search.filter_id) ? search.filter_id : null
  const tree = filterId === null ? treeFromParam(entity, search.filter) : EMPTY_FILTER
  const team = search.team !== undefined && UUID.test(search.team) ? search.team : null
  const owner = search.owner !== undefined && OWNER_PARAM.test(search.owner) ? search.owner : null
  const quick = quickFromParam(entity, search.q)
  const stage =
    entity === 'deals' && search.stage !== undefined && UUID.test(search.stage)
      ? [{ field: 'stage', op: 'eq', value: search.stage.toLowerCase() } as FilterCondition]
      : []

  // Один пункт меню; уступившие команда и владелец — быстрыми условиями впереди остальных.
  let selection: FilterSelection = { kind: 'all' }
  const demoted: FilterCondition[] = []
  if (filterId !== null) selection = { kind: 'filter', id: filterId }
  const taken = filterId !== null || !isEmpty(tree)
  if (team !== null) {
    if (taken) demoted.push({ field: OWNER_FIELD, op: 'in_team', value: team })
    else selection = { kind: 'team', teamId: team }
  }
  if (owner !== null) {
    if (taken || team !== null || owner === 'none') demoted.push(ownerQuick(owner))
    else selection = { kind: 'owner', userId: owner }
  }
  const pipeline =
    entity === 'deals' && search.pipeline !== undefined && UUID.test(search.pipeline)
      ? search.pipeline
      : null
  return { selection, quick: [...demoted, ...quick, ...stage], tree, pipeline }
}

/** Выбор → параметры адреса; пустые части не пишутся. */
export function menuSearchOf(state: ListMenuState): ListMenuSearch {
  const { selection, quick, tree, pipeline } = state
  return {
    ...(selection.kind === 'filter' ? { filter_id: selection.id } : {}),
    ...(selection.kind === 'owner' ? { owner: selection.userId } : {}),
    ...(selection.kind === 'team' ? { team: selection.teamId } : {}),
    ...(pipeline !== null ? { pipeline } : {}),
    ...(quick.length > 0 ? { q: JSON.stringify(quick) } : {}),
    ...(selection.kind === 'all' && !isEmpty(tree) ? { filter: JSON.stringify(tree) } : {}),
  }
}

/**
 * Условие воронки выбора: пусто при «Усі воронки», одно `pipeline eq <id>` с выбранной. Одно на
 * выдачу списка и «Попередній перегляд» редактора (тикет crm-filters/36), чтобы число
 * предпросмотра совпадало со списком после сохранения фильтра.
 */
export function pipelineConditions(state: Pick<ListMenuState, 'pipeline'>): FilterCondition[] {
  return state.pipeline !== null ? [{ field: 'pipeline', op: 'eq', value: state.pipeline }] : []
}

/**
 * Дерево «Попереднього перегляду» редактора — то, что список покажет после «Зберегти»: воронка
 * выбора, условия редактора и быстрые условия меню через «І», в порядке `bulkFilter` для
 * сохранённого фильтра. «Зберегти» делает фильтр пунктом меню: владелец и команда меню им
 * заменяются (spec.md, «Меню «Фільтр»») и в дерево не идут, а быстрые условия и воронка остаются
 * в выдаче. Без воронки и быстрых условий — условия редактора как есть.
 */
export function previewTree(
  state: Pick<ListMenuState, 'pipeline' | 'quick'>,
  tree: FilterGroup,
): FilterGroup {
  const pipeline = pipelineConditions(state)
  if (pipeline.length === 0 && state.quick.length === 0) return tree
  // Корень «І» раскрывается в общую группу, «АБО» — одной группой, как в baseNodes.
  return { and: [...pipeline, ...('and' in tree ? tree.and : [tree]), ...state.quick] }
}

/** Части выбора, которые не зависят от сохранённого фильтра: воронка и незбережений фильтр. */
function baseNodes(state: ListMenuState): FilterNode[] {
  const pipeline: FilterNode[] = pipelineConditions(state)
  // Корень «І» раскрывается в общую группу (не растёт вложенность), «АБО» — одной группой.
  const tree: FilterNode[] =
    state.selection.kind !== 'all' || isEmpty(state.tree)
      ? []
      : 'and' in state.tree
        ? state.tree.and
        : [state.tree]
  return [...pipeline, ...tree]
}

/**
 * Параметры выдачи списка, счётчика, итога и выгрузки: `filterId` выбранного фильтра и одно
 * дерево — воронка, незбережений фильтр, владелец или команда и быстрые условия через «І».
 */
export function listScope(state: ListMenuState, ownerField = OWNER_FIELD): ListScope {
  const { filterId, filter } = selectionQuery(
    { selection: state.selection, quick: state.quick },
    ownerField,
  )
  const items = [...baseNodes(state), ...(filter ? groupParts(filter).items : [])]
  return { ...(filterId !== null ? { filterId } : {}), filter: { and: items } }
}

/**
 * Весь выбор одним деревом для массовой операции «все по фильтру» (API массовых операций
 * принимает только `ids` или `filter`): воронка, незбережений фильтр, условия сохранённого
 * фильтра из `filters`, владелец или команда и быстрые условия. Пустых групп в дереве нет. null —
 * выбранного фильтра нет среди `filters` (удалён или стал невидим): операцию запускать не по чему.
 */
export function bulkFilter(
  state: ListMenuState,
  filters: readonly { id: string; conditions: FilterGroup }[],
  ownerField = OWNER_FIELD,
): FilterGroup | null {
  const chosen = selectionTree(
    { selection: state.selection, quick: state.quick },
    filters,
    ownerField,
  )
  if (!chosen) return null
  const base = baseNodes(state)
  if (base.length === 0) return chosen
  const rest = 'and' in chosen ? chosen.and : [chosen]
  const items = [...base, ...rest]
  // Один незбережений фильтр с корнем «АБО» — как есть, без лишней обёртки.
  const [only] = items
  return items.length === 1 && only && isFilterGroup(only) ? only : { and: items }
}
