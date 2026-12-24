import type { Database } from '@alpi/db'
import {
  emptyUndoCounts,
  type PipelineAccess,
  type UndoCounts,
  type UndoReportItem,
  type UndoSkipReason,
} from '@alpi/shared'
import { type Kysely, type SqlBool, sql } from 'kysely'
import { closedDealIds, dealInClosedPipeline } from '../../deals/scope.ts'

// Отчёт отката (тикет crm-history/03; таблица history_undo_item — migrations/0032): запись строк,
// числа для журнала опасных действий и прогресса, строки — для маршрута отчёта (тикет 04, с
// курсором).

/** Строка отчёта до записи: ещё id строки истории более поздней правки (в ответ API не идёт). */
export interface PlannedItem extends UndoReportItem {
  laterChangeId: string | null
  /**
   * Только у сверяемых полей (registry.ts, `inspected`) — для предпросмотра: что сейчас и что
   * станет; null — поле не вернётся или скрыто. В отчёт в базе и в журнал не пишется.
   */
  change?: { from: unknown; to: unknown } | null
}

/**
 * Вид записи строк раздела слияний отчёта (откат ключа за период, тикет 05): id — слияние
 * (`merge_record.id`). Отдельный раздел, а не записи отката: в числа не входит (решено без
 * владельца — подтвердить).
 */
export const MERGE_SECTION_ENTITY = 'merge'

/**
 * Строки отчёта без сделок воронок, закрытых роли (тикет crm-build/33): откат их не меняет, а отчёт о
 * них не говорит — ни строкой, ни числом. Сделка могла уйти в такую воронку после операции. Строки
 * о записи, слитой в такую сделку (`mergedIntoId`), тоже нет.
 */
export async function withoutClosedDeals<
  T extends { entityType: string; entityId: string; mergedIntoId: string | null },
>(db: Kysely<Database>, access: PipelineAccess, items: readonly T[]): Promise<T[]> {
  const dealsOf = (item: T) => [
    item.entityType === 'deal' ? item.entityId : null,
    item.mergedIntoId,
  ]
  const closed = await closedDealIds(db, access, items.flatMap(dealsOf))
  return items.filter((item) => !dealsOf(item).some((id) => id !== null && closed.has(id)))
}

/**
 * То же условием на строку `history_undo_item`: строка — о сделке закрытой воронки, о записи, слитой в
 * неё, или, в разделе слияний, о слиянии такой сделки с другой.
 */
export const aboutClosedDeal = (access: PipelineAccess) =>
  sql<SqlBool>`((history_undo_item.entity_type = 'deal'
      and ${dealInClosedPipeline(sql.ref('history_undo_item.entity_id'), access)})
    or ${dealInClosedPipeline(sql.ref('history_undo_item.merged_into_id'), access)}
    or (history_undo_item.entity_type = ${MERGE_SECTION_ENTITY} and exists (
      select 1 from merge_record m where m.id = history_undo_item.entity_id
        and ${dealInClosedPipeline(sql.ref('m.merged_id'), access)})))`

/** Числа по строкам отчёта (одной функцией — предпросмотр и итог считаются одинаково). */
export function countItems(items: readonly UndoReportItem[]): UndoCounts {
  const counts = emptyUndoCounts()
  const records = new Map<string, boolean>()
  for (const item of items) {
    if (item.entityType === MERGE_SECTION_ENTITY) continue
    const key = `${item.entityType}:${item.entityId}`
    const reverted = item.outcome === 'reverted'
    records.set(key, (records.get(key) ?? false) || reverted)
    if (item.field !== null) counts.fields[item.outcome] += 1
    if (item.reason !== null) counts.skipped[item.reason] += 1
  }
  for (const reverted of records.values()) counts.records[reverted ? 'reverted' : 'skipped'] += 1
  return counts
}

/** Записать строки отчёта отката `undoId` (транзакция проекта). */
export async function writeItems(
  db: Kysely<Database>,
  projectId: string,
  undoId: string,
  items: readonly PlannedItem[],
): Promise<void> {
  if (items.length === 0) return
  await db
    .insertInto('history_undo_item')
    .values(
      items.map((item) => ({
        project_id: projectId,
        undo_id: undoId,
        entity_type: item.entityType,
        entity_id: item.entityId,
        field: item.field,
        outcome: item.outcome,
        reason: item.reason,
        detail: item.detail,
        later_change_id: item.laterChangeId,
        later_at: item.laterEdit?.at ?? null,
        later_actor_id: item.laterEdit?.actorId ?? null,
        later_api_key_id: item.laterEdit?.apiKeyId ?? null,
        later_intake_source_id: item.laterEdit?.intakeSourceId ?? null,
        merged_into_id: item.mergedIntoId,
      })),
    )
    .execute()
}

/** Какие из записей `refs` уже в отчёте отката `undoId`: ключи «вид:id» (engine.ts, recordKey). */
export async function reportedKeys(
  db: Kysely<Database>,
  undoId: string,
  refs: readonly { entityId: string }[],
): Promise<Set<string>> {
  if (refs.length === 0) return new Set()
  const { rows } = await sql<{ key: string }>`
    select distinct entity_type || ':' || entity_id as key from history_undo_item
    where undo_id = ${undoId} and entity_id = any(${refs.map((ref) => ref.entityId)}::uuid[])
  `.execute(db)
  return new Set(rows.map((row) => row.key))
}

/** Строки отчёта отката `undoId` в порядке записи. */
export async function undoItems(db: Kysely<Database>, undoId: string): Promise<UndoReportItem[]> {
  const rows = await db
    .selectFrom('history_undo_item')
    .selectAll()
    .where('undo_id', '=', undoId)
    .orderBy('created_at')
    .orderBy('id')
    .execute()
  return rows.map((row) => ({
    entityType: row.entity_type,
    entityId: row.entity_id,
    field: row.field,
    outcome: row.outcome,
    reason: row.reason as UndoSkipReason | null,
    detail: row.detail,
    laterEdit:
      row.later_at === null
        ? null
        : {
            at: new Date(row.later_at).toISOString(),
            actorId: row.later_actor_id,
            apiKeyId: row.later_api_key_id,
            intakeSourceId: row.later_intake_source_id,
          },
    mergedIntoId: row.merged_into_id,
  }))
}

/** Числа отчёта отката `undoId` (то же, что предпросмотр, по записанным строкам). */
export async function undoCounts(db: Kysely<Database>, undoId: string): Promise<UndoCounts> {
  return countItems(await undoItems(db, undoId))
}
