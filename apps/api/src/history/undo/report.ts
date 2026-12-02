import type { Database } from '@alpi/db'
import type { UndoCounts, UndoReportItem } from '@alpi/shared'
import type { Kysely } from 'kysely'

// Отчёт отката (тикет crm-history/03; таблица history_undo_item — migrations/0032): числа для
// журнала опасных действий и прогресса, строки — для маршрута отчёта (тикет 04, с курсором).

/** Числа отчёта отката `undoId` (то же, что предпросмотр, по записанным строкам). */
export async function undoCounts(_db: Kysely<Database>, _undoId: string): Promise<UndoCounts> {
  throw new Error('not implemented')
}

/** Строки отчёта отката `undoId` в порядке записи. */
export async function undoItems(_db: Kysely<Database>, _undoId: string): Promise<UndoReportItem[]> {
  throw new Error('not implemented')
}
