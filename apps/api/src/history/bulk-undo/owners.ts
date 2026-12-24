import { can } from '@alpi/shared'
import { emitTaskEvent } from '../../events/task-events.ts'
import { taskWritePredicate } from '../../tasks/scope.ts'
import { trashTask } from '../../tasks/tasks.ts'
import { columnFieldsPart, ownerRefusals, refuseField } from '../key-undo/fields.ts'
import { actionFor, refused } from '../undo/records.ts'
import type { UndoHandlerPart } from '../undo/registry.ts'

// Отмена передачи записей участника (тикет crm-build/28, members/transfer-records.ts): прежний
// ответственный контактов и отдельных задач. Сделки с их задачами возвращает deal-fields.ts,
// организации — та же часть, что у отмены изменений ключа (key-undo/fields.ts).
//
// - Правила общие с остальными сверяемыми полями: кто-то потом сменил ответственного сам — его
//   правка остаётся. Отключённому запись возвращается тоже (members/active-member.ts,
//   lockActiveMember, allowDisabled).
// - Выполненная задача остаётся у нового ответственного: TASK_DONE, как у задач сделки.
// - Задачи, которые менял ключ API, по-прежнему не откатываются (`bulkOnly`;
//   .scratch/crm-tasks/spec.md).
// - Задача, которую массовое действие создало сделке (тикет crm-deals/29), уходит в корзину; кто-то
//   её уже правил, выполнил или передал — остаётся (движок, CHANGED_AFTER_CREATE).

const OWNER_FIELD = {
  ownerId: {
    column: 'owner_id',
    valid: (value: unknown) => value === null || typeof value === 'string',
  },
}

/** Владелец контакта. Отдельно от имени: пары дублей от владельца не зависят. */
const CONTACT_OWNER_UNDO_PART = columnFieldsPart({
  entityType: 'contact',
  fields: OWNER_FIELD,
  refusals: (trx, records, _ctx, _operationIds, { lock }) => ownerRefusals(trx, records, lock),
})

/** Состояние задачи, право на неё (изменять или удалять) с охватом изменения и корзина. */
const TASK_UNDO_BASE: UndoHandlerPart = {
  entityType: 'task',
  bulkOnly: true,
  async states(trx, ids, { lock }) {
    if (ids.length === 0) return new Map()
    const query = trx
      .selectFrom('task')
      .select(['id', 'deleted_at'])
      .where('id', 'in', [...ids])
    const rows = await (lock ? query.forUpdate() : query).execute()
    return new Map(
      rows.map((row) => [row.id, { kind: row.deleted_at === null ? 'live' : 'trashed' }]),
    )
  },
  async inScope(trx, ids, { access, viewer }, purpose) {
    const { permissions } = access
    if (ids.length === 0 || !can(permissions, 'tasks', actionFor(purpose))) return new Set()
    const rows = await trx
      .selectFrom('task')
      .select('id')
      .where('id', 'in', [...ids])
      .where(taskWritePredicate({ permissions, viewer }))
      .execute()
    return new Set(rows.map((row) => row.id))
  },
  async trash(trx, id, { projectId, actorId, access, viewer }) {
    const { permissions } = access
    const task = { db: trx, projectId, actorId, actorApiKeyId: null, permissions, viewer }
    refused(await trashTask(task, id))
  },
}

const TASK_OWNER_UNDO_PART = columnFieldsPart({
  entityType: 'task',
  fields: {
    ownerId: { column: 'owner_id', valid: (value) => typeof value === 'string' },
  },
  async refusals(trx, records, _ctx, _operationIds, { lock }) {
    const refusals = await ownerRefusals(trx, records, lock)
    const done = await trx
      .selectFrom('task')
      .select('id')
      .where(
        'id',
        'in',
        records.map((record) => record.id),
      )
      .where('done_at', 'is not', null)
      .execute()
    for (const { id } of done) refuseField(refusals, id, 'ownerId', 'TASK_DONE')
    return refusals
  },
  async written(trx, id, ctx) {
    const task = await trx
      .selectFrom('task')
      .select(['id', 'deal_id', 'owner_id'])
      .where('id', '=', id)
      .executeTakeFirstOrThrow()
    await emitTaskEvent(
      { db: trx, projectId: ctx.projectId, actorId: ctx.actorId },
      'updated',
      task,
    )
  },
})

/** Части реестра отмены передачи записей участника. */
export const MEMBER_TRANSFER_UNDO_PARTS: readonly UndoHandlerPart[] = [
  CONTACT_OWNER_UNDO_PART,
  TASK_UNDO_BASE,
  TASK_OWNER_UNDO_PART,
]
