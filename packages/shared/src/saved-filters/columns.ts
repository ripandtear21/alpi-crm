import { type CustomFilterField, LIST_COLUMNS } from '../filters/index.ts'
import type { SavedFilterType } from './index.ts'

// Столбцы списка, сохранённые с фильтром (тикет crm-filters/23; .scratch/crm-filters/spec.md,
// «Модель данных», `saved_filter.columns`): галочка «Зберегти вибрані стовпці з фільтром»
// редактора. Набор и порядок столбцов; null — фильтр столбцы не меняет. Ключи — столбцы списка
// сущности: у сделок, контактов и организаций — LIST_COLUMNS и `custom.<id>` своих
// пользовательских полей, у задач — TASK_COLUMNS (своих пользовательских полей у задачи нет).
// Ограничение длины повторено проверкой базы (packages/db/migrations/0046_saved_filter_columns.ts).

/**
 * Колонки экрана «Задачі» (тикет crm-tasks/09). Список здесь, а не в apps/web, чтобы API
 * проверял ключи столбцов фильтра задач (тикет crm-filters/23).
 */
export const TASK_COLUMNS = [
  'done',
  'subject',
  'type',
  'deal',
  'contact',
  'organization',
  'start',
  'duration',
  'owner',
  'priority',
  'result',
  'note',
  'createdAt',
] as const

export type TaskColumn = (typeof TASK_COLUMNS)[number]

/** Наибольшее число столбцов фильтра (то же — проверка базы saved_filter_columns_shape). */
export const SAVED_FILTER_COLUMNS_MAX = 50

/** Системные ключи столбцов списка сущности `type`. */
export function filterColumnKeys(type: SavedFilterType): readonly string[] {
  return type === 'tasks' ? TASK_COLUMNS : LIST_COLUMNS[type]
}

/** Разбор столбцов фильтра: путь ошибки — `columns` или `columns.<номер>`. */
export type FilterColumnsResult =
  | { ok: true; columns: string[] | null }
  | {
      ok: false
      path: string
      message: string
      /** Пользовательское поле не из каталога (API отвечает 422 CUSTOM_FIELD_UNKNOWN). */
      unknownCustomField?: string
    }

/**
 * Столбцы фильтра из тела `/v1/filters` (`columns`): null — без столбцов; иначе непустой массив
 * до SAVED_FILTER_COLUMNS_MAX ключей без повторов. Системный ключ — из filterColumnKeys(type);
 * `custom.<id|код>` — поле своей сущности из каталога `custom` (в ответе — `custom.<id>`); у задач
 * пользовательских столбцов нет. Чужой ключ (столбец контактов у фильтра сделок) — ошибка с путём;
 * поле не из каталога (другой сущности, в архиве, скрыто от роли) — ещё и `unknownCustomField`.
 */
export function parseFilterColumns(
  type: SavedFilterType,
  raw: unknown,
  custom: readonly CustomFilterField[] = [],
): FilterColumnsResult {
  void type
  void raw
  void custom
  throw new Error('parseFilterColumns: не реализовано')
}

/**
 * Столбцы фильтра, которые может показать тот, кто его открыл: без `custom.<id>` полей не из
 * каталога `custom` (поле удалено, в архиве или скрыто от роли). Ничего не осталось — null.
 */
export function availableFilterColumns(
  columns: readonly string[] | null,
  custom: readonly CustomFilterField[],
): string[] | null {
  void columns
  void custom
  throw new Error('availableFilterColumns: не реализовано')
}
