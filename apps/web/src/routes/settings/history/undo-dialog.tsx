import type { UndoCounts } from '@alpi/shared'
import type { ReactNode } from 'react'
import type { HistoryApi } from './history-api.tsx'

// Окно отката (тикет crm-history/07): предпросмотр «повернеться N, пропущено M» с разбивкой по
// причинам, подтверждение, прогресс фоновой задачи и итоговый отчёт по записям со ссылками на
// карточки. Окно не знает, что откатывается: предпросмотр и запуск приходят пропсом `actions`
// (массовая операция — operationUndo ниже; ключ API за период — тикет 09), прогресс и отчёт —
// общий `GET /history/undos/:id`.

/** Предпросмотр и запуск отката одной цели. Отказ — HistoryApiError с кодом RFC 9457. */
export interface UndoActions {
  preview(): Promise<UndoCounts>
  start(): Promise<{ undoId: string }>
}

export type UndoDialogProps = {
  projectId: string
  /** Заголовок окна: что откатывается. */
  title: ReactNode
  onClose: () => void
  /** Откат закончился (готово или остановлен): экран обновляет свои списки. */
  onFinished?: () => void
} & (
  | {
      /** Предпросмотр, подтверждение, прогресс и отчёт. */
      actions: UndoActions
    }
  | {
      /** Отчёт уже запущенного отката (прогресс, пока идёт). */
      undoId: string
    }
)

export function UndoDialog(_props: UndoDialogProps): ReactNode {
  throw new Error('not implemented')
}

/**
 * Откат массовой операции: id операции истории — `operationId` или, если известна только
 * фоновая задача (окно массовой операции, передача сделок), — найденный по `bulkJobId`.
 */
export function operationUndo(
  _api: HistoryApi,
  _projectId: string,
  _target: { operationId: string } | { bulkJobId: string },
): UndoActions {
  throw new Error('not implemented')
}
