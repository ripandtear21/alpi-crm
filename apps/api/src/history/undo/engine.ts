import type { Database } from '@alpi/db'
import type { UndoCounts, UndoErrorCode } from '@alpi/shared'
import type { Transaction } from 'kysely'
import type { BulkJobMessage } from '../../bulk/runner.ts'
import type { UndoTarget } from '../operation.ts'
import type { UndoRegistry } from './registry.ts'

// Движок отката операций истории (тикет crm-history/03; .scratch/crm-history/spec.md, «Как идёт
// откат», «Права»; ADR 0003, 0006). Получает, что откатить (операцию или ключ и период) и кто
// откатывает; отдаёт предпросмотр или запускает откат фоновой задачей исполнителя массовых
// операций (действие `history.undo`, action.ts). Маршруты — тикеты 04 и 05.

/** Что откатить и кто откатывает. */
export interface UndoRequest {
  /** Кто откатывает (`user.id`, по сессии). */
  actorId: string
  target: UndoTarget
}

/** Отказ запуска или предпросмотра: статус ответа и код RFC 9457. */
export interface UndoFailure {
  ok: false
  status: 400 | 403 | 404 | 409
  code: UndoErrorCode
}

export type UndoResult<T> = { ok: true; value: T } | UndoFailure

/** Откат запущен: id отката (операция `undo`) и его фоновой задачи; числа предпросмотра. */
export interface UndoStarted {
  undoId: string
  bulkJobId: string
  preview: UndoCounts
}

/** Ставит фоновую задачу в очередь в той же транзакции (как `enqueue` маршрутов массовых операций). */
export type EnqueueUndo = (trx: Transaction<Database>, message: BulkJobMessage) => Promise<void>

/**
 * Предпросмотр: тот же расчёт, что у отката, без записи — сколько записей и полей вернётся и
 * сколько пропущено по каждой причине. `trx` — транзакция проекта; после вызова она только на
 * чтение (SET TRANSACTION READ ONLY): предпросмотр ничего не пишет.
 */
export async function previewUndo(
  _trx: Transaction<Database>,
  _registry: UndoRegistry,
  _request: UndoRequest,
): Promise<UndoResult<UndoCounts>> {
  throw new Error('not implemented')
}

/**
 * Запуск отката в транзакции проекта: проверки (404, 403, 409), строка операции отката,
 * `undone_by` у откатываемых операций, фоновая задача `history.undo` с id отката в `params`,
 * запись `history.undo_started` в журнал опасных действий.
 */
export async function startUndo(
  _trx: Transaction<Database>,
  _registry: UndoRegistry,
  _request: UndoRequest,
  _enqueue: EnqueueUndo,
): Promise<UndoResult<UndoStarted>> {
  throw new Error('not implemented')
}
