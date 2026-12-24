import {
  EMPTY_FILTER,
  type FilterCondition,
  type FilterGroup,
  groupParts,
  isFilterGroup,
  parseFilter,
} from '@alpi/shared'
import type { FilterSelection } from '../../components/filter-menu/selection.ts'
import { type ListMenuState, menuSearchOf } from '../deals/list/list-selection.ts'

// Выбор меню «Фільтр» экрана «Задачі» (тикет crm-filters/18; .scratch/crm-filters/spec.md,
// «Меню «Фільтр»» — список задач): тот же выбор, что у списков (list-selection.ts) — пункт меню,
// быстрые условия «Додати умову» и незбережений фильтр из редактора, — без воронки. Здесь —
// перевод выбора в параметры адреса и обратно и память браузера, как у сделок (тикет 12).
//
// Отличие от сделок: по умолчанию экран показывает свои задачи — «Власники → Я», как до меню
// (тикет crm-tasks/09). Поэтому «Усі» пишется в адрес явно (`owner=all`): адрес без параметров
// значит «последний выбор из памяти браузера, а без него — я».

/** Параметры адреса экрана «Задачі»: `filter_id`, `owner` («me», «all» или id), `team`, `q`, `filter`. */
export interface TasksSearch {
  filter_id?: string
  owner?: string
  team?: string
  q?: string
  filter?: string
  /**
   * День YYYY-MM-DD из ссылки утреннего напоминания (тикет crm-tasks/18): экран открывает «Період» на этот
   * день и убирает параметр из адреса, как и остальные быстрые фильтры, которых в адресе нет.
   */
  day?: string
}

const SEARCH_KEYS = ['filter_id', 'owner', 'team', 'q', 'filter'] as const

/** «Усі задачі» в адресе: у экрана задач умолчание — «Я», а не все. */
const ALL_OWNERS = 'all'
const OWNER_FIELD = 'owner'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const OWNER_PARAM = /^[\w-]{1,100}$/
const STORAGE_KEY = 'alpi.list.filter'

/** Выбор по умолчанию — «Власники → Я». */
export const DEFAULT_TASKS_MENU: ListMenuState = {
  selection: { kind: 'owner', userId: 'me' },
  quick: [],
  tree: EMPTY_FILTER,
  pipeline: null,
}

export function hasTasksSearch(search: TasksSearch): boolean {
  return SEARCH_KEYS.some((key) => search[key] !== undefined)
}

/** День из ссылки; нет или не дата — null. */
export function tasksSearchDay({ day }: TasksSearch): string | null {
  return day !== undefined && /^\d{4}-\d{2}-\d{2}$/.test(day) && !Number.isNaN(Date.parse(day))
    ? day
    : null
}

function parseJson(raw: string | undefined): unknown {
  if (raw === undefined) return undefined
  try {
    return JSON.parse(raw)
  } catch {
    return undefined
  }
}

/** Группа, которую принял parseFilter для задач; негодная — null. */
function checked(group: unknown): FilterGroup | null {
  const parsed = parseFilter('tasks', group)
  return parsed.ok ? parsed.filter : null
}

function quickFromParam(raw: string | undefined): FilterCondition[] {
  const value = parseJson(raw)
  if (!Array.isArray(value)) return []
  return value.flatMap((item) => {
    const group = checked({ and: [item] })
    const [only] = group ? groupParts(group).items : []
    return only && !isFilterGroup(only) ? [only] : []
  })
}

const isEmpty = (group: FilterGroup) => groupParts(group).items.length === 0

/**
 * Адрес → выбор. В меню выбран один пункт: сохранённый фильтр, затем незбережений, затем команда,
 * затем владелец; уступившие команда и владелец становятся быстрыми условиями (как у списков).
 * Без параметров выбора — «Я».
 */
export function tasksMenuFromSearch(search: TasksSearch): ListMenuState {
  const filterId =
    search.filter_id !== undefined && UUID.test(search.filter_id) ? search.filter_id : null
  const tree =
    filterId === null ? (checked(parseJson(search.filter)) ?? EMPTY_FILTER) : EMPTY_FILTER
  const team = search.team !== undefined && UUID.test(search.team) ? search.team : null
  const owner = search.owner !== undefined && OWNER_PARAM.test(search.owner) ? search.owner : null
  const quick = quickFromParam(search.q)

  const person = owner !== null && owner !== ALL_OWNERS ? owner : null
  let selection: FilterSelection = DEFAULT_TASKS_MENU.selection
  if (filterId !== null) selection = { kind: 'filter', id: filterId }
  else if (!isEmpty(tree)) selection = { kind: 'all' }
  else if (team !== null) selection = { kind: 'team', teamId: team }
  else if (owner === ALL_OWNERS) selection = { kind: 'all' }
  else if (person !== null) selection = { kind: 'owner', userId: person }

  const taken = filterId !== null || !isEmpty(tree)
  const demoted: FilterCondition[] = []
  if (team !== null && taken) demoted.push({ field: OWNER_FIELD, op: 'in_team', value: team })
  if (person !== null && (taken || team !== null)) {
    demoted.push({ field: OWNER_FIELD, op: 'eq', value: person })
  }
  return { selection, quick: [...demoted, ...quick], tree, pipeline: null }
}

/** Выбор → параметры адреса; «Усі» — `owner=all`. */
export function tasksSearchOf(menu: ListMenuState): TasksSearch {
  const search = menuSearchOf({ ...menu, pipeline: null })
  return menu.selection.kind === 'all' ? { owner: ALL_OWNERS, ...search } : search
}

const storageKey = (userId: string, projectId: string) =>
  `${STORAGE_KEY}.${userId}.${projectId}.tasks`

/** Последний выбор из памяти браузера; нет — «Я». */
export function storedTasksMenu(userId: string, projectId: string): ListMenuState {
  try {
    const raw = window.localStorage.getItem(storageKey(userId, projectId))
    const stored: unknown = raw ? JSON.parse(raw) : null
    if (typeof stored !== 'object' || stored === null) return DEFAULT_TASKS_MENU
    const search: TasksSearch = {}
    for (const key of SEARCH_KEYS) {
      const value = (stored as Record<string, unknown>)[key]
      if (typeof value === 'string') search[key] = value
    }
    return tasksMenuFromSearch(search)
  } catch {
    return DEFAULT_TASKS_MENU
  }
}

export function storeTasksMenu(userId: string, projectId: string, menu: ListMenuState) {
  try {
    window.localStorage.setItem(storageKey(userId, projectId), JSON.stringify(tasksSearchOf(menu)))
  } catch {
    // Не запомнили — выбор остаётся в адресе.
  }
}

/** Выбор при открытии: параметры адреса важнее; без них — последний выбор из памяти. */
export function initialTasksMenu(
  search: TasksSearch,
  userId: string,
  projectId: string,
): ListMenuState {
  return hasTasksSearch(search) ? tasksMenuFromSearch(search) : storedTasksMenu(userId, projectId)
}
