import type { FilterGroup, SavedFilterVisibility } from '../filters/index.ts'

export * from './builtin.ts'
export * from './columns.ts'

// Модель сохранённых фильтров как в Pipedrive (эпик crm-filters, тикет 01; .scratch/crm-filters/
// spec.md, «Модель данных»): автор — пользователь или ключ API, у стартового фильтра автора нет,
// фильтры задач, «Обране» и закреплённые фильтры, срок неактивности этапа. Таблицы —
// packages/db/migrations/0039_saved_filter_model.ts; списки ниже повторены в её проверках:
// новое значение — новой миграцией.

/** Сущности сохранённого фильтра — `type` в `/v1/filters` (как `type` у Pipedrive). */
export const SAVED_FILTER_TYPES = ['deals', 'contacts', 'organizations', 'tasks'] as const
export type SavedFilterType = (typeof SAVED_FILTER_TYPES)[number]

/**
 * Ключи стартовых фильтров: CRM создаёт их в каждом новом проекте (тикет 06); дальше это обычные
 * общие фильтры (тикет 29), ключ — отметка «из стартового набора». Уникален в проекте и сущности.
 */
export const BUILTIN_FILTER_KEYS = [
  'open_without_tasks',
  'lost',
  'stale',
  'older_than_3_months',
] as const
export type BuiltinFilterKey = (typeof BUILTIN_FILTER_KEYS)[number]

/** Видимость фильтра ключа API: только сам ключ или весь проект; команды у ключа нет. */
export const API_KEY_FILTER_VISIBILITIES = [
  'personal',
  'project',
] as const satisfies readonly SavedFilterVisibility[]
export type ApiKeyFilterVisibility = (typeof API_KEY_FILTER_VISIBILITIES)[number]

/**
 * Виды строк «Обране»: отмеченный звёздочкой фильтр, человек (владелец), команда или «Усі» во
 * «Власники» (тикет crm-filters/40).
 */
export const FILTER_FAVORITE_KINDS = ['filter', 'user', 'team', 'all'] as const
export type FilterFavoriteKind = (typeof FILTER_FAVORITE_KINDS)[number]

/** Срок неактивности этапа «Неактивна (днів)»: целое в этих пределах; пусто — выключено. */
export const STAGE_ROTTING_DAYS_MIN = 1
export const STAGE_ROTTING_DAYS_MAX = 3650

/** Один из ключей стартовых фильтров. */
export function isBuiltinFilterKey(value: unknown): value is BuiltinFilterKey {
  return (BUILTIN_FILTER_KEYS as readonly unknown[]).includes(value)
}

/** Допустимый срок неактивности этапа: целое от STAGE_ROTTING_DAYS_MIN до STAGE_ROTTING_DAYS_MAX. */
export function isStageRottingDays(value: unknown): value is number {
  return (
    Number.isInteger(value) &&
    (value as number) >= STAGE_ROTTING_DAYS_MIN &&
    (value as number) <= STAGE_ROTTING_DAYS_MAX
  )
}

// ---- API /v1/filters (тикет crm-filters/04; spec.md, «API») ----------------------------------

/**
 * Отказы `/v1/filters`, `/v1/filter-favorites` и `/v1/filter-pins` (RFC 9457, поле `code`;
 * spec.md, «Ошибки»).
 */
export type SavedFiltersErrorCode =
  /** Фильтра нет, он в другом проекте или не виден тому, кто спрашивает (404). */
  | 'FILTER_NOT_FOUND'
  /** Тело или параметр не прошли проверку: `details.path` — путь к полю (400). */
  | 'INVALID_FILTER'
  /** Условие по пользовательскому полю, которого смотрящий не видит или нет (422). */
  | 'CUSTOM_FIELD_UNKNOWN'
  | 'PERMISSION_DENIED'
  /** Фильтр для команды, а у того, кто сохраняет, команды нет (у ключа API её нет никогда). */
  | 'NO_TEAM'
  /** Команды нет в проекте: 422 в теле фильтра, 404 в пути «Обране». */
  | 'TEAM_NOT_FOUND'
  /** Человека нет среди «Власники» смотрящего (охват чтения сделок) — 404. */
  | 'USER_NOT_FOUND'
  /** Список порядка закреплённых не совпадает с закреплёнными фильтрами этого `type` (422). */
  | 'PIN_ORDER_MISMATCH'

/** Наибольшее число фильтров одного `type` в ответе `GET /v1/filters`. */
export const SAVED_FILTERS_LIST_LIMIT = 500
/** Наибольшая длина названия фильтра. */
export const SAVED_FILTER_NAME_MAX = 100
/** Наибольшая длина поиска `q` по названию. */
export const SAVED_FILTER_QUERY_MAX = 100

/** Сохранённый фильтр в ответах `/v1/filters`. */
export interface SavedFilterResponse {
  id: string
  type: SavedFilterType
  name: string
  visibility: SavedFilterVisibility
  /** Команда фильтра с видимостью team. */
  teamId: string | null
  /**
   * Автор — пользователь или ключ API (не оба); у стартового фильтра (тикет 29) автора нет, пока
   * его не сделали личным или командным.
   */
  ownerId: string | null
  apiKeyId: string | null
  /** Условия, которые применит тот, кто спрашивает (без недоступных ему полей). */
  conditions: FilterGroup
  /** Сколько условий не применяется: поле в архиве, удалено или скрыто от роли. */
  unavailableConditions: number
  /**
   * Столбцы списка, сохранённые с фильтром (тикет crm-filters/23), по порядку — без столбцов
   * полей, недоступных тому, кто спрашивает; null — фильтр столбцы не меняет.
   */
  columns: string[] | null
  /** Может ли тот, кто спрашивает, изменить и удалить фильтр. */
  canEdit: boolean
  /** В «Обране» у пользователя сессии; у ключа API поля нет. */
  favorite?: boolean
  /** Закреплён у пользователя сессии; у ключа API поля нет. */
  pinned?: boolean
  /** id фильтра в нашем Pipedrive у перенесённых (тикет 09). */
  sourcePipedriveId: number | null
  createdAt: string
  updatedAt: string
  /** Кто изменил последним: пользователь или ключ API; оба null — не менялся после создания. */
  updatedBy: string | null
  updatedByApiKeyId: string | null
}

/** Тело `POST /v1/filters`. */
export interface CreateSavedFilterInput {
  type: SavedFilterType
  name: string
  visibility: SavedFilterVisibility
  /** Только у видимости team; без него — первая команда того, кто сохраняет. */
  teamId?: string
  conditions: FilterGroup
  /** Столбцы списка (parseFilterColumns); нет или null — фильтр столбцы не меняет. */
  columns?: string[] | null
}

/** Тело `PATCH /v1/filters/:id`: меняются только переданные поля. */
export interface PatchSavedFilterInput {
  name?: string
  visibility?: SavedFilterVisibility
  teamId?: string
  conditions?: FilterGroup
  /** Новые столбцы; null — снять столбцы с фильтра. */
  columns?: string[] | null
}

/** Человек или команда в «Обране». */
export interface FavoriteTarget {
  id: string
  name: string
  /** Человек отключён, но за ним ещё есть записи (тикет crm-build/28). */
  disabled?: true
}

/**
 * Ответ `GET /v1/filter-favorites?type=`: «Обране» пользователя сессии по порядку `sort` —
 * видимые ему фильтры этого `type`, люди из его «Власники» и команды проекта; `all` — «Усі» во
 * «Обране» (одна на пользователя в проекте, тикет crm-filters/40).
 */
export interface FilterFavoritesResponse {
  filters: SavedFilterResponse[]
  users: FavoriteTarget[]
  teams: FavoriteTarget[]
  all: boolean
}

/**
 * Тело `PUT /v1/filter-pins/order?type=`: id закреплённых фильтров этого `type`, видимых
 * пользователю, — все и в новом порядке.
 */
export interface FilterPinOrderInput {
  filterIds: string[]
}
