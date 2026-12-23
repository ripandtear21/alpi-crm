import { UNDO_PREVIEW_FIELDS, type UndoPreview } from '@alpi/shared'
import type { Ctx } from '../contacts/http.ts'
import { recordTitles, titleKey } from './titles.ts'
import type { UndoPreviewPlan } from './undo/engine.ts'

/**
 * Ответ предпросмотра отката (тикет crm-history/15): к полям «было — станет» — названия записей по
 * тем же правилам, что у отчёта (titles.ts). Запись, которую смотрящий сам не видит (нет права
 * «смотреть» или вне охвата чтения), остаётся строкой без названия и без значений. Строк — не
 * больше UNDO_PREVIEW_FIELDS, `total` — сколько их всего.
 */
export async function previewResponse(
  c: Ctx,
  { changes, ...counts }: UndoPreviewPlan,
): Promise<UndoPreview> {
  if (!changes) return counts
  const shown = changes.slice(0, UNDO_PREVIEW_FIELDS)
  const titles = await recordTitles(c, shown)
  const rows = shown.map((row) => {
    const title = titles.get(titleKey(row.entityType, row.entityId)) ?? null
    return { ...row, title, change: title === null ? null : row.change }
  })
  return { ...counts, changes: { total: changes.length, rows } }
}
