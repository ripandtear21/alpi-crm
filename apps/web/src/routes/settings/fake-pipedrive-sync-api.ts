import {
  type IssueFilter,
  type PipedriveSyncApi,
  PipedriveSyncApiError,
  type SyncIssue,
  type SyncStatus,
} from './pipedrive-sync-api.ts'

// Подставной клиент экрана «Синхронізація з Pipedrive» для тестов: состояние и проблемы в
// памяти, страницы по `pageSize`. Данные выдуманные — только id, коды и числа, как у API.

export interface FakePipedriveSyncApi extends PipedriveSyncApi {
  state: SyncStatus
  issueList: SyncIssue[]
  pageSize: number
  /** Ответить 403, как API не администратору проекта. */
  deny: boolean
  calls: { method: 'status' | 'issues'; filter?: IssueFilter }[]
  /** Ответить 500 на закрытие проблемы. */
  failClose: boolean
}

/** Время `minutes` минут назад (ISO). */
export const minutesAgo = (minutes: number) =>
  new Date(Date.now() - minutes * 60 * 1000).toISOString()

/** Состояние зеркала: опрос 5 минут назад, отчёт с одной разницей и одна блокирующая проблема. */
export function sampleSyncStatus(): SyncStatus {
  return {
    mirror: true,
    lastPollAt: minutesAgo(5),
    lastReconcileAt: minutesAgo(8 * 60),
    lastWebhookAt: null,
    warnings: [],
    issues: {
      open: 2,
      blocking: 1,
      codes: [
        { code: 'NO_CONTACT', open: 1, blocking: 1 },
        { code: 'MEMBER_NEEDS_REVIEW', open: 1, blocking: 0 },
      ],
    },
    report: {
      at: minutesAgo(8 * 60),
      rows: [
        {
          pipelineId: 1,
          stageId: 11,
          crmPipelineId: null,
          crmStageId: null,
          currency: 'UAH',
          pipedrive: { count: 3, cents: 450_000 },
          crm: { count: 2, cents: 300_000 },
          diff: { count: -1, cents: -150_000 },
        },
        {
          pipelineId: 1,
          stageId: 12,
          crmPipelineId: null,
          crmStageId: null,
          currency: 'EUR',
          pipedrive: { count: 2, cents: 20_000 },
          crm: { count: 2, cents: 20_000 },
          diff: null,
        },
      ],
      differences: 1,
    },
    backfill: { history: { done: 40, total: 120 }, files: null },
    account: null,
  }
}

export function sampleIssues(): SyncIssue[] {
  return [
    {
      id: '00000000-0000-4000-8000-000000000501',
      entity: 'deal',
      pipedriveId: '501',
      code: 'NO_CONTACT',
      blocking: true,
      account: false,
      firstSeenAt: minutesAgo(600),
      lastSeenAt: minutesAgo(5),
    },
    {
      id: '00000000-0000-4000-8000-000000000077',
      entity: 'user',
      pipedriveId: '77',
      code: 'MEMBER_NEEDS_REVIEW',
      blocking: false,
      account: false,
      firstSeenAt: minutesAgo(900),
      lastSeenAt: minutesAgo(60),
    },
  ]
}

export function fakePipedriveSyncApi({
  state = sampleSyncStatus(),
  issues = sampleIssues(),
  deny = false,
}: {
  state?: SyncStatus
  issues?: SyncIssue[]
  deny?: boolean
} = {}): FakePipedriveSyncApi {
  const api: FakePipedriveSyncApi = {
    state,
    issueList: issues,
    pageSize: 50,
    deny,
    calls: [],
    failClose: false,
    async status() {
      api.calls.push({ method: 'status' })
      if (api.deny) throw new PipedriveSyncApiError(403, 'PERMISSION_DENIED')
      return structuredClone(api.state)
    },
    async issues(_projectId, filter) {
      api.calls.push({ method: 'issues', filter })
      if (api.deny) throw new PipedriveSyncApiError(403, 'PERMISSION_DENIED')
      const all = api.issueList.filter((i) => !filter.code || i.code === filter.code)
      const start = filter.cursor ? Number(filter.cursor) : 0
      const data = all.slice(start, start + api.pageSize)
      const next = start + api.pageSize
      return {
        data: structuredClone(data),
        next_cursor: next < all.length ? String(next) : null,
      }
    },
    async closeIssue(_projectId, id) {
      if (api.failClose) throw new PipedriveSyncApiError(500, 'INTERNAL')
      const issue = api.issueList.find((i) => i.id === id)
      api.issueList = api.issueList.filter((i) => i !== issue)
      api.state.issues.open -= 1
      api.state.issues.codes = api.state.issues.codes.filter((c) => c.code !== issue?.code)
    },
  }
  return api
}
