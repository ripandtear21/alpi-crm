import { z } from '@hono/zod-openapi'
import { sql } from 'kysely'
import { isConcurrencyFailure } from '../bulk/registry.ts'
import { diffFields, recordChanges } from '../change-log/record.ts'
import { ok, refuse, UUID } from '../contacts/http.ts'
import { emitTaskEvent } from '../events/task-events.ts'
import { notifyTaskAssignment } from '../notifications/notifications.ts'
import { inSavepoint } from '../roles/roles.ts'
import { taskWritePredicate } from './scope.ts'
import {
  checkTaskOwner,
  lockDealsOfTasks,
  type Result,
  selectTasks,
  TASK_LOGGED_FIELDS,
  type TaskContext,
  type TaskRow,
  taskView,
  withCurrentPeople,
} from './store.ts'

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
// - «Передати»: новый ответственный — любой действующий участник проекта, как одиночная передача
//   (checkTaskOwner, тикет crm-tasks/14: 422 OWNER_NOT_MEMBER); охват записи решает только, какие
//   выбранные задачи можно передать (список отказа выше); ему — одно уведомление «вам
//   передали N задач» (notifyTaskAssignment), где N — число реально переданных; себе — ничего.
// - Взаимная блокировка с чужой транзакцией — ещё одна попытка целиком, а не 500 (тикет
//   crm-build/25), как у смены ответственного сделки (deals/deals.ts, retryDeadlock).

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

/**
 * Выбранные задачи, которые можно менять, — заблокированные до конца транзакции (по порядку id:
 * два встречных массовых действия не ждут друг друга по кругу). Чужие строки не читаются и не
 * блокируются: охват — в самом запросе. `completing` — «виконано»: сначала сделки этих задач.
 */
async function writableTasks(
  ctx: TaskContext,
  ids: readonly string[],
  completing: boolean,
): Promise<TaskRow[]> {
  const valid = ids.filter((id) => UUID.test(id))
  if (valid.length === 0) return []
  if (completing) await lockDealsOfTasks(ctx, valid)
  const rows = (await selectTasks(ctx.db)
    .where('task.id', 'in', valid)
    .where('task.project_id', '=', ctx.projectId)
    .where('task.deleted_at', 'is', null)
    .where(taskWritePredicate(ctx))
    .orderBy('task.id')
    .forUpdate()
    .execute()) as TaskRow[]
  return withCurrentPeople(ctx, rows)
}

/** Выполняет массовое действие транзакцией запроса `ctx.db`; после взаимной блокировки — ещё раз. */
export async function bulkTasks(
  ctx: TaskContext,
  input: BulkTasksInput,
): Promise<Result<BulkTasksResponse>> {
  try {
    return await inSavepoint(ctx.db, () => changeTasks(ctx, input))
  } catch (error) {
    if (!isConcurrencyFailure(error)) throw error
    return changeTasks(ctx, input)
  }
}

async function changeTasks(
  ctx: TaskContext,
  input: BulkTasksInput,
): Promise<Result<BulkTasksResponse>> {
  // id — строчными, как их отдаёт база; повторы — одна задача.
  const ids = [...new Set(input.ids.map((id) => id.toLowerCase()))]
  const rows = await writableTasks(ctx, ids, input.action === 'complete')
  const found = new Set(rows.map((row) => row.id))
  const denied = ids.filter((id) => !found.has(id))
  if (denied.length > 0) return refuse(403, 'PERMISSION_DENIED', { ids: denied })

  let targets: TaskRow[]
  if (input.action === 'assign') {
    const owner = await checkTaskOwner(ctx, input.ownerId)
    if (!owner.ok) return owner
    targets = rows.filter((row) => row.owner_id !== input.ownerId)
  } else {
    targets = rows.filter((row) => row.done_at === null)
  }
  const changed = targets.map((row) => row.id)
  if (changed.length === 0) return ok({ changed })

  await ctx.db
    .updateTable('task')
    .set(
      input.action === 'assign'
        ? { owner_id: input.ownerId, updated_at: sql`now()` }
        : { done_at: sql`now()`, done_by: ctx.actorId, result: null, updated_at: sql`now()` },
    )
    .where('id', 'in', changed)
    .where('project_id', '=', ctx.projectId)
    .execute()

  const after = new Map(
    ((await selectTasks(ctx.db).where('task.id', 'in', changed).execute()) as TaskRow[]).map(
      (row) => [row.id, row],
    ),
  )
  for (const before of targets) {
    const row = after.get(before.id)
    if (!row) throw new Error(`задача ${before.id} пропала в своей же транзакции`)
    await recordChanges(
      ctx,
      { type: 'task', id: row.id },
      diffFields(taskView(before), taskView(row), TASK_LOGGED_FIELDS),
    )
    await emitTaskEvent(ctx, input.action === 'assign' ? 'updated' : 'completed', row)
  }
  if (input.action === 'assign') {
    await notifyTaskAssignment(ctx.db, {
      projectId: ctx.projectId,
      recipientId: input.ownerId,
      taskIds: changed,
      actorId: ctx.actorId,
      actorApiKeyId: ctx.actorApiKeyId,
    })
  }
  return ok({ changed })
}
