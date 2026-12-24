import type { FilterGroup, PipelineSummary, ProjectAccess } from '@alpi/shared'
import {
  createFilterMenuApi,
  type FilterMenuApi,
} from '../../components/filter-menu/filter-menu-api.ts'
import { projectHeaders } from '../../components/project-switcher/projects-api.ts'
import { type Task, type TaskOwner, TasksApiError } from '../../components/task-form/tasks-api.ts'

// Запросы экрана «Задачі» (тикет crm-tasks/09) к API задач (apps/api/src/tasks): список по
// быстрым фильтрам (`GET /v1/tasks`: `period`, `overdue`, `from`/`to`, несколько ответственных и
// типов через запятую), участники для фильтра (`GET /v1/tasks/owners?for=filter`) и массовые
// действия (`POST /v1/tasks/bulk`). Меню «Фільтр» (тикет crm-filters/18): сохранённый фильтр
// задач (`filter_id`) и условия меню (`filter=`) в том же запросе списка, фильтры и «Обране» —
// клиент меню (`/v1/filters`), воронки — для условий по сделке задачи, права — для видимостей
// «Зберегти як фільтр». Остальное — форма, окно, «виконано» одной задачи, типы и
// кого можно назначить — общий клиент задач (components/task-form/tasks-api.ts) из контекста.
// Отказ — TasksApiError, как у общего клиента; у отказа массового действия — ещё `ids`.

/**
 * Быстрый период списка — в часовом поясе проекта, неделя с понедельника (API); `undated` — задачи
 * без даты.
 */
export type TaskPeriod = 'today' | 'tomorrow' | 'this_week' | 'next_week' | 'undated'

/** Отбор списка экрана. */
export interface TasksScreenQuery {
  period?: TaskPeriod
  /** Только просроченные открытые. */
  overdue?: boolean
  /** Свой период «з — по»: задачи, чей период пересекает его. */
  from?: string
  to?: string
  /** Ответственные (календарь); пусто или нет — все, кого видит роль. */
  owners?: string[]
  /** Типы; пусто — все. */
  types: string[]
  /** «Показати виконані»: false — только открытые. */
  withDone: boolean
  /**
   * В выбранном фильтре (сохранённом или в `filter`) есть условие по `done`: выдачу решает
   * фильтр (`done=all`), галочка «Показати виконані» недоступна.
   */
  doneByFilter?: boolean
  /** Сохранённый фильтр задач меню «Фільтр» (`filter_id`). */
  filterId?: string
  /** Условия меню: владелец или команда, быстрые условия, незбережений фильтр (`filter=`). */
  filter?: FilterGroup
}

/** Наибольшее число строк, которые экран загружает за раз; больше — просьба уточнить отбор. */
export const MAX_SCREEN_TASKS = 1000

/**
 * Наибольшее число задач в массовом действии. То же число — MAX_BULK_TASKS в
 * apps/api/src/tasks/bulk.ts: общего пакета @alpi/shared тикет не меняет, поэтому копия; API
 * сверх него отвечает 400, экран не даёт выбрать больше.
 */
export const MAX_BULK_TASKS = 500

/**
 * Строка списка экрана (тикет crm-pipedrive-look/36): задача и то, что API считает для списка, —
 * основные телефон и email одного человека задачи — первого по порядку contactIds, которого роль
 * видит и у которого они есть (тикет crm-pipedrive-look/48; null — нет), — и просрочка по времени
 * проекта.
 */
export interface TaskListRow extends Task {
  contactPhone: string | null
  contactEmail: string | null
  overdue: boolean
  /**
   * Названия связей (`include=names`, тикет crm-build/24): приходят вместе с задачами, а не по
   * запросу на запись. null — связи нет или запись не видна пользователю («Немає доступу»).
   */
  names: {
    deal: string | null
    organization: string | null
    /** По порядку `contactIds`. */
    contacts: (string | null)[]
  }
}

/** Строка без названий связей: календарю они не нужны, и сервер их для него не читает. */
export type CalendarTaskRow = Omit<TaskListRow, 'names'>

export interface TasksScreenPage<Row = TaskListRow> {
  tasks: Row[]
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
  /** Чьи задачи роль видит — для фильтра «Відповідальний»; и отключённые, за которыми есть записи. */
  filterOwners(projectId: string): Promise<TaskOwner[]>
  bulk(projectId: string, request: BulkTaskRequest): Promise<BulkTaskResponse>
  /** Воронки и этапы — варианты условий по сделке задачи. */
  pipelines(projectId: string): Promise<PipelineSummary[]>
  /** Права пользователя в проекте — видимости при сохранении фильтра. */
  access(projectId: string): Promise<ProjectAccess>
  /** Меню «Фільтр»: фильтры задач, «Обране», команды. */
  menu: FilterMenuApi
  /**
   * Колонки экрана пользователя на сервере (`/v1/view-settings/columns/tasks`, тикет
   * crm-pipedrive-look/14): упорядоченные ключи; null — не выбирались (по умолчанию).
   */
  columns(projectId: string): Promise<string[] | null>
  /** Записать колонки экрана; null — сбросить к колонкам по умолчанию. Ответ — после записи. */
  saveColumns(projectId: string, columns: readonly string[] | null): Promise<string[] | null>
}

/** Задачи календаря: тот же отбор, что у `list`, но без названий связей. */
export interface CalendarTasksApi {
  listForCalendar(
    projectId: string,
    query: TasksScreenQuery,
  ): Promise<TasksScreenPage<CalendarTaskRow>>
}

/** Ответ `/v1/view-settings/columns/tasks` (apps/api/src/view-settings/routes.ts). */
interface ColumnsSetting {
  columns: string[] | null
}

/** Размер страницы — наибольший, что принимает API (PAGE_LIMIT_MAX). */
const PAGE_LIMIT = 200

/** Строка запроса списка (без курсора и размера страницы). */
export function screenQueryParams(query: TasksScreenQuery): URLSearchParams {
  const params = new URLSearchParams()
  if (query.period) params.set('period', query.period)
  if (query.overdue) params.set('overdue', 'true')
  if (query.from) params.set('from', query.from)
  if (query.to) params.set('to', query.to)
  if (query.owners && query.owners.length > 0) params.set('owner', query.owners.join(','))
  if (query.types.length > 0) params.set('type', query.types.join(','))
  // «Показати виконані» — `done=all`, без галочки — только открытые (`done=false`), и с
  // `filter_id`, и без него: без `done` API отдаёт все задачи (решение владельца 2026-12-05,
  // spec.md, «API»; тикет crm-filters/39), умолчание держит экран. Условие по `done` в фильтре —
  // `done=all`: выдачу решает фильтр.
  params.set('done', query.withDone || query.doneByFilter ? 'all' : 'false')
  if (query.filterId) params.set('filter_id', query.filterId)
  if (query.filter) params.set('filter', JSON.stringify(query.filter))
  return params
}

interface ProblemBody {
  code?: unknown
  details?: { path?: unknown; ids?: unknown } | null
}

export function createTasksScreenApi(
  fetchImpl: typeof fetch = (...args) => fetch(...args),
): TasksScreenApi & CalendarTasksApi {
  async function send<T>(
    projectId: string,
    method: string,
    path: string,
    body?: unknown,
    base = '/api/v1',
  ): Promise<T> {
    const headers = projectHeaders(projectId)
    if (body !== undefined) headers.set('content-type', 'application/json')
    const res = await fetchImpl(`${base}${path}`, {
      method,
      headers,
      credentials: 'same-origin',
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    if (!res.ok) {
      const payload = (await res.json().catch(() => null)) as ProblemBody | null
      const code = typeof payload?.code === 'string' ? payload.code : ''
      const path = typeof payload?.details?.path === 'string' ? payload.details.path : null
      const ids = payload?.details?.ids
      throw new BulkTasksError(
        res.status,
        code,
        path,
        Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [],
      )
    }
    return (await res.json()) as T
  }

  /** Все страницы отбора, до MAX_SCREEN_TASKS задач; `include` — что API добавит к строке. */
  async function load<Row>(
    projectId: string,
    query: TasksScreenQuery,
    include?: 'names',
  ): Promise<TasksScreenPage<Row>> {
    const tasks: Row[] = []
    let cursor: string | null = null
    do {
      const params = screenQueryParams(query)
      params.set('limit', String(PAGE_LIMIT))
      if (include) params.set('include', include)
      if (cursor) params.set('cursor', cursor)
      const page: { data: Row[]; next_cursor: string | null } = await send(
        projectId,
        'GET',
        `/tasks?${params}`,
      )
      tasks.push(...page.data)
      cursor = page.next_cursor
    } while (cursor && tasks.length < MAX_SCREEN_TASKS)
    return {
      tasks: tasks.slice(0, MAX_SCREEN_TASKS),
      truncated: tasks.length > MAX_SCREEN_TASKS || cursor !== null,
    }
  }

  return {
    list: (projectId, query) => load(projectId, query, 'names'),
    listForCalendar: (projectId, query) => load(projectId, query),
    filterOwners: (projectId) =>
      send(projectId, 'GET', '/tasks/owners?for=filter&withDisabled=true'),
    bulk: (projectId, request) => send(projectId, 'POST', '/tasks/bulk', request),
    pipelines: (projectId) => send(projectId, 'GET', '/pipelines'),
    access: (projectId) => send(projectId, 'GET', '/project/access', undefined, '/api'),
    menu: createFilterMenuApi(fetchImpl),
    columns: async (projectId) =>
      (await send<ColumnsSetting>(projectId, 'GET', '/view-settings/columns/tasks')).columns,
    saveColumns: async (projectId, columns) =>
      (await send<ColumnsSetting>(projectId, 'PUT', '/view-settings/columns/tasks', { columns }))
        .columns,
  }
}
