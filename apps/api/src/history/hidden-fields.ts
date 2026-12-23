import { FIELD_ENTITIES, type UndoReportItem } from '@alpi/shared'
import type { Ctx } from '../contacts/http.ts'
import { CUSTOM_HISTORY_PREFIX, fieldCodeAccess } from '../fields/access.ts'
import { requestAccess } from '../middleware/permissions.ts'

/** Поле строки, код которого смотрящему не отдаётся: «какое-то своё поле». */
export const HIDDEN_FIELD = 'custom'

/**
 * Строки предпросмотра и отчёта отката без скрытых своих полей (тикет crm-history/16): у поля,
 * группу которого роль смотрящего не видит, вместо `custom.<код>` — HIDDEN_FIELD, и нет ни кода
 * отказа, ни того, кто и когда его правил. Строка остаётся: числа и список сходятся. У окончательно
 * удалённого поля группы уже не узнать — его код видит только администратор.
 */
export async function withoutHiddenFields<T extends UndoReportItem>(
  c: Ctx,
  rows: readonly T[],
): Promise<T[]> {
  const isCustom = (row: UndoReportItem) => row.field?.startsWith(CUSTOM_HISTORY_PREFIX) ?? false
  const entities = FIELD_ENTITIES.filter((entity) =>
    rows.some((row) => row.entityType === entity && isCustom(row)),
  )
  if (entities.length === 0) return [...rows]
  const access = await requestAccess(c)
  if (access?.isAdmin) return [...rows]
  const visible = new Set<string>()
  if (access) {
    const viewer = { db: c.get('db'), permissions: access.permissions }
    for (const entity of entities) {
      for (const [code, level] of await fieldCodeAccess(viewer, entity)) {
        if (level !== 'hidden') visible.add(`${entity}:${CUSTOM_HISTORY_PREFIX}${code}`)
      }
    }
  }
  return rows.map((row) =>
    isCustom(row) && !visible.has(`${row.entityType}:${row.field}`)
      ? { ...row, field: HIDDEN_FIELD, detail: null, laterEdit: null }
      : row,
  )
}
