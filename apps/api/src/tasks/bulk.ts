import { z } from '@hono/zod-openapi'
import type { Result, TaskContext } from './store.ts'

// Массовые «виконано» и «передати» экрана «Задачі» (тикет crm-tasks/09; .scratch/crm-tasks/spec.md,
// «Решено без владельца — подтвердить», «Массовые „виконано“ и „передати“»): `POST /v1/tasks/bulk`.
//
// - Только сессией (без apiKeyRoute): ключ API получает 403 API_KEY_NOT_ALLOWED. Право —
//   «задачи: изменять» (requirePermission маршрута, tasks.ts).
// - Синхронно, до MAX_BULK_TASKS задач, одной транзакцией запроса, без фоновой операции и без
//   отката (в эпик crm-history задачи не входят).
// - Все или ничего: хотя бы одна выбранная задача не в охвате записи — 403 PERMISSION_DENIED со
//   списком таких id в `details.ids`, и не меняется ни одна. Несуществующая, в корзине, из
//   другого проекта и вне охвата чтения попадают в тот же список: ответ не выдаёт, есть ли задача.
// - Все проверки — до первой записи: ответ 4xx фиксирует транзакцию запроса.
// - История и события — по каждой изменённой задаче, как у одиночных изменений (tasks.ts):
//   «виконано» — doneAt и task.completed; «передати» — ownerId и task.updated. Уже выполненная
//   задача и задача, у которой ответственный уже тот же, не меняются и ничего не пишут.
// - «Передати»: новый ответственный — в охвате записи задач и действующий участник; ему — одно
//   уведомление «вам передали N задач» (notifyTaskAssignment), себе — ничего.

/** Наибольшее число задач в одном массовом действии. */
export const MAX_BULK_TASKS = 500

export const BULK_TASK_ACTIONS = ['complete', 'assign'] as const
export type BulkTaskAction = (typeof BULK_TASK_ACTIONS)[number]

const Ids = z.array(z.string().min(1).max(100)).min(1).max(MAX_BULK_TASKS)

/** Тело `POST /v1/tasks/bulk`; ошибка схемы — 400 INVALID_TASK с `details.path`. */
export const BulkTasksBodySchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('complete'), ids: Ids }),
  z.strictObject({ action: z.literal('assign'), ids: Ids, ownerId: z.string().min(1).max(100) }),
])

export type BulkTasksInput = z.infer<typeof BulkTasksBodySchema>

/** Ответ: id задач, которые действие изменило (уже выполненные и уже свои — не входят). */
export interface BulkTasksResponse {
  changed: string[]
}

/** Выполняет массовое действие транзакцией запроса `ctx.db`. */
export async function bulkTasks(
  _ctx: TaskContext,
  _input: BulkTasksInput,
): Promise<Result<BulkTasksResponse>> {
  throw new Error('not implemented')
}
