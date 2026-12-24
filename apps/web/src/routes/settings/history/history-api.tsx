import {
  type Page,
  readPage,
  type UndoCounts,
  type UndoErrorCode,
  type UndoPreview,
  type UndoReportRow,
} from '@alpi/shared'
import { createContext, type ReactNode, useContext, useState } from 'react'
import { projectHeaders } from '../../../components/project-switcher/projects-api.ts'

// Запросы «Історії операцій» и отката (тикет crm-history/07) к API тикета 04
// (apps/api/src/history/routes.ts): список операций за 30 дней, предпросмотр и запуск отката
// массовой операции, прогресс и отчёт отката. Всё — в контексте текущего проекта, по сессии.
// Отказ — HistoryApiError с кодом ответа RFC 9457.
//
// Клиент берётся из HistoryApiProvider (тесты подставляют свой); без провайдера — настоящий:
// окна массовой операции и передачи сделок открывают откат, не зная о дереве маршрутов.

/**
 * Вид записи строк раздела слияний в отчёте отката ключа за период (MERGE_SECTION_ENTITY в
 * apps/api/src/history/undo/report.ts, тикет crm-history/05): id — слияние, `mergedIntoId` —
 * оставшаяся запись. Это не записи отката: в числа и в списки «вернули / пропустили» не входят.
 */
export const MERGE_SECTION_ENTITY = 'merge'

/** Состояние фоновой задачи (bulk_job.status). */
export type BulkJobStatus = 'queued' | 'running' | 'done' | 'failed'

/** Почему операцию нельзя откатить — тот же код, что дал бы запуск. */
export type UndoUnavailableReason = Extract<
  UndoErrorCode,
  | 'UNDO_NOT_UNDOABLE'
  | 'OPERATION_IN_PROGRESS'
  | 'NOTHING_TO_UNDO'
  | 'OPERATION_ALREADY_UNDONE'
  | 'UNDO_EXPIRED'
  | 'UNDO_FORBIDDEN'
>

/** Массовая операция или откат в списке (HistoryOperationItem в apps/api/src/history/routes.ts). */
export interface HistoryOperation {
  /** Операция истории; null — откатывать нечего (ничего не записала). */
  id: string | null
  kind: 'bulk' | 'undo'
  bulkJobId: string
  /** `deals.archive`, `deals.transfer`…; у отката — `history.undo`. */
  action: string
  initiatorId: string
  status: BulkJobStatus
  total: number | null
  processed: number
  failed: number
  createdAt: string
  finishedAt: string | null
  undoUntil: string | null
  /** Откат, который отменил операцию. */
  undoneBy: string | null
  /** У отката одной операции — откатываемая операция. */
  undoOf: string | null
  undoable: boolean
  reason: UndoUnavailableReason | null
}

/** Ответ запуска отката (`202`). */
export interface UndoStarted {
  undoId: string
  bulkJobId: string
  preview: UndoCounts
}

/** Прогресс и отчёт отката: `GET /history/undos/:id`. */
export interface UndoProgress {
  id: string
  actorId: string
  target: { operationId: string } | { apiKeyId: string; from: string; to: string }
  bulkJobId: string
  status: BulkJobStatus
  total: number | null
  processed: number
  failure: string | null
  startedAt: string | null
  finishedAt: string | null
  counts: UndoCounts
  items: UndoReportRow[]
  nextCursor: string | null
}

/** Участник проекта: имя автора операции и более поздней правки. */
export interface HistoryPerson {
  id: string
  name: string
}

export interface HistoryApi {
  /** Операции и откаты за 30 дней, новые сверху; `cursor` — следующая страница. */
  operations(
    projectId: string,
    cursor?: string | null,
  ): Promise<{ items: HistoryOperation[]; nextCursor: string | null }>
  /** Операция массовой операции `bulkJobId` из того же списка; null — её там нет. */
  operationOfJob(projectId: string, bulkJobId: string): Promise<HistoryOperation | null>
  preview(projectId: string, operationId: string): Promise<UndoPreview>
  start(projectId: string, operationId: string): Promise<UndoStarted>
  /** Прогресс и страница отчёта отката. */
  undo(projectId: string, undoId: string, cursor?: string | null): Promise<UndoProgress>
  /** Имена участников проекта (`GET /deals/owners`): кто запускал и кто менял. */
  people(projectId: string): Promise<HistoryPerson[]>
  /** Организация сделки в предпросмотре: название; нет доступа или её самой — отказ. */
  organization(projectId: string, id: string): Promise<{ name: string }>
}

/** Отказ API: код ответа и код ошибки из тела. */
export class HistoryApiError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string) {
    super(`API истории ответил ${status} ${code}`)
    this.status = status
    this.code = code
  }
}

/** Сколько страниц списка просматривает поиск операции по задаче: она из последних. */
const JOB_LOOKUP_PAGES = 5

export function createHistoryApi(
  fetchImpl: typeof fetch = (...args) => fetch(...args),
): HistoryApi {
  async function json<T>(projectId: string, method: string, path: string): Promise<T> {
    const res = await fetchImpl(`/api/v1${path}`, {
      method,
      headers: projectHeaders(projectId),
      credentials: 'same-origin',
    })
    if (!res.ok) {
      const error = (await res.json().catch(() => null)) as { code?: unknown } | null
      throw new HistoryApiError(res.status, typeof error?.code === 'string' ? error.code : '')
    }
    return (await res.json()) as T
  }

  const api: HistoryApi = {
    async operations(projectId, cursor) {
      const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''
      return readPage(
        await json<Page<HistoryOperation>>(projectId, 'GET', `/history/operations${query}`),
      )
    },
    async operationOfJob(projectId, bulkJobId) {
      let cursor: string | null = null
      for (let page = 0; page < JOB_LOOKUP_PAGES; page += 1) {
        const next: { items: HistoryOperation[]; nextCursor: string | null } = await api.operations(
          projectId,
          cursor,
        )
        const found = next.items.find((item) => item.bulkJobId === bulkJobId)
        if (found) return found
        cursor = next.nextCursor
        if (cursor === null) break
      }
      return null
    },
    preview: (projectId, operationId) =>
      json(
        projectId,
        'POST',
        `/history/operations/${encodeURIComponent(operationId)}/undo/preview`,
      ),
    start: (projectId, operationId) =>
      json(projectId, 'POST', `/history/operations/${encodeURIComponent(operationId)}/undo`),
    async undo(projectId, undoId, cursor) {
      const query = cursor ? `?cursor=${encodeURIComponent(cursor)}` : ''
      const { next_cursor, ...rest } = await json<
        Omit<UndoProgress, 'nextCursor'> & { next_cursor: string | null }
      >(projectId, 'GET', `/history/undos/${encodeURIComponent(undoId)}${query}`)
      return { ...rest, nextCursor: next_cursor }
    },
    people: (projectId) => json(projectId, 'GET', '/deals/owners?withDisabled=true'),
    organization: (projectId, id) => json(projectId, 'GET', `/organizations/${id}`),
  }
  return api
}

const HistoryApiContext = createContext<HistoryApi | null>(null)

/** Подставляет клиент истории (тесты); без провайдера — настоящий. */
export function HistoryApiProvider({ api, children }: { api: HistoryApi; children: ReactNode }) {
  return <HistoryApiContext.Provider value={api}>{children}</HistoryApiContext.Provider>
}

/** Клиент истории: из провайдера или настоящий. */
export function useHistoryApi(): HistoryApi {
  const provided = useContext(HistoryApiContext)
  const [real] = useState(createHistoryApi)
  return provided ?? real
}
