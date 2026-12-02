import type { Database } from '@alpi/db'
import type { EventFacts, UndoCounts } from '@alpi/shared'
import type { Kysely, Transaction } from 'kysely'
import type { BulkJobInfo } from '../../bulk/registry.ts'

// Событие «операция откачена» (тикет crm-history/06; .scratch/crm-history/spec.md, «API и
// события»; ADR 0004 — тонкое тело): одно в конце отката, той же транзакцией, что последняя
// порция и закрытие операции отката (`finish` действия `history.undo`, action.ts). Остановленный
// целиком откат (`failBulkJob`) `finish` не зовёт — события нет. Изменения отката приходят
// обычными событиями с полем `reason` (events/emit.ts).

/**
 * Факты `operation.undone` отката `undoId` с итогом `counts`: что откатили (операция, ключ и
 * период), вид и сколько записей вернулось и пропущено.
 */
export async function undoneFacts(
  _db: Kysely<Database>,
  _undoId: string,
  _counts: UndoCounts,
): Promise<EventFacts<'operation.undone'>> {
  throw new Error('undoneFacts: не сделано (тикет crm-history/06)')
}

/**
 * Пишет `operation.undone` отката задачи `job` транзакцией `trx` от имени откатывающего
 * (инициатор задачи).
 */
export async function emitOperationUndone(
  _trx: Transaction<Database>,
  _job: BulkJobInfo,
  _counts: UndoCounts,
): Promise<void> {
  throw new Error('emitOperationUndone: не сделано (тикет crm-history/06)')
}
