import {
  emptyUndoCounts,
  type UndoCounts,
  type UndoErrorCode,
  type UndoPreview,
  type UndoReportItem,
  type UndoReportRow,
} from '@alpi/shared'
import {
  type HistoryApi,
  HistoryApiError,
  type HistoryOperation,
  type HistoryPerson,
  MERGE_SECTION_ENTITY,
  type UndoProgress,
} from './history-api.tsx'

// Подставной клиент «Історії операцій» для тестов: список в памяти, предпросмотр по строкам
// отчёта, откат, который завершается за `undoSteps` опросов. Операция задачи, которой нет в
// списке, появляется при первом вопросе о ней: так окно массовой операции находит свою (с
// `jobsWithoutOperation` — строка без операции истории, откатывать нечего).

export interface FakeHistoryCall {
  method: keyof HistoryApi
  args: unknown[]
}

/** Строка отчёта подставного клиента: без `title` — запись без названия (null в ответе). */
export type FakeReportItem = UndoReportItem & Partial<Pick<UndoReportRow, 'title' | 'trash'>>

export interface FakeHistoryApi extends HistoryApi {
  list: HistoryOperation[]
  members: HistoryPerson[]
  /** Строки отчёта отката: из них же считаются предпросмотр и итог. */
  report: FakeReportItem[]
  /** Поля «було — стане» в предпросмотре (тикет 15); null — таких полей у операции нет. */
  changes: UndoPreview['changes'] | null
  /** Организации, которые видит смотрящий: id → название; остальные — 404. */
  organizations: Record<string, string>
  /** Сколько опросов прогресса откат идёт, прежде чем закончиться. */
  undoSteps: number
  /** Отказ предпросмотра и запуска по id операции. */
  refuse: Record<string, UndoErrorCode>
  /**
   * Задачи без операции истории (ничего не записали, до выкладки эпика): поиск операции по
   * задаче отдаёт строку с `id: null` и причиной NOTHING_TO_UNDO, как список API.
   */
  jobsWithoutOperation: boolean
  calls: FakeHistoryCall[]
}

const DAY_MS = 24 * 60 * 60 * 1000

/** Массовая операция для списка: по умолчанию — завершённый архив, который можно откатить. */
export function fakeOperation(overrides: Partial<HistoryOperation> = {}): HistoryOperation {
  const createdAt = overrides.createdAt ?? '2026-11-20T09:00:00.000Z'
  const id = overrides.id === undefined ? '00000000-0000-4000-9500-000000000001' : overrides.id
  return {
    id,
    kind: 'bulk',
    // У каждой операции своя задача: экран различает строки по ней.
    bulkJobId: `job-${id ?? createdAt}`,
    action: 'deals.archive',
    initiatorId: 'user-1',
    status: 'done',
    total: 3,
    processed: 3,
    failed: 0,
    createdAt,
    finishedAt: createdAt,
    undoUntil: new Date(Date.parse(createdAt) + 30 * DAY_MS).toISOString(),
    undoneBy: null,
    undoOf: null,
    undoable: true,
    reason: null,
    ...overrides,
  }
}

/** Итоги по строкам отчёта (как reportCounts в apps/api/src/history/routes.ts). */
export function countReport(items: UndoReportItem[]): UndoCounts {
  const counts = emptyUndoCounts()
  const records = new Map<string, boolean>()
  for (const item of items) {
    // Раздел слияний (откат ключа за период) в числа не входит, как в API.
    if (item.entityType === MERGE_SECTION_ENTITY) continue
    if (item.field !== null) counts.fields[item.outcome] += 1
    if (item.reason) counts.skipped[item.reason] += 1
    const key = `${item.entityType}:${item.entityId}`
    records.set(key, (records.get(key) ?? false) || item.outcome === 'reverted')
  }
  for (const reverted of records.values()) {
    counts.records[reverted ? 'reverted' : 'skipped'] += 1
  }
  return counts
}

let counter = 0
const nextId = (prefix: string) => {
  counter += 1
  return `00000000-0000-4000-${prefix}-${String(counter).padStart(12, '0')}`
}

export function fakeHistoryApi(
  list: HistoryOperation[] = [],
  report: FakeReportItem[] = [],
): FakeHistoryApi {
  const undos = new Map<string, { polls: number; operationId: string; bulkJobId: string }>()

  function refused(operationId: string) {
    const code = api.refuse[operationId]
    if (code) throw new HistoryApiError(409, code)
  }

  const api: FakeHistoryApi = {
    list: structuredClone(list),
    members: [{ id: 'user-1', name: 'Власник' }],
    report: structuredClone(report),
    changes: null,
    organizations: {},
    undoSteps: 1,
    refuse: {},
    jobsWithoutOperation: false,
    calls: [],
    async operations(projectId, cursor) {
      api.calls.push({ method: 'operations', args: [projectId, cursor ?? null] })
      return { items: structuredClone(api.list), nextCursor: null }
    },
    async operationOfJob(projectId, bulkJobId) {
      api.calls.push({ method: 'operationOfJob', args: [projectId, bulkJobId] })
      let found = api.list.find((item) => item.bulkJobId === bulkJobId)
      if (!found) {
        found = fakeOperation({
          id: api.jobsWithoutOperation ? null : nextId('9500'),
          bulkJobId,
          createdAt: new Date().toISOString(),
          ...(api.jobsWithoutOperation
            ? { undoable: false, reason: 'NOTHING_TO_UNDO' as const, undoUntil: null }
            : {}),
        })
        api.list.unshift(found)
      }
      return structuredClone(found)
    },
    async preview(projectId, operationId) {
      api.calls.push({ method: 'preview', args: [projectId, operationId] })
      refused(operationId)
      return {
        ...countReport(api.report),
        ...(api.changes ? { changes: structuredClone(api.changes) } : {}),
      }
    },
    async start(projectId, operationId) {
      api.calls.push({ method: 'start', args: [projectId, operationId] })
      refused(operationId)
      const undoId = nextId('9700')
      const bulkJobId = nextId('9600')
      undos.set(undoId, { polls: 0, operationId, bulkJobId })
      const target = api.list.find((item) => item.id === operationId)
      if (target) {
        target.undoneBy = undoId
        target.undoable = false
        target.reason = 'OPERATION_ALREADY_UNDONE'
      }
      api.list.unshift(
        fakeOperation({
          id: undoId,
          kind: 'undo',
          bulkJobId,
          action: 'history.undo',
          createdAt: new Date().toISOString(),
          status: 'running',
          undoOf: operationId,
          undoable: false,
          reason: 'UNDO_NOT_UNDOABLE',
        }),
      )
      return { undoId, bulkJobId, preview: countReport(api.report) }
    },
    async undo(projectId, undoId, cursor) {
      api.calls.push({ method: 'undo', args: [projectId, undoId, cursor ?? null] })
      const run = undos.get(undoId)
      if (!run) throw new HistoryApiError(404, 'UNDO_NOT_FOUND')
      run.polls += 1
      const total = new Set(
        api.report
          .filter((item) => item.entityType !== MERGE_SECTION_ENTITY)
          .map((item) => `${item.entityType}:${item.entityId}`),
      ).size
      const done = run.polls > api.undoSteps
      const processed = done ? total : Math.min(total, run.polls)
      const items = done ? api.report : []
      const progress: UndoProgress = {
        id: undoId,
        actorId: 'user-1',
        target: { operationId: run.operationId },
        bulkJobId: run.bulkJobId,
        status: done ? 'done' : 'running',
        total,
        processed,
        failure: null,
        startedAt: '2026-11-21T09:00:00.000Z',
        finishedAt: done ? '2026-11-21T09:01:00.000Z' : null,
        counts: countReport(items),
        items: items.map(
          (item): UndoReportRow => ({ ...structuredClone(item), title: item.title ?? null }),
        ),
        nextCursor: null,
      }
      if (done) {
        const row = api.list.find((item) => item.id === undoId)
        if (row) row.status = 'done'
      }
      return progress
    },
    async people(projectId) {
      api.calls.push({ method: 'people', args: [projectId] })
      return structuredClone(api.members)
    },
    async organization(projectId, id) {
      api.calls.push({ method: 'organization', args: [projectId, id] })
      const name = api.organizations[id]
      if (name === undefined) throw new HistoryApiError(404, 'ORGANIZATION_NOT_FOUND')
      return { name }
    },
  }
  return api
}
