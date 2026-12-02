import type { BulkJobStatus } from '@alpi/db'
import type { Page, UndoCounts, UndoErrorCode, UndoReportItem } from '@alpi/shared'
import { Hono } from 'hono'
import type { PermissionsEnv } from '../middleware/permissions.ts'
import type { EnqueueUndo, UndoStarted } from './undo/engine.ts'
import type { UndoRegistry } from './undo/registry.ts'

// Маршруты отката массовых операций (тикет crm-history/04; .scratch/crm-history/spec.md, «API и
// события»): `/api/v1/history/...` (API видит путь без /api). Только по сессии — ключ API
// получает 403 API_KEY_NOT_ALLOWED (маршруты без отметки apiKeyRoute, middleware/api-key.ts),
// внутри транзакции проекта. Права на откат и на записи проверяет движок (undo/engine.ts).
//
// - GET  /history/operations                  — массовые операции и откаты за 30 дней, новые
//   сверху, с курсором: администратор — все, остальные — свои (как bulk/routes.ts);
// - POST /history/operations/:id/undo/preview — предпросмотр отката массовой операции;
// - POST /history/operations/:id/undo         — запуск, 202 с id отката;
// - GET  /history/undos/:id                   — прогресс, итоги и отчёт отката с курсором.

/** Почему операцию из списка нельзя откатить — тот же код, что дал бы запуск (UNDO_ERROR_CODES). */
export type UndoUnavailableReason = Extract<
  UndoErrorCode,
  | 'UNDO_NOT_UNDOABLE'
  | 'OPERATION_IN_PROGRESS'
  | 'NOTHING_TO_UNDO'
  | 'OPERATION_ALREADY_UNDONE'
  | 'UNDO_EXPIRED'
  | 'UNDO_FORBIDDEN'
>

/** Массовая операция или откат в списке «Історія операцій». */
export interface HistoryOperationItem {
  /**
   * Операция истории (`history_operation.id`) — её id для предпросмотра и запуска отката, у
   * отката — для отчёта. null — операция не записала ни одного изменения с историей (сделана до
   * выкладки эпика или ничего не изменила): откатывать нечего.
   */
  id: string | null
  /** `bulk` — массовая операция, `undo` — откат. */
  kind: 'bulk' | 'undo'
  bulkJobId: string
  /** Действие (`deals.archive`, `deals.transfer`…; у отката — `history.undo`). */
  action: string
  /** Инициатор массовой операции или тот, кто откатывает. */
  initiatorId: string
  status: BulkJobStatus
  /** Записей всего; null — выбор по фильтру ещё не развёрнут. */
  total: number | null
  processed: number
  failed: number
  /** Время в ISO 8601. */
  createdAt: string
  finishedAt: string | null
  /** До какого момента можно откатить; null — операция не закончилась или её нет. */
  undoUntil: string | null
  /** Откат, который отменил операцию (его отчёт — GET /history/undos/:id). */
  undoneBy: string | null
  /** У отката одной операции — откатываемая операция. */
  undoOf: string | null
  undoable: boolean
  /** Почему нельзя откатить; null у `undoable`. */
  reason: UndoUnavailableReason | null
}

export type HistoryOperationsPage = Page<HistoryOperationItem>

/** Ответ запуска отката (`202`). */
export type UndoStartedResponse = UndoStarted

/** Прогресс и отчёт отката: `GET /history/undos/:id`. */
export interface UndoProgress {
  /** Откат (`history_operation.id` вида `undo`). */
  id: string
  /** Кто откатывает. */
  actorId: string
  /** Что откатывается: одна операция или ключ API за период (тикет 05). */
  target: { operationId: string } | { apiKeyId: string; from: string; to: string }
  bulkJobId: string
  status: BulkJobStatus
  /** Записей в откате, обработано. */
  total: number | null
  processed: number
  /** Почему откат остановился целиком (`status = 'failed'`). */
  failure: string | null
  startedAt: string | null
  finishedAt: string | null
  /** Итоги по уже записанным строкам отчёта (тот же подсчёт, что предпросмотр). */
  counts: UndoCounts
  /** Строки отчёта — страница с курсором `?cursor=&limit=`. */
  items: UndoReportItem[]
  next_cursor: string | null
}

/** Коды отказа маршрутов (кроме отказов движка, UNDO_ERROR_CODES). */
export type HistoryRouteErrorCode = 'INVALID_HISTORY_QUERY' | 'UNDO_NOT_FOUND'

/** Что нужно маршрутам: обработчики видов записей и очередь фоновых задач. */
export interface HistoryDeps {
  /** Реестр обработчиков отката — тот же, что у действия `history.undo` (undo/action.ts). */
  undo: UndoRegistry
  /** Очередь массовых операций (bulk/routes.ts, BulkDeps.enqueue). */
  enqueue: EnqueueUndo
}

/** Маршруты `/v1/history`. */
export function historyRoutes(_deps: HistoryDeps) {
  const notImplemented = (): never => {
    throw new Error('не реализовано')
  }
  return new Hono<PermissionsEnv>()
    .get('/operations', notImplemented)
    .post('/operations/:id/undo/preview', notImplemented)
    .post('/operations/:id/undo', notImplemented)
    .get('/undos/:id', notImplemented)
}
