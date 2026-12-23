import type { Database } from '@alpi/db'
import { sql, type Transaction } from 'kysely'
import type { UndoTarget } from '../operation.ts'
import {
  type EnqueueUndo,
  previewUndo,
  startUndo,
  type UndoOptions,
  type UndoPreviewPlan,
  type UndoRequest,
  type UndoResult,
  type UndoStarted,
} from '../undo/engine.ts'
import type { UndoRegistry } from '../undo/registry.ts'
import { MERGE_SECTION_ENTITY, type PlannedItem } from '../undo/report.ts'

// Откат изменений ключа API за период (тикет crm-history/05; .scratch/crm-history/spec.md, «Откат
// изменений ключа за период»; пункты 1б, 2, 11, 12, 13 решений владельца). Администратор
// выбирает ключ API и период «з — по»: откатываются все операции `api_key_request` этого ключа
// с началом в периоде. Выбор операций, поля, конфликты, права и созданное — движок отката
// (history/undo/engine.ts, цель `{ apiKeyId, from, to }`); обработчики заметок, файлов, строк
// товаров и правки человеком у созданной сделки — parts.ts; поля сделки, контакта и организации —
// fields.ts, contact-keys.ts и custom.ts (тикеты 15, 16). Здесь — раздел слияний отчёта и
// предпросмотр и запуск для маршрутов ключей (api-keys/routes.ts).
//
// Слияния, сделанные ключом за период, откат не разъединяет (пункт 12): в отчёте они — строки с
// видом записи `merge` (id — слияние, `merge_record.id`, для «Скасувати об'єднання» —
// POST /v1/merges/:id/undo), причиной MERGED и оставшейся записью в `mergedIntoId`. Это
// отдельный раздел: в числа предпросмотра и итога он не входит (undo/report.ts, countItems).

/** Вид записи строки отчёта о слиянии ключа: отдельный раздел отчёта. */
export const MERGE_ENTITY = MERGE_SECTION_ENTITY

/**
 * Предел операций ключа за период: больше — 409 UNDO_TOO_LARGE, период выбирают короче. План
 * строится в самом запросе предпросмотра и запуска, а ключ с лимитом 600 запросов в минуту за
 * 30 дней даёт миллионы операций (решено без владельца — подтвердить).
 */
export const KEY_UNDO_MAX_OPERATIONS = 10_000

/**
 * Предел одной команды базы в транзакции предпросмотра и запуска (локально, до конца
 * транзакции): тяжёлый план не держит соединение и блокировки без конца (решено без
 * владельца — подтвердить).
 */
export const KEY_UNDO_STATEMENT_TIMEOUT = '30s'

/** Предел команды — до первого запроса плана; локально: только эта транзакция. */
async function limitStatements(trx: Transaction<Database>): Promise<void> {
  await sql`select set_config('statement_timeout', ${KEY_UNDO_STATEMENT_TIMEOUT}, true)`.execute(
    trx,
  )
}

/** Цель отката ключа: ключ API и период. */
export type KeyUndoTarget = Extract<UndoTarget, { apiKeyId: string }>

/** Откат ключа за период от имени пользователя по сессии. */
export interface KeyUndoRequest extends UndoRequest {
  target: KeyUndoTarget
}

/**
 * Раздел слияний: слияния верхнего уровня (без `parent_id`), которые сделали операции
 * `operationIds`. Слияние сделано операцией, если строка истории `mergedIntoId` слитой записи
 * (после — оставшаяся запись) записана этой операцией, а время слияния — между началом операции
 * и этой строкой: слияние и строка истории — одна транзакция (merge/contacts.ts,
 * merge/deal-core.ts), а повторно слить ту же запись можно только после отката слияния.
 */
export async function keyMerges(
  trx: Transaction<Database>,
  operationIds: readonly string[],
): Promise<PlannedItem[]> {
  if (operationIds.length === 0) return []
  const { rows } = await sql<{ id: string; survivor_id: string }>`
    select m.id, m.survivor_id
    from merge_record m
    where m.parent_id is null and exists (
      select 1
      from change_log c
      join history_operation o on o.id = c.operation_id
      where c.operation_id = any(${[...operationIds]}::uuid[])
        and c.entity_type = m.entity_type and c.entity_id = m.merged_id
        and c.field = 'mergedIntoId' and c.after #>> '{}' = m.survivor_id::text
        and m.merged_at >= o.started_at
        and m.merged_at <= coalesce(c.recorded_at, c.occurred_at)
    )
    order by m.merged_at, m.id
  `.execute(trx)
  return rows.map((row) => ({
    entityType: MERGE_ENTITY,
    entityId: row.id,
    field: null,
    outcome: 'skipped',
    reason: 'MERGED',
    detail: null,
    laterEdit: null,
    laterChangeId: null,
    mergedIntoId: row.survivor_id,
  }))
}

/**
 * Предпросмотр отката ключа за период — предпросмотр движка (раздел слияний в числа не входит)
 * с пределом операций и команд. `trx` после вызова — только на чтение: вызывающий оборачивает
 * его в точку сохранения.
 */
export async function previewKeyUndo(
  trx: Transaction<Database>,
  registry: UndoRegistry,
  request: KeyUndoRequest,
  { maxOperations = KEY_UNDO_MAX_OPERATIONS }: UndoOptions = {},
): Promise<UndoResult<UndoPreviewPlan>> {
  await limitStatements(trx)
  return previewUndo(trx, registry, request, { maxOperations })
}

/**
 * Запуск отката ключа за период: движок (проверки, операция отката, фоновая задача, журнал) и
 * раздел слияний — по операциям, которые запуск заблокировал и пометил; с пределом операций и
 * команд.
 */
export async function startKeyUndo(
  trx: Transaction<Database>,
  registry: UndoRegistry,
  request: KeyUndoRequest,
  enqueue: EnqueueUndo,
  { maxOperations = KEY_UNDO_MAX_OPERATIONS }: UndoOptions = {},
): Promise<UndoResult<UndoStarted>> {
  await limitStatements(trx)
  return startUndo(trx, registry, request, enqueue, { sections: keyMerges, maxOperations })
}
