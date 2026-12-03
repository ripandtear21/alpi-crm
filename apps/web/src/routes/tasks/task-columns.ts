// Колонки экрана «Задачі» (тикет crm-tasks/09): какие есть, какие видны по умолчанию и по каким
// сортировать. Выбор хранится в браузере на пользователя — как колонки списков
// (routes/deals/list/list-view.tsx, readColumns/storeColumns): не запомнили — выбор действует до
// перезагрузки.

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

export const DEFAULT_TASK_COLUMNS: readonly TaskColumn[] = [
  'done',
  'subject',
  'type',
  'deal',
  'contact',
  'start',
  'owner',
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
