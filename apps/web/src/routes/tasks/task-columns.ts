// Колонки экрана «Задачі» (тикет crm-tasks/09): какие есть, какие видны по умолчанию и по каким
// сортировать. Выбор хранится в браузере на пользователя — как колонки списков
// (routes/deals/list/list-view.tsx, readColumns/storeColumns): не запомнили — выбор действует до
// перезагрузки.

import { TASK_COLUMNS, type TaskColumn } from '@alpi/shared'

// Сам список колонок — TASK_COLUMNS в packages/shared/src/saved-filters/columns.ts: по нему API
// проверяет столбцы, сохранённые с фильтром задач (тикет crm-filters/23). Здесь он повторно
// экспортируется для частей экрана (tasks-page-parts.tsx).
export { TASK_COLUMNS, type TaskColumn } from '@alpi/shared'

/**
 * Колонки по умолчанию — 13, в порядке Pipedrive (тикет crm-pipedrive-look/36): Виконано, Тема,
 * Тип, Угода, Результат, Контакт, Email і Телефон контакту, Організація, Дата, Тривалість,
 * Відповідальний, Час виконання.
 */
export const DEFAULT_TASK_COLUMNS: readonly TaskColumn[] = [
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
]

/** Сортировка экрана: по дате (началу), теме, ответственному. */
export const SORTABLE_TASK_COLUMNS = ['start', 'subject', 'owner'] as const
export type TaskSortColumn = (typeof SORTABLE_TASK_COLUMNS)[number]

const COLUMNS_KEY = 'alpi.tasks.columns'

const isColumn = (value: unknown): value is TaskColumn =>
  typeof value === 'string' && (TASK_COLUMNS as readonly string[]).includes(value)

/** Сохранённые колонки пользователя `userId`; нет или испорчены — null (по умолчанию). */
export function readTaskColumns(userId: string): TaskColumn[] | null {
  try {
    const raw = window.localStorage.getItem(`${COLUMNS_KEY}.${userId}`)
    const parsed: unknown = raw ? JSON.parse(raw) : null
    if (!Array.isArray(parsed)) return null
    // Порядок — как в TASK_COLUMNS; неизвестные (колонку могли убрать) — пропускаются.
    const columns = TASK_COLUMNS.filter((c) => parsed.filter(isColumn).includes(c))
    return columns.length > 0 ? columns : null
  } catch {
    return null
  }
}

/** Запомнить колонки; null — сбросить к колонкам по умолчанию. */
export function storeTaskColumns(userId: string, columns: readonly TaskColumn[] | null): void {
  try {
    const key = `${COLUMNS_KEY}.${userId}`
    if (columns === null) window.localStorage.removeItem(key)
    else window.localStorage.setItem(key, JSON.stringify(columns))
  } catch {
    // Не запомнили — выбор действует до перезагрузки.
  }
}
