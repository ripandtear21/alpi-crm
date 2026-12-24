import {
  type CustomFilterField,
  customFieldKey,
  findCustomField,
  LIST_COLUMNS,
  parseAnyCustomRef,
  parseCustomRef,
  relatedColumnRef,
} from '../filters/index.ts'
import type { SavedFilterType } from './index.ts'

// Столбцы списка, сохранённые с фильтром (тикет crm-filters/23; .scratch/crm-filters/spec.md,
// «Модель данных», `saved_filter.columns`): галочка «Зберегти вибрані стовпці з фільтром»
// редактора. Набор и порядок столбцов; null — фильтр столбцы не меняет. Ключи — столбцы списка
// сущности: у сделок, контактов и организаций — LIST_COLUMNS и `custom.<id>` своих
// пользовательских полей (у сделок ещё `contact.custom.<id>`, `organization.custom.<id>` — тикет
// crm-pipedrive-look/16), у задач — TASK_COLUMNS (своих пользовательских полей у задачи нет).
// Ограничение длины повторено проверкой базы (packages/db/migrations/0046_saved_filter_columns.ts).

/**
 * Колонки экрана «Задачі» (тикет crm-tasks/09). Список здесь, а не в apps/web, чтобы API
 * проверял ключи столбцов фильтра задач (тикет crm-filters/23). Порядок — порядок показа:
 * первые 13 — колонки Pipedrive по умолчанию (тикет crm-pipedrive-look/36), дальше — остальные.
 */
export const TASK_COLUMNS = [
  'done',
  'subject',
  'type',
  'deal',
  'result',
  'contact',
  'contactEmail',
  'contactPhone',
  'organization',
  'start',
  'duration',
  'owner',
  'doneAt',
  'priority',
  'note',
  'location',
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
  if (raw === null) return { ok: true, columns: null }
  if (!Array.isArray(raw)) return { ok: false, path: 'columns', message: 'ожидается массив' }
  if (raw.length === 0 || raw.length > SAVED_FILTER_COLUMNS_MAX) {
    return {
      ok: false,
      path: 'columns',
      message: `от 1 до ${SAVED_FILTER_COLUMNS_MAX} столбцов`,
    }
  }
  const known = filterColumnKeys(type)
  const columns: string[] = []
  for (const [index, column] of raw.entries()) {
    const path = `columns.${index}`
    if (typeof column !== 'string') return { ok: false, path, message: 'ожидается строка' }
    // У сделок — ещё свои поля основного контакта и организации (тикет crm-pipedrive-look/16).
    const ref = type === 'tasks' ? null : (parseCustomRef(column) ?? relatedColumnRef(type, column))
    let key = column
    if (ref) {
      if (ref.part) return { ok: false, path, message: 'неизвестный столбец' }
      const found = findCustomField(custom, ref.key, ref.via)
      if (!found) {
        return { ok: false, path, message: 'неизвестное поле', unknownCustomField: column }
      }
      key = customFieldKey(found.id, undefined, ref.via)
    } else if (!known.includes(column)) {
      return { ok: false, path, message: 'неизвестный столбец' }
    }
    if (columns.includes(key)) return { ok: false, path, message: 'столбец повторяется' }
    columns.push(key)
  }
  return { ok: true, columns }
}

/**
 * Столбцы фильтра, которые может показать тот, кто его открыл: без `custom.<id>` полей не из
 * каталога `custom` (поле удалено, в архиве или скрыто от роли). Ничего не осталось — null.
 */
export function availableFilterColumns(
  columns: readonly string[] | null,
  custom: readonly CustomFilterField[],
): string[] | null {
  if (columns === null) return null
  const shown = columns.filter((column) => {
    // Поле основного контакта или организации сделки — по каталогу его записи (`via`).
    const ref = parseAnyCustomRef(column)
    return !ref || findCustomField(custom, ref.key, ref.via) !== undefined
  })
  return shown.length > 0 ? shown : null
}
