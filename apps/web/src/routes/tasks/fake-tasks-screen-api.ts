import {
  type FilterGroup,
  type FilterNode,
  fullPermissions,
  groupParts,
  isFilterGroup,
  type PipelineSummary,
  type RolePermissions,
  TASK_COLUMNS,
} from '@alpi/shared'
import {
  type FakeFilterMenuApi,
  fakeFilterMenuApi,
} from '../../components/filter-menu/fake-filter-menu-api.ts'
import type { FakeTasksApi } from '../../components/task-form/fake-tasks-api.ts'
import type { Task } from '../../components/task-form/tasks-api.ts'
import {
  type BulkTaskRequest,
  BulkTasksError,
  MAX_BULK_TASKS,
  screenQueryParams,
  type TaskListRow,
  type TasksScreenApi,
  type TasksScreenQuery,
} from './tasks-screen-api.ts'

// Подставной клиент экрана «Задачі» для тестов: те же задачи в памяти, что у подставного общего
// клиента (fakeTasksApi), — «виконано» одной задачи из строки и массовые действия меняют одно и
// то же. «Сегодня» — фиксированная дата `today` (YYYY-MM-DD), как её считает API в часовом поясе
// проекта; неделя — с понедельника. `denied` — задачи вне охвата записи: массовое действие с
// ними отвечает 403 со списком, как API. `calls` — запросы клиента.
// Меню «Фільтр» (тикет crm-filters/18): `menu` — подставной клиент меню, его фильтры задач
// применяются по `filterId`; условия `filter=` и сохранённых фильтров подставной клиент считает
// сам — только поля `owner` («я» — `me`, команды — `teams`), `type`, `done` и `deal.stage` (этап
// сделки задачи — `dealStages`); другое поле — ошибка теста, а не молча пропущенное условие.
// Строка списка (тикет crm-pipedrive-look/36): телефон и email одного человека задачи — первого по
// порядку `contactIds`, у кого в `contacts` есть телефон или email (тикет 48, как API; нет там —
// как вне охвата контактов роли), просрочка — открыта и день конца раньше `today`. Названия связей
// (тикет crm-build/24) — из записей подставного общего клиента; записи там нет — null.

export interface FakeTasksScreenApi extends TasksScreenApi {
  denied: Set<string>
  calls: {
    list: TasksScreenQuery[]
    bulk: BulkTaskRequest[]
    /** Записи колонок экрана по порядку, и отклонённые тоже (тикет crm-pipedrive-look/14). */
    saveColumns: (string[] | null)[]
  }
  /**
   * Колонки экрана «на сервере» (настройка вида одного пользователя): тот же объект между двумя
   * рендерами — другой браузер того же пользователя; null — по умолчанию.
   */
  savedColumns: string[] | null
  /** Запись колонок отклоняется этим отказом (после проверки ключей). */
  failColumnSaves: Error | null
  menu: FakeFilterMenuApi
  permissions: RolePermissions
}

export interface FakeTasksScreenOptions {
  /** Кто смотрит: значение «я» условий. */
  me?: string
  /** Участники команд: id команды → id людей. */
  teams?: Readonly<Record<string, readonly string[]>>
  menu?: FakeFilterMenuApi
  pipelines?: PipelineSummary[]
  /** Этапы сделок задач: id сделки → id этапа. */
  dealStages?: Readonly<Record<string, string>>
  /** Основные телефон и email людей в охвате роли: id человека → они. */
  contacts?: Readonly<Record<string, { phone?: string | null; email?: string | null }>>
}

function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

/** Понедельник недели дня `date`. */
function monday(date: string): string {
  const weekday = (new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7
  return addDays(date, -weekday)
}

function periodRange(query: TasksScreenQuery, today: string): [string, string] | null {
  switch (query.period) {
    case 'today':
      return [today, today]
    case 'tomorrow':
      return [addDays(today, 1), addDays(today, 1)]
    case 'this_week':
      return [monday(today), addDays(monday(today), 6)]
    case 'next_week':
      return [addDays(monday(today), 7), addDays(monday(today), 13)]
    default:
      return null
  }
}

type Context = Required<Pick<FakeTasksScreenOptions, 'me' | 'teams' | 'dealStages'>>

/** Значение условия задачи: поле, которое подставной клиент умеет считать. */
function fieldValue(task: Task, field: string, context: Context): string | boolean {
  if (field === 'deal.stage') return (task.dealId && context.dealStages[task.dealId]) || ''
  if (field === 'owner') return task.ownerId
  if (field === 'type') return task.typeId
  if (field === 'done') return task.doneAt !== null
  throw new Error(`подставной клиент экрана задач не считает поле ${field}`)
}

function conditionMatches(task: Task, node: FilterNode, context: Context): boolean {
  if (isFilterGroup(node)) {
    const { op, items } = groupParts(node)
    const results = items.map((item) => conditionMatches(task, item, context))
    return op === 'and' ? results.every(Boolean) : results.some(Boolean)
  }
  const actual = fieldValue(task, node.field, context)
  const me = (value: unknown) => (value === 'me' ? context.me : value)
  const list = Array.isArray(node.value) ? node.value.map(me) : []
  switch (node.op) {
    case 'eq':
      return actual === me(node.value)
    case 'neq':
      return actual !== me(node.value)
    case 'in':
      return list.includes(actual)
    case 'not_in':
      return !list.includes(actual)
    case 'in_team':
      return (context.teams[String(node.value)] ?? []).includes(String(actual))
    default:
      throw new Error(`подставной клиент экрана задач не считает оператор ${node.op}`)
  }
}

function matches(task: Task, query: TasksScreenQuery, today: string, context: Context): boolean {
  // `done` — как его шлёт настоящий клиент (screenQueryParams); нет параметра — как API
  // (apps/api/src/tasks/list.ts, тикет crm-filters/39): все задачи, и с `filter_id`, и без него.
  const done = screenQueryParams(query).get('done') ?? 'all'
  if (done === 'false' && task.doneAt !== null) return false
  if (done === 'true' && task.doneAt === null) return false
  if (query.owners && query.owners.length > 0 && !query.owners.includes(task.ownerId)) {
    return false
  }
  if (query.filter && !conditionMatches(task, query.filter, context)) return false
  if (query.types.length > 0 && !query.types.includes(task.typeId)) return false
  const range = periodRange(query, today)
  if (task.startDate === null || task.endDate === null) {
    // Задачи без даты нет ни в одном периоде, и просроченной она не бывает.
    return !query.from && !query.to && !range && !query.overdue
  }
  if (query.period === 'undated') return false
  if (query.from && task.endDate < query.from) return false
  if (query.to && task.startDate > query.to) return false
  if (range && (task.endDate < range[0] || task.startDate > range[1])) return false
  // Просрочена: открыта и день конца прошёл (время подставной клиент не сравнивает).
  if (query.overdue && !overdue(task, today)) return false
  return true
}

/** Просрочена: открыта и день конца раньше `today` (время подставной клиент не сравнивает). */
const overdue = (task: Task, today: string) =>
  task.doneAt === null && task.endDate !== null && task.endDate < today

/** Начало задачи для порядка списка: без даты — после всех дат, как в API. */
const startKey = (task: Task) => `${task.startDate ?? '9999-99-99'}${task.startTime ?? ''}`

export function fakeTasksScreenApi(
  tasks: FakeTasksApi,
  today: string,
  options: FakeTasksScreenOptions = {},
): FakeTasksScreenApi {
  const context: Context = {
    me: options.me ?? '',
    teams: options.teams ?? {},
    dealStages: options.dealStages ?? {},
  }
  const menu = options.menu ?? fakeFilterMenuApi()
  const api: FakeTasksScreenApi = {
    denied: new Set(),
    calls: { list: [], bulk: [], saveColumns: [] },
    savedColumns: null,
    failColumnSaves: null,
    menu,
    permissions: fullPermissions(),
    async list(_projectId, query) {
      api.calls.list.push(structuredClone(query))
      let saved: FilterGroup | null = null
      if (query.filterId !== undefined) {
        const found = menu.saved.find((f) => f.id === query.filterId && f.type === 'tasks')
        if (!found) throw new BulkTasksError(404, 'FILTER_NOT_FOUND', null, [])
        saved = found.conditions
      }
      const found = tasks.tasks
        .filter(
          (task) =>
            matches(task, query, today, context) &&
            (saved === null || conditionMatches(task, saved, context)),
        )
        .sort((a, b) => startKey(a).localeCompare(startKey(b)))
      const rows: TaskListRow[] = found.map((task) => {
        // Как API: запись, которой нет у подставного клиента, — вне доступа (null).
        const nameOf = (records: readonly { id: string; name: string }[], id: string | null) =>
          records.find((record) => record.id === id)?.name ?? null
        const contact = task.contactIds
          .map((id) => options.contacts?.[id])
          .find((found) => Boolean(found?.phone || found?.email))
        return {
          ...structuredClone(task),
          contactPhone: contact?.phone ?? null,
          contactEmail: contact?.email ?? null,
          overdue: overdue(task, today),
          names: {
            deal: nameOf(tasks.deals, task.dealId),
            organization: nameOf(tasks.organizations, task.organizationId),
            contacts: task.contactIds.map((id) => nameOf(tasks.contacts, id)),
          },
        }
      })
      return { tasks: rows, truncated: false }
    },
    async filterOwners() {
      return structuredClone(tasks.taskOwners)
    },
    async bulk(_projectId, request) {
      api.calls.bulk.push(structuredClone(request))
      if (request.ids.length > MAX_BULK_TASKS) {
        throw new BulkTasksError(400, 'INVALID_TASK', 'ids', [])
      }
      const denied = request.ids.filter(
        (id) => api.denied.has(id) || !tasks.tasks.some((t) => t.id === id),
      )
      if (denied.length > 0) throw new BulkTasksError(403, 'PERMISSION_DENIED', null, denied)
      const changed: string[] = []
      for (const task of tasks.tasks) {
        if (!request.ids.includes(task.id)) continue
        if (request.action === 'complete' && task.doneAt === null) {
          task.doneAt = '2026-12-04T10:00:00.000Z'
          changed.push(task.id)
        }
        if (request.action === 'assign' && task.ownerId !== request.ownerId) {
          task.ownerId = request.ownerId
          changed.push(task.id)
        }
      }
      return { changed }
    },
    async pipelines() {
      return structuredClone(options.pipelines ?? [])
    },
    async access() {
      return {
        userId: context.me,
        teamId: null,
        teams: [],
        isAdmin: false,
        permissions: structuredClone(api.permissions),
      }
    },
    async columns() {
      return api.savedColumns === null ? null : [...api.savedColumns]
    },
    async saveColumns(_projectId, columns) {
      api.calls.saveColumns.push(columns === null ? null : [...columns])
      // Ключи проверяются, как на сервере (apps/api/src/view-settings/routes.ts, parseColumns):
      // колонки TASK_COLUMNS без повторов, от 1 до 100; иначе — 400 с путём неверной части.
      if (columns !== null) {
        if (columns.length === 0 || columns.length > 100) {
          throw new BulkTasksError(400, 'INVALID_VIEW_SETTING', 'columns', [])
        }
        const known: readonly string[] = TASK_COLUMNS
        const bad = columns.findIndex(
          (key, i) => !known.includes(key) || columns.indexOf(key) !== i,
        )
        if (bad !== -1) {
          throw new BulkTasksError(400, 'INVALID_VIEW_SETTING', `columns.${bad}`, [])
        }
      }
      if (api.failColumnSaves) throw api.failColumnSaves
      api.savedColumns = columns === null ? null : [...columns]
      return columns === null ? null : [...columns]
    },
  }
  return api
}
