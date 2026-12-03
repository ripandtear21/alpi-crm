import { type Task, type TaskOwner, TasksApiError } from '../../components/task-form/tasks-api.ts'

// Запросы экрана «Задачі» (тикет crm-tasks/09) к API задач (apps/api/src/tasks): список по
// быстрым фильтрам (`GET /v1/tasks`: `period`, `overdue`, `from`/`to`, несколько ответственных и
// типов через запятую), участники для фильтра (`GET /v1/tasks/owners?for=filter`) и массовые
// действия (`POST /v1/tasks/bulk`). Остальное — форма, окно, «виконано» одной задачи, типы и
// кого можно назначить — общий клиент задач (components/task-form/tasks-api.ts) из контекста.
// Отказ — TasksApiError, как у общего клиента; у отказа массового действия — ещё `ids`.

/** Быстрый период списка — в часовом поясе проекта, неделя с понедельника (API). */
export type TaskPeriod = 'today' | 'tomorrow' | 'this_week' | 'next_week'

/** Отбор списка экрана. */
export interface TasksScreenQuery {
  period?: TaskPeriod
  /** Только просроченные открытые. */
  overdue?: boolean
  /** Свой период «з — по»: задачи, чей период пересекает его. */
  from?: string
  to?: string
  /** Ответственные; пусто — все, кого видит роль. */
  owners: string[]
  /** Типы; пусто — все. */
  types: string[]
  /** «Показати виконані»: false — только открытые. */
  withDone: boolean
}

/** Наибольшее число строк, которые экран загружает за раз; больше — просьба уточнить отбор. */
export const MAX_SCREEN_TASKS = 1000

/** Наибольшее число задач в массовом действии (API, MAX_BULK_TASKS). */
export const MAX_BULK_TASKS = 500

export interface TasksScreenPage {
  tasks: Task[]
  /** Задач больше MAX_SCREEN_TASKS: показаны первые по началу. */
  truncated: boolean
}

export type BulkTaskRequest =
  | { action: 'complete'; ids: string[] }
  | { action: 'assign'; ids: string[]; ownerId: string }

export interface BulkTaskResponse {
  /** Задачи, которые действие изменило. */
  changed: string[]
}

/** Отказ массового действия: `ids` — задачи вне охвата записи (403). */
export class BulkTasksError extends TasksApiError {
  readonly ids: string[]

  constructor(status: number, code: string, path: string | null, ids: string[]) {
    super(status, code, path)
    this.name = 'BulkTasksError'
    this.ids = ids
  }
}

export interface TasksScreenApi {
  /** Задачи по отбору, по началу; не больше MAX_SCREEN_TASKS. */
  list(projectId: string, query: TasksScreenQuery): Promise<TasksScreenPage>
  /** Чьи задачи роль видит — для фильтра «Відповідальний». */
  filterOwners(projectId: string): Promise<TaskOwner[]>
  bulk(projectId: string, request: BulkTaskRequest): Promise<BulkTaskResponse>
}

/** Строка запроса списка (без курсора и размера страницы). */
export function screenQueryParams(query: TasksScreenQuery): URLSearchParams {
  throw new Error(`not implemented: ${JSON.stringify(query)}`)
}

export function createTasksScreenApi(
  fetchImpl: typeof fetch = (...args) => fetch(...args),
): TasksScreenApi {
  void fetchImpl
  return {
    list: () => Promise.reject(new Error('not implemented')),
    filterOwners: () => Promise.reject(new Error('not implemented')),
    bulk: () => Promise.reject(new Error('not implemented')),
  }
}
