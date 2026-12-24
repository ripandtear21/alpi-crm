import type { Database } from '@alpi/db'
import type { EventFacts, UndoCounts } from '@alpi/shared'
import type { Kysely, Transaction } from 'kysely'
import type { BulkJobInfo } from '../../bulk/registry.ts'
import { emitEvent } from '../../events/emit.ts'
import { emitRecordEvents } from '../../events/record-events.ts'

// Событие «операция откачена» (тикет crm-history/06; .scratch/crm-history/spec.md, «API и
// события»; ADR 0004 — тонкое тело): одно в конце отката, той же транзакцией, что последняя
// порция и закрытие операции отката (`finish` действия `history.undo`, action.ts). Остановленный
// целиком откат (`failBulkJob`) `finish` не зовёт — события нет. Изменения отката приходят
// обычными событиями с полем `reason` (events/emit.ts).

const iso = (value: Date | string | null) => (value === null ? null : new Date(value).toISOString())

/**
 * Факты `operation.undone` отката `undoId` с итогом `counts`: что откатили (операция; ключ и
 * период), вид (`bulk` — массовая операция, `api_key` — запрос ключа или изменения ключа за
 * период) и сколько записей вернулось и пропущено.
 */
export async function undoneFacts(
  db: Kysely<Database>,
  undoId: string,
  counts: UndoCounts,
): Promise<EventFacts<'operation.undone'>> {
  const undo = await db
    .selectFrom('history_operation')
    .select(['undo_of_id', 'undo_api_key_id', 'undo_from', 'undo_to'])
    .where('id', '=', undoId)
    .where('kind', '=', 'undo')
    .executeTakeFirstOrThrow()
  const numbers = { reverted: counts.records.reverted, skipped: counts.records.skipped }
  if (undo.undo_of_id === null) {
    return {
      undo_id: undoId,
      operation_id: null,
      kind: 'api_key',
      api_key_id: undo.undo_api_key_id,
      period_from: iso(undo.undo_from),
      period_to: iso(undo.undo_to),
      ...numbers,
    }
  }
  const target = await db
    .selectFrom('history_operation')
    .select(['kind', 'api_key_id'])
    .where('id', '=', undo.undo_of_id)
    .executeTakeFirstOrThrow()
  return {
    undo_id: undoId,
    operation_id: undo.undo_of_id,
    kind: target.kind === 'bulk' ? 'bulk' : 'api_key',
    api_key_id: target.api_key_id,
    period_from: null,
    period_to: null,
    ...numbers,
  }
}

/**
 * Пишет `operation.undone` отката задачи `job` с итогом `counts` транзакцией `trx` от имени
 * откатывающего (инициатор задачи) — после событий о возвращённых записях.
 */
export async function emitOperationUndone(
  trx: Transaction<Database>,
  job: BulkJobInfo,
  undoId: string,
  counts: UndoCounts,
): Promise<void> {
  await emitRecordEvents(trx)
  await emitEvent(
    { db: trx, projectId: job.projectId, actorId: job.initiatorId },
    'operation.undone',
    await undoneFacts(trx, undoId, counts),
  )
}
