import { can, isListValueCode } from '@alpi/shared'
import { sql } from 'kysely'
import { emitTaskEvent } from '../../events/task-events.ts'
import { isoOrNull } from '../../pipelines/directory.ts'
import { taskWritePredicate } from '../../tasks/scope.ts'
import { taskContextOf } from '../../tasks/store.ts'
import { trashTask } from '../../tasks/tasks.ts'
import { columnFieldsPart, ownerRefusals, refuseField } from '../key-undo/fields.ts'
import { actionFor, refused } from '../undo/records.ts'
import type { UndoHandlerPart } from '../undo/registry.ts'

// Отмена передачи записей участника (тикет crm-build/28, members/transfer-records.ts): прежний
// ответственный контактов и отдельных задач. Сделки с их задачами возвращает deal-fields.ts,
// организации — та же часть, что у отмены изменений ключа (key-undo/fields.ts). Здесь же — отмена
// массовых действий с задачами (тикет crm-tasks/17, tasks/bulk.ts): срок, «виконано», ответственный.
//
// - Правила общие с остальными сверяемыми полями: кто-то потом сменил ответственного сам — его
//   правка остаётся. Отключённому запись возвращается тоже (members/active-member.ts,
//   lockActiveMember, allowDisabled).
// - Задача, выполненная после передачи, остаётся у нового ответственного: TASK_DONE, как у задач
//   сделки. Передали уже выполненную — возвращается.
// - Срок (начало и конец с временем) — одна группа, «виконано» с результатом — другая: правка любого
//   поля группы после операции — конфликт всей группы, остальное возвращается, как у полей сделки.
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
  async trash(trx, id, ctx) {
    refused(await trashTask(taskContextOf(trx, ctx), id))
  },
}

/** Столбец текстом, как в tasks/store.ts: драйвер сдвинул бы дату часовым поясом процесса. */
const asText = (column: string, format: string, pattern: RegExp) => ({
  column,
  select: sql`to_char(${sql.ref(column)}, ${format})`,
  // Год не проверяется: у задачи мог стоять срок старше границ (crm-pipedrive-look/87).
  valid: (value: unknown) => value === null || (typeof value === 'string' && pattern.test(value)),
})
const dateField = (column: string) => asText(column, 'YYYY-MM-DD', /^\d{4}-\d{2}-\d{2}$/)
const timeField = (column: string) => asText(column, 'HH24:MI', /^\d{2}:\d{2}$/)

const TASK_FIELDS_UNDO_PART = columnFieldsPart({
  entityType: 'task',
  fields: {
    ownerId: { column: 'owner_id', valid: (value) => typeof value === 'string' },
    startDate: dateField('start_date'),
    startTime: timeField('start_time'),
    endDate: dateField('end_date'),
    endTime: timeField('end_time'),
    // Операция только отмечала выполненной: прежде отметки и её автора не было. Результат ключ мог
    // сменить и у выполненной: прежний возвращается (тикет crm-tasks/19).
    doneAt: {
      column: 'done_at',
      read: isoOrNull,
      valid: (value) => value === null,
      alongside: sql`done_by = null`,
    },
    result: { column: 'result', valid: (value) => value === null || isListValueCode(value) },
  },
  bulkLinked: [
    ['startDate', 'startTime', 'endDate', 'endTime'],
    ['doneAt', 'result'],
  ],
  async refusals(trx, records, _ctx, operationIds, { lock }) {
    const refusals = await ownerRefusals(trx, records, lock)
    // Когда выполнили — по времени строки истории: done_at — начало транзакции, и у «виконано»,
    // которое ждало порцию передачи, оно раньше её. Без строки истории (синхронизация) — done_at.
    const { rows } = await sql<{ id: string }>`
      select t.id from task t
      join change_log c on c.project_id = t.project_id and c.entity_type = 'task'
        and c.entity_id = t.id and c.field = 'ownerId'
        and c.operation_id = any(${[...operationIds]}::uuid[])
      where t.id = any(${records.map((record) => record.id)}::uuid[])
        and t.done_at is not null
        and greatest(t.done_at, (
          select max(coalesce(d.recorded_at, d.occurred_at)) from change_log d
          where d.project_id = t.project_id and d.entity_type = 'task' and d.entity_id = t.id
            and d.field = 'doneAt'
        )) >= coalesce(c.recorded_at, c.occurred_at)
    `.execute(trx)
    for (const { id } of rows) refuseField(refusals, id, 'ownerId', 'TASK_DONE')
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
  TASK_FIELDS_UNDO_PART,
]
