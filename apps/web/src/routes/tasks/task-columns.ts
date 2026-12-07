// Колонки экрана «Задачі» (тикет crm-tasks/09): какие есть, какие видны по умолчанию и по каким
// сортировать. Выбор хранится за пользователем на сервере — как колонки списков
// (routes/deals/list/stored-columns.ts, тикет crm-pipedrive-look/14): не запомнили — выбор
// действует до перезагрузки.

import { TASK_COLUMNS, type TaskColumn } from '@alpi/shared'
import { projectQueryKey } from '../../components/project-switcher/current-project.tsx'
import { useStoredColumns } from '../deals/list/stored-columns.ts'
import type { TasksScreenApi } from './tasks-screen-api.ts'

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

/** Ключ старого выбора колонок в браузере (до тикета crm-pipedrive-look/14): переносится на сервер. */
const COLUMNS_KEY = 'alpi.tasks.columns'

const isColumn = (value: string): value is TaskColumn =>
  (TASK_COLUMNS as readonly string[]).includes(value)

/** Колонки экрана и выбор новых (TaskColumn вместо строк StoredColumns). */
export interface TaskColumns {
  columns: TaskColumn[]
  choose: (columns: readonly TaskColumn[] | null) => void
}

/**
 * Колонки экрана пользователя: выбор на экране → настройка на сервере → по умолчанию, в
 * сохранённом порядке; неизвестные ключи (колонку могли убрать) пропускаются.
 */
export function useTaskColumns(
  api: TasksScreenApi,
  projectId: string,
  userId: string,
): TaskColumns {
  const stored = useStoredColumns(
    {
      queryKey: projectQueryKey(projectId, 'view-columns', 'tasks'),
      read: () => api.columns(projectId),
      save: (columns) => api.saveColumns(projectId, columns),
      legacyKey: `${COLUMNS_KEY}.${userId}`,
      // У задач своих полей нет: сервер принимает колонки TASK_COLUMNS.
      writable: isColumn,
    },
    isColumn,
    DEFAULT_TASK_COLUMNS,
  )
  return { columns: stored.columns.filter(isColumn), choose: stored.choose }
}
