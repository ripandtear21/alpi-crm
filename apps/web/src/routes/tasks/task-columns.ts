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

/** Сохранённые колонки пользователя `userId`; нет или испорчены — null (по умолчанию). */
export function readTaskColumns(userId: string): TaskColumn[] | null {
  throw new Error(`not implemented: ${userId}`)
}

/** Запомнить колонки; null — сбросить к колонкам по умолчанию. */
export function storeTaskColumns(userId: string, columns: readonly TaskColumn[] | null): void {
  throw new Error(`not implemented: ${userId} ${String(columns)}`)
}
