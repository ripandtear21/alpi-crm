import type { Database } from '@alpi/db'
import type { UndoCounts } from '@alpi/shared'
import type { Kysely, Transaction } from 'kysely'
import type { EnqueueUndo, UndoResult, UndoStarted } from '../undo/engine.ts'
import type { UndoRegistry } from '../undo/registry.ts'
import type { PlannedItem } from '../undo/report.ts'

// Откат изменений ключа API за период (тикет crm-history/05; .scratch/crm-history/spec.md, «Откат
// изменений ключа за период»; пункты 1б, 2, 11, 12, 13 решений владельца). Администратор
// выбирает ключ API и период «з — по»: откатываются все операции `api_key_request` этого ключа
// с началом в периоде. Выбор операций, поля, конфликты, права и созданное — движок отката
// (history/undo/engine.ts, цель `{ apiKeyId, from, to }`); обработчики заметок, файлов, строк
// товаров и правки человеком у созданной сделки — parts.ts. Здесь — раздел слияний отчёта и
// обёртка предпросмотра и запуска для маршрутов ключей (api-keys/routes.ts).
//
// Слияния, сделанные ключом за период, откат не разъединяет (пункт 12): в отчёте они — строки с
// видом записи `merge` (id — слияние, `merge_record.id`, для «Скасувати об'єднання» —
// POST /v1/merges/:id/undo), причиной MERGED и оставшейся записью в `mergedIntoId`.

/** Вид записи строки отчёта о слиянии ключа: отдельный раздел отчёта. */
export const MERGE_ENTITY = 'merge'

/** Откат ключа `apiKeyId` за период `from` — `to` от имени `actorId` (по сессии). */
export interface KeyUndoRequest {
  actorId: string
  apiKeyId: string
  from: Date
  to: Date
  /** Адрес клиента для журнала опасных действий. */
  ip?: string | null
}

/**
 * Операции ключа `apiKeyId` с началом в периоде, которые откатит запуск сейчас: закончены, не
 * откачены, срок отката не прошёл (те же условия, что у движка, engine.ts, resolveTarget).
 */
export async function periodOperations(
  _db: Kysely<Database>,
  _apiKeyId: string,
  _from: Date,
  _to: Date,
): Promise<string[]> {
  throw new Error('not implemented')
}

/**
 * Раздел слияний: слияния верхнего уровня (без `parent_id`), которые сделали операции
 * `operationIds`, — строки отчёта вида MERGE_ENTITY. Слияние сделано операцией, если её строка
 * истории `mergedIntoId` слитой записи записана в той же транзакции, что слияние.
 */
export async function keyMerges(
  _db: Kysely<Database>,
  _operationIds: readonly string[],
): Promise<PlannedItem[]> {
  throw new Error('not implemented')
}

/**
 * Предпросмотр отката ключа за период: числа движка и раздел слияний. `trx` после вызова — только
 * на чтение (как previewUndo): вызывающий оборачивает его в точку сохранения.
 */
export async function previewKeyUndo(
  _trx: Transaction<Database>,
  _registry: UndoRegistry,
  _request: KeyUndoRequest,
): Promise<UndoResult<UndoCounts>> {
  throw new Error('not implemented')
}

/**
 * Запуск отката ключа за период: движок (проверки, операция отката, фоновая задача) и строки
 * раздела слияний в отчёт отката той же транзакцией; `preview` — с разделом слияний.
 */
export async function startKeyUndo(
  _trx: Transaction<Database>,
  _registry: UndoRegistry,
  _request: KeyUndoRequest,
  _enqueue: EnqueueUndo,
): Promise<UndoResult<UndoStarted>> {
  throw new Error('not implemented')
}
