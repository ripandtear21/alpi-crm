import type { FakeTasksApi } from '../../components/task-form/fake-tasks-api.ts'
import type { Task } from '../../components/task-form/tasks-api.ts'
import {
  type BulkTaskRequest,
  BulkTasksError,
  MAX_BULK_TASKS,
  type TasksScreenApi,
  type TasksScreenQuery,
} from './tasks-screen-api.ts'

// Подставной клиент экрана «Задачі» для тестов: те же задачи в памяти, что у подставного общего
// клиента (fakeTasksApi), — «виконано» одной задачи из строки и массовые действия меняют одно и
// то же. «Сегодня» — фиксированная дата `today` (YYYY-MM-DD), как её считает API в часовом поясе
// проекта; неделя — с понедельника. `denied` — задачи вне охвата записи: массовое действие с
// ними отвечает 403 со списком, как API. `calls` — запросы клиента.

export interface FakeTasksScreenApi extends TasksScreenApi {
  denied: Set<string>
  calls: { list: TasksScreenQuery[]; bulk: BulkTaskRequest[] }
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

function matches(task: Task, query: TasksScreenQuery, today: string): boolean {
  if (!query.withDone && task.doneAt !== null) return false
  if (query.owners.length > 0 && !query.owners.includes(task.ownerId)) return false
  if (query.types.length > 0 && !query.types.includes(task.typeId)) return false
  if (query.from && task.endDate < query.from) return false
  if (query.to && task.startDate > query.to) return false
  const range = periodRange(query, today)
  if (range && (task.endDate < range[0] || task.startDate > range[1])) return false
  // Просрочена: открыта и день конца прошёл (время подставной клиент не сравнивает).
  if (query.overdue && (task.doneAt !== null || task.endDate >= today)) return false
  return true
}

export function fakeTasksScreenApi(tasks: FakeTasksApi, today: string): FakeTasksScreenApi {
  const api: FakeTasksScreenApi = {
    denied: new Set(),
    calls: { list: [], bulk: [] },
    async list(_projectId, query) {
      api.calls.list.push(structuredClone(query))
      const found = tasks.tasks
        .filter((task) => matches(task, query, today))
        .sort((a, b) =>
          `${a.startDate}${a.startTime ?? ''}`.localeCompare(`${b.startDate}${b.startTime ?? ''}`),
        )
      return { tasks: structuredClone(found), truncated: false }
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
  }
  return api
}
