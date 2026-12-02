import type { BulkAction } from '../../bulk/registry.ts'
import type { UndoRegistry } from './registry.ts'

// Действие исполнителя массовых операций `history.undo` (тикет crm-history/03): откат идёт
// фоновой задачей bulk_job с id отката в `params.undoId`, порциями и с прогрессом, как массовая
// операция. Запускает его только движок (engine.ts, startUndo): общий маршрут запуска массовых
// операций (`POST /v1/bulk-jobs`) действие отклоняет в `validate`.

/** Код действия отката в реестре массовых операций. */
export const HISTORY_UNDO_ACTION = 'history.undo'

const notImplemented = (): never => {
  throw new Error('not implemented')
}

/** Действие отката с обработчиками видов записей `registry`. */
export function undoBulkAction(_registry: UndoRegistry): BulkAction {
  return {
    requires: { resource: 'deals', action: 'view' },
    validate: notImplemented,
    select: notImplemented,
    inScope: notImplemented,
    apply: notImplemented,
    operation: notImplemented,
    finish: notImplemented,
  }
}
