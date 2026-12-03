import type { FilterGroup, SavedFilterVisibility } from '../filters/index.ts'

// Модель сохранённых фильтров как в Pipedrive (эпик crm-filters, тикет 01; .scratch/crm-filters/
// spec.md, «Модель данных»): владелец — пользователь, ключ API или сама CRM (встроенный фильтр),
// фильтры задач, «Обране» и закреплённые фильтры, срок неактивности этапа. Таблицы —
// packages/db/migrations/0039_saved_filter_model.ts; списки ниже повторены в её проверках:
// новое значение — новой миграцией.

/** Сущности сохранённого фильтра — `type` в `/v1/filters` (как `type` у Pipedrive). */
export const SAVED_FILTER_TYPES = ['deals', 'contacts', 'organizations', 'tasks'] as const
export type SavedFilterType = (typeof SAVED_FILTER_TYPES)[number]

/**
 * Ключи встроенных фильтров: CRM создаёт их в каждом проекте сама (тикет 06), видимость —
 * «проект», не меняются и не удаляются. Ключ уникален в проекте и сущности.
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

/** Виды строк «Обране»: отмеченный звёздочкой фильтр, человек (владелец) или команда. */
export const FILTER_FAVORITE_KINDS = ['filter', 'user', 'team'] as const
export type FilterFavoriteKind = (typeof FILTER_FAVORITE_KINDS)[number]

/** Срок неактивности этапа «Неактивна (днів)»: целое в этих пределах; пусто — выключено. */
export const STAGE_ROTTING_DAYS_MIN = 1
export const STAGE_ROTTING_DAYS_MAX = 3650

/** Один из ключей встроенных фильтров. */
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

/** Владелец сохранённого фильтра — ровно один (проверка базы). */
export type SavedFilterOwner =
  | { kind: 'user'; userId: string }
  | { kind: 'api_key'; apiKeyId: string }
  | { kind: 'builtin'; key: BuiltinFilterKey }

/** Кто изменил фильтр последним. */
export type SavedFilterEditor =
  | { kind: 'user'; userId: string }
  | { kind: 'api_key'; apiKeyId: string }

/** Сохранённый фильтр в ответах `/v1/filters` (тикет 04 дополнит). */
export interface SavedFilterResponse {
  id: string
  type: SavedFilterType
  name: string
  visibility: SavedFilterVisibility
  /** Команда фильтра с видимостью team. */
  teamId: string | null
  owner: SavedFilterOwner
  /** Условия, которые применит тот, кто спрашивает (без недоступных ему полей). */
  conditions: FilterGroup
  /** Сколько условий не применяется: поле в архиве, удалено или скрыто от роли. */
  unavailableConditions: number
  /** Может ли тот, кто спрашивает, изменить и удалить фильтр; у встроенного — никогда. */
  canEdit: boolean
  /** В «Обране» у пользователя сессии; у ключа API поля нет. */
  favorite?: boolean
  /** Закреплён у пользователя сессии; у ключа API поля нет. */
  pinned?: boolean
  /** id фильтра в нашем Pipedrive у перенесённых (тикет 09). */
  sourcePipedriveId: number | null
  createdAt: string
  updatedAt: string
  /** null — не менялся после создания. */
  updatedBy: SavedFilterEditor | null
}

/** Строка «Обране» пользователя: цель — ровно одна, по виду. */
export type FilterFavoriteTarget =
  | { kind: 'filter'; filterId: string }
  | { kind: 'user'; userId: string }
  | { kind: 'team'; teamId: string }

export type FilterFavorite = FilterFavoriteTarget & { sort: number }
