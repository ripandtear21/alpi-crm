import type { TaskBusy, TaskPriority, TaskResult } from '@alpi/shared'
import { OpenAPIHono } from '@hono/zod-openapi'
import { refusalHook } from '../contacts/http.ts'
import { type PermissionsEnv, requirePermission } from '../middleware/permissions.ts'
import {
  completeTaskRoute,
  createTaskRoute,
  deleteTaskRoute,
  getTaskRoute,
  listTasksRoute,
  patchTaskRoute,
  reopenTaskRoute,
  taskOwnersRoute,
} from './openapi.ts'

// Задачи проекта (тикет crm-tasks/04; .scratch/crm-tasks/spec.md, «API и события», «Права»):
// маршруты `/v1/tasks` — и сессией, и ключом API. Интерфейс для раннего обзора; тела — дальше.

/** Задача в ответах API. */
export interface TaskView {
  id: string
  typeId: string
  subject: string
  startDate: string
  startTime: string | null
  endDate: string
  endTime: string | null
  priority: TaskPriority | null
  busy: TaskBusy
  note: string | null
  ownerId: string
  dealId: string | null
  organizationId: string | null
  contactIds: string[]
  doneAt: string | null
  doneBy: string | null
  result: TaskResult | null
  createdBy: string | null
  createdByApiKeyId: string | null
  createdAt: string
  updatedAt: string
}

/** Участник в ответе `GET /v1/tasks/owners`. */
export interface TaskOwner {
  id: string
  name: string
}

/** Коды отказов API задач. */
export type TasksErrorCode =
  /** Тело или строка запроса не той формы: `details.path` — какое поле. */
  | 'INVALID_TASK'
  | 'TASK_NOT_FOUND'
  /** Вне охвата записи задач, сделка вне охвата сделок: `details.path` — какое поле. */
  | 'PERMISSION_DENIED'
  | 'TASK_TYPE_NOT_FOUND'
  /** Архивный тип не ставится новой задаче и при смене типа. */
  | 'TASK_TYPE_ARCHIVED'
  /** Ответственный — не действующий участник проекта. */
  | 'OWNER_NOT_MEMBER'
  | 'ORGANIZATION_NOT_FOUND'
  /** Человека нет в проекте или он в корзине: `details.contactId`. */
  | 'CONTACT_NOT_FOUND'
  | 'NOT_IN_TRASH'

const notImplemented = (): never => {
  throw new Error('не реализовано')
}

/** Маршруты задач: `/v1/tasks`. Порядок регистрации — порядок разбора: `owners` — до `/:id`. */
export function tasksRoutes() {
  const app = new OpenAPIHono<PermissionsEnv>()
  const hook = refusalHook('INVALID_TASK')
  app.openapi(listTasksRoute, notImplemented, hook)
  app.openapi(taskOwnersRoute, notImplemented, hook)
  app.openapi(getTaskRoute, notImplemented, hook)
  app.openapi(createTaskRoute, notImplemented, hook)
  app.openapi(patchTaskRoute, notImplemented, hook)
  app.openapi(deleteTaskRoute, notImplemented, hook)
  app.openapi(completeTaskRoute, notImplemented, hook)
  app.openapi(reopenTaskRoute, notImplemented, hook)
  // Корзина «Кошик» (только сессия): восстановить и удалить окончательно.
  app.post('/:id/restore', requirePermission('trash', 'edit'), notImplemented)
  app.delete('/:id/permanent', requirePermission('trash', 'delete'), notImplemented)
  return app
}
