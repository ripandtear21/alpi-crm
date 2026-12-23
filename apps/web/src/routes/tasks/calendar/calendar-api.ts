import type { ProjectAccess } from '@alpi/shared'
import { projectHeaders } from '../../../components/project-switcher/projects-api.ts'
import { TasksApiError } from '../../../components/task-form/tasks-api.ts'
import {
  type CalendarTasksApi,
  createTasksScreenApi,
  type TasksScreenApi,
} from '../tasks-screen-api.ts'

// Запросы календаря «Задачі» (тикет crm-tasks/10): задачи периода и участники для фильтра — те
// же, что у списка (`GET /v1/tasks?from&to`, `GET /v1/tasks/owners?for=filter`, тикет 09), и
// права пользователя (`GET /project/access`): без «задачі: змінювати» перетаскивания нет.
// Перенос задачи — `PATCH /v1/tasks/:id` общего клиента задач (components/task-form/tasks-api.ts)
// из контекста, как у формы; кого роль может менять — его же `owners` (`for=write`).

export interface TaskCalendarApi extends Pick<TasksScreenApi, 'filterOwners'> {
  /** Задачи отбора, без названий связей (`include=names` просит только экран списка). */
  list: CalendarTasksApi['listForCalendar']
  /** Права пользователя в проекте. */
  access(projectId: string): Promise<ProjectAccess>
}

export function createTaskCalendarApi(
  fetchImpl: typeof fetch = (...args) => fetch(...args),
): TaskCalendarApi {
  const screen = createTasksScreenApi(fetchImpl)
  return {
    list: (projectId, query) => screen.listForCalendar(projectId, query),
    filterOwners: (projectId) => screen.filterOwners(projectId),
    async access(projectId) {
      const res = await fetchImpl('/api/project/access', {
        headers: projectHeaders(projectId),
        credentials: 'same-origin',
      })
      if (!res.ok) {
        const payload = (await res.json().catch(() => null)) as { code?: unknown } | null
        throw new TasksApiError(res.status, typeof payload?.code === 'string' ? payload.code : '')
      }
      return (await res.json()) as ProjectAccess
    },
  }
}
