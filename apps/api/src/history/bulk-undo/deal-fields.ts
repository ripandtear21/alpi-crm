import type { UndoHandlerPart } from '../undo/registry.ts'

// Откат массовых операций со сделками (тикет crm-history/04; .scratch/crm-history/spec.md,
// «Откат массовой операции»): часть обработчика сделки для движка отката тикета 03
// (history/undo/registry.ts) — поля, которые пишут массовые действия (deals/bulk.ts,
// deals/transfer.ts):
//
// | действие                      | поле истории | откат                          |
// |-------------------------------|--------------|--------------------------------|
// | deals.archive, deals.unarchive | archivedAt   | снять архив / поставить обратно |
// | deals.stage                   | stageId      | вернуть прежний этап           |
// | deals.assign, deals.transfer  | ownerId      | вернуть прежнего ответственного |
// | deals.trash                   | deletedAt    | основа сделки (undo/records.ts) |
//
// Какие поля вернуть и к какому значению, решает движок; часть только меняет сделку, пишет
// историю «было → стало» и события сделки (events/deal-events.ts) от имени того, кто откатывает.

/** Поля сделки, которые возвращает эта часть (имена API, как `change_log.field`). */
export const DEAL_BULK_UNDO_FIELDS = ['archivedAt', 'stageId', 'ownerId'] as const

/** Часть обработчика сделки: поля массовых действий. */
export const DEAL_BULK_UNDO_PART: UndoHandlerPart = {
  entityType: 'deal',
  fields: new Set(DEAL_BULK_UNDO_FIELDS),
  async revert() {
    throw new Error('не реализовано')
  },
}

/** Части реестра отката тикета 04: после основ записей с корзиной (undo/records.ts). */
export const DEAL_BULK_UNDO_PARTS: readonly UndoHandlerPart[] = [DEAL_BULK_UNDO_PART]
