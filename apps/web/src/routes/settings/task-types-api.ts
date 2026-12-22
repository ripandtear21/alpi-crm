import type { ProjectAccess, TaskTypeIcon } from '@alpi/shared'
import { projectHeaders } from '../../components/project-switcher/projects-api.ts'
import { projectAccess, RolesApiError } from './roles-api.ts'

// Запросы типов задач к API (apps/api/src/task-types/task-types.ts, тикет crm-tasks/02):
// `/api/v1/task-types`, все — в контексте проекта. Отказ — RolesApiError с кодом ответа, как у
// остальных экранов настроек.

/** Тип задачи — как его отдаёт API. */
export interface TaskTypeSummary {
  id: string
  name: string
  icon: TaskTypeIcon
  /** Порядок в списке: 1, 2, 3… */
  position: number
  archivedAt: string | null
}

export interface TaskTypeInput {
  name: string
  icon: TaskTypeIcon
}

/** Изменение типа: название, значок, архив или возврат. */
export interface TaskTypeChange {
  name?: string
  icon?: TaskTypeIcon
  archived?: boolean
}

export interface TaskTypesApi {
  /** Свои права в проекте: по ним экран показывает кнопки (section-rights.tsx). */
  access(projectId: string): Promise<ProjectAccess>
  /** Все типы проекта по порядку, вместе с архивными. */
  list(projectId: string): Promise<TaskTypeSummary[]>
  create(projectId: string, input: TaskTypeInput): Promise<TaskTypeSummary>
  update(projectId: string, typeId: string, change: TaskTypeChange): Promise<TaskTypeSummary>
  /** Новый порядок всех типов проекта (с архивными). */
  reorder(projectId: string, ids: string[]): Promise<TaskTypeSummary[]>
}

export function createTaskTypesApi(
  fetchImpl: typeof fetch = (...args) => fetch(...args),
): TaskTypesApi {
  async function send<T>(
    projectId: string,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T> {
    const headers = projectHeaders(projectId)
    if (body !== undefined) headers.set('content-type', 'application/json')
    const res = await fetchImpl(`/api/v1/task-types${path}`, {
      method,
      headers,
      credentials: 'same-origin',
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    if (!res.ok) {
      const payload = (await res.json().catch(() => null)) as { code?: unknown } | null
      throw new RolesApiError(res.status, typeof payload?.code === 'string' ? payload.code : '')
    }
    return (await res.json()) as T
  }

  return {
    access: projectAccess(fetchImpl),
    list: (projectId) => send(projectId, 'GET', '?archived=true'),
    create: (projectId, input) => send(projectId, 'POST', '', input),
    update: (projectId, typeId, change) => send(projectId, 'PATCH', `/${typeId}`, change),
    reorder: (projectId, ids) => send(projectId, 'PUT', '/order', { ids }),
  }
}
