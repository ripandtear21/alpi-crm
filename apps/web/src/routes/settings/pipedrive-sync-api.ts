import { projectHeaders } from '../../components/project-switcher/projects-api.ts'

// Запросы экрана «Синхронізація з Pipedrive» (тикет crm-pipedrive-sync/21) к API
// (apps/api/src/pipedrive-sync/status-routes.ts): `/api/v1/pipedrive-sync/status`,
// `/api/v1/pipedrive-sync/issues` и закрытие проблемы, в контексте проекта, по сессии; только
// администратору проекта (иначе 403). Формы ответа — как в apps/api/src/pipedrive-sync/status.ts.
// В ответах только id, коды, числа и время.

export type SyncWarning = 'POLL_STALE' | 'WEBHOOK_SILENT'

export interface IssueSummary {
  open: number
  blocking: number
  codes: { code: string; open: number; blocking: number }[]
}

export interface DealTotals {
  count: number
  /** Сумма в копейках/центах. */
  cents: number
}

/** Строка отчёта сверки: этап Pipedrive и валюта; разница — CRM минус Pipedrive. */
export interface ReportRow {
  pipelineId: number | null
  stageId: number
  crmPipelineId: string | null
  crmStageId: string | null
  currency: string
  pipedrive: DealTotals
  crm: DealTotals
  /** null — числа и суммы совпадают. */
  diff: DealTotals | null
}

export interface BackfillProgress {
  done: number
  total: number
}

export interface SyncStatus {
  mirror: boolean
  lastPollAt: string | null
  lastReconcileAt: string | null
  lastWebhookAt: string | null
  warnings: SyncWarning[]
  issues: IssueSummary
  report: { at: string; rows: ReportRow[]; differences: number } | null
  backfill: { history: BackfillProgress | null; files: BackfillProgress | null }
  /** Часть аккаунта — только администратору системы. */
  account: {
    issues: IssueSummary
    unroutedRows: ReportRow[]
    failed: { entity: string; id: string; code: string }[]
    failedTotal: number
  } | null
}

/** Созданное в CRM, что осталось у прежней копии сделки: сколько чего. */
export interface LeftRecords {
  notes: number
  tasks: number
  files: number
  products: number
  participants: number
  fields: number
}

export interface SyncIssue {
  id: string
  /** Сущность Pipedrive: `deal`, `person`, `activity`… */
  entity: string
  /** Номер записи; у прежней копии сделки, объединённой в Pipedrive, его нет — null. */
  pipedriveId: string | null
  code: string
  blocking: boolean
  /** Проблема аккаунта без проекта. */
  account: boolean
  /** INCOMPLETE_LIST — сколько записей CRM не пришло в списке Pipedrive; у остальных null. */
  missing?: number | null
  /** CRM_RECORDS_LEFT — что осталось у прежней копии; у остальных и когда копии уже нет — null. */
  left?: LeftRecords | null
  firstSeenAt: string
  lastSeenAt: string
}

export interface SyncIssuePage {
  data: SyncIssue[]
  next_cursor: string | null
}

export interface IssueFilter {
  code?: string
  cursor?: string
}

export interface PipedriveSyncApi {
  status(projectId: string): Promise<SyncStatus>
  issues(projectId: string, filter: IssueFilter): Promise<SyncIssuePage>
  /** Закрыть проблему CRM_RECORDS_LEFT. */
  closeIssue(projectId: string, id: string): Promise<void>
}

/** Отказ API с кодом ответа (`PERMISSION_DENIED`…). */
export class PipedriveSyncApiError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string) {
    super(`API синхронізації ответил ${status} ${code}`)
    this.status = status
    this.code = code
  }
}

export function createPipedriveSyncApi(
  fetchImpl: typeof fetch = (...args) => fetch(...args),
): PipedriveSyncApi {
  async function request(projectId: string, path: string, method = 'GET'): Promise<Response> {
    const res = await fetchImpl(`/api${path}`, {
      method,
      headers: projectHeaders(projectId),
      credentials: 'same-origin',
    })
    if (!res.ok) {
      const payload = (await res.json().catch(() => null)) as { code?: unknown } | null
      throw new PipedriveSyncApiError(
        res.status,
        typeof payload?.code === 'string' ? payload.code : '',
      )
    }
    return res
  }

  const get = async <T>(projectId: string, path: string) =>
    (await (await request(projectId, path)).json()) as T

  return {
    status: (projectId) => get(projectId, '/v1/pipedrive-sync/status'),
    issues: (projectId, filter) => {
      const params = new URLSearchParams()
      if (filter.code) params.set('code', filter.code)
      if (filter.cursor) params.set('cursor', filter.cursor)
      const query = params.size > 0 ? `?${params}` : ''
      return get(projectId, `/v1/pipedrive-sync/issues${query}`)
    },
    closeIssue: async (projectId, id) => {
      await request(projectId, `/v1/pipedrive-sync/issues/${id}/close`, 'POST')
    },
  }
}

/**
 * Страница записи в Pipedrive по номеру — общий адрес app.pipedrive.com (он ведёт в компанию
 * вошедшего пользователя): сделка, человек, организация, товар. Строки товаров сделки — сама
 * сделка. У остальных сущностей (задачи, заметки, пользователи) ссылки нет — только номер.
 */
export function pipedriveRecordUrl(entity: string, pipedriveId: string | null): string | null {
  if (pipedriveId === null || !/^\d+$/.test(pipedriveId)) return null
  const path: Record<string, string> = {
    deal: 'deal',
    deal_product: 'deal',
    person: 'person',
    organization: 'organization',
    product: 'product',
  }
  const section = Object.hasOwn(path, entity) ? path[entity] : undefined
  return section ? `https://app.pipedrive.com/${section}/${pipedriveId}` : null
}
