import type { BulkJobStatus, Database } from '@alpi/db'
import {
  emptyUndoCounts,
  type Page,
  type PipelineAccess,
  UNDO_SKIP_REASONS,
  UNDO_WINDOW_DAYS,
  type UndoCounts,
  type UndoErrorCode,
  type UndoPreview,
  type UndoReportRow,
  type UndoSkipReason,
} from '@alpi/shared'
import { Hono } from 'hono'
import { type Kysely, sql } from 'kysely'
import { type Ctx, readLimit } from '../contacts/http.ts'
import {
  afterPosition,
  decodePageCursor,
  encodePageCursor,
  isoMicros,
  type PagePosition,
  timeKey,
} from '../filters/page.ts'
import { problem } from '../http/problem.ts'
import { type PermissionsEnv, requestAccess } from '../middleware/permissions.ts'
import { loadMemberAccess, type MemberAccess } from '../roles/access.ts'
import { withoutHiddenFields } from './hidden-fields.ts'
import { previewResponse } from './preview.ts'
import { recordsInTrash, recordTitles, titleKey } from './titles.ts'
import {
  type EnqueueUndo,
  HISTORY_UNDO_ACTION,
  mayUndo,
  previewUndo,
  startUndo,
  type UndoFailure,
  type UndoStarted,
} from './undo/engine.ts'
import type { UndoRegistry } from './undo/registry.ts'
import { aboutClosedDeal, MERGE_SECTION_ENTITY } from './undo/report.ts'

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
  items: UndoReportRow[]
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

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/** Сортировка списка операций и отчёта — для курсора (filters/page.ts). */
const OPERATIONS_SORT = 'createdAt:desc'
const ITEMS_SORT = 'createdAt:asc'

const iso = (value: Date | string | null) => (value === null ? null : new Date(value).toISOString())

/** Курсор `?cursor=` для сортировки `sort`: нет — null, неверный — undefined. */
function readCursor(c: Ctx, sort: string): PagePosition | null | undefined {
  const raw = c.req.query('cursor')
  if (raw === undefined) return null
  return decodePageCursor(raw, sort, 'timestamptz')
}

const invalidQuery = (c: Ctx, path: string) =>
  problem(c, 400, 'INVALID_HISTORY_QUERY' satisfies HistoryRouteErrorCode, { details: { path } })

/** Отказ движка — ответ RFC 9457 с его статусом и кодом. */
const refused = (c: Ctx, failure: UndoFailure) => problem(c, failure.status, failure.code)

/** Строка списка: задача массовой операции и её операция истории (если есть). */
interface OperationRow {
  bulk_job_id: string
  action: string
  initiator_id: string
  status: BulkJobStatus
  total: number | null
  processed: number
  failed: number
  created_at: Date | string
  created_key: string
  job_finished_at: Date | string | null
  operation_id: string | null
  operation_finished_at: Date | string | null
  undo_until: Date | string | null
  undone_by: string | null
  undo_of_id: string | null
  expired: boolean | null
}

/**
 * Можно ли откатить операцию строки — те же проверки и в том же порядке, что у запуска
 * (undo/engine.ts, resolveTarget); null — можно.
 */
function unavailable(
  row: OperationRow,
  access: MemberAccess | null,
  userId: string,
): UndoUnavailableReason | null {
  if (row.action === HISTORY_UNDO_ACTION) return 'UNDO_NOT_UNDOABLE'
  const { action, initiator_id: initiatorId } = row
  if (!mayUndo(access, userId, { kind: 'bulk', initiatorId, action })) {
    return 'UNDO_FORBIDDEN'
  }
  if (row.operation_id === null) {
    // Операцию истории создаёт первая запись: её нет у идущей операции, которая ещё ничего не
    // записала, у операции до выкладки эпика и у операции, которая ничего не изменила.
    return row.status === 'queued' || row.status === 'running'
      ? 'OPERATION_IN_PROGRESS'
      : 'NOTHING_TO_UNDO'
  }
  if (row.undone_by !== null) return 'OPERATION_ALREADY_UNDONE'
  if (row.operation_finished_at === null) return 'OPERATION_IN_PROGRESS'
  if (row.expired) return 'UNDO_EXPIRED'
  return null
}

function operationItem(
  row: OperationRow,
  access: MemberAccess | null,
  userId: string,
): HistoryOperationItem {
  const reason = unavailable(row, access, userId)
  return {
    id: row.operation_id,
    kind: row.action === HISTORY_UNDO_ACTION ? 'undo' : 'bulk',
    bulkJobId: row.bulk_job_id,
    action: row.action,
    initiatorId: row.initiator_id,
    status: row.status,
    total: row.total,
    processed: row.processed,
    failed: row.failed,
    createdAt: new Date(row.created_at).toISOString(),
    finishedAt: iso(row.job_finished_at),
    undoUntil: iso(row.undo_until),
    undoneBy: row.undone_by,
    undoOf: row.undo_of_id,
    undoable: reason === null,
    reason,
  }
}

/**
 * Массовые операции и откаты за `UNDO_WINDOW_DAYS` дней от завершения (идущие — от начала),
 * новые сверху. Список строится по задачам bulk_job: операция до выкладки эпика видна, но без
 * отката (id null).
 */
async function listOperations(c: Ctx) {
  const limit = readLimit(c.req.query('limit'))
  if (limit === undefined) return invalidQuery(c, 'limit')
  const cursor = readCursor(c, OPERATIONS_SORT)
  if (cursor === undefined) return invalidQuery(c, 'cursor')
  const db = c.var.db
  const userId = c.var.session.user.id
  const access = await loadMemberAccess(db, userId)
  let query = db
    .selectFrom('bulk_job as j')
    .leftJoin('history_operation as o', 'o.bulk_job_id', 'j.id')
    .select([
      'j.id as bulk_job_id',
      'j.action',
      'j.initiator_id',
      'j.status',
      'j.total',
      'j.processed',
      'j.failed',
      'j.created_at',
      isoMicros('j.created_at').as('created_key'),
      'j.finished_at as job_finished_at',
      'o.id as operation_id',
      'o.finished_at as operation_finished_at',
      'o.undo_until',
      'o.undone_by',
      'o.undo_of_id',
      sql<boolean | null>`o.undo_until < now()`.as('expired'),
    ])
    .where(
      sql<boolean>`coalesce(j.finished_at, j.created_at) >= now() - make_interval(days => ${UNDO_WINDOW_DAYS})`,
    )
    .orderBy('j.created_at', 'desc')
    .orderBy('j.id', 'desc')
    .limit(limit + 1)
  // Как список массовых операций (bulk/routes.ts): администратор — все, остальные — свои.
  if (!access?.isAdmin) query = query.where('j.initiator_id', '=', userId)
  if (cursor) query = query.where(afterPosition(timeKey('j.created_at'), 'desc', 'j.id', cursor))
  const rows: OperationRow[] = await query.execute()
  const page = rows.slice(0, limit)
  const last = page.at(-1)
  return c.json<HistoryOperationsPage>({
    data: page.map((row) => operationItem(row, access, userId)),
    next_cursor:
      rows.length > limit && last
        ? encodePageCursor(OPERATIONS_SORT, { v: last.created_key, id: last.bulk_job_id })
        : null,
  })
}

/**
 * Запрос ключа API — тоже операция истории, но её откатывают только за период (тикет 05):
 * маршруты отката массовой операции отвечают на неё 404. Остальное проверяет движок.
 */
async function isKeyRequest(db: Kysely<Database>, id: string): Promise<boolean> {
  if (!UUID.test(id)) return false
  const row = await db
    .selectFrom('history_operation')
    .select('kind')
    .where('id', '=', id)
    .executeTakeFirst()
  return row?.kind === 'api_key_request'
}

const notFoundOperation = (c: Ctx) => problem(c, 404, 'OPERATION_NOT_FOUND' satisfies UndoErrorCode)

/**
 * Итоги отчёта отката `undoId` подсчётом в базе (тот же смысл, что report.ts, countItems: раздел
 * слияний в числа не входит). Сделок воронок, закрытых роли, в числах нет.
 */
async function reportCounts(
  db: Kysely<Database>,
  undoId: string,
  pipelines: PipelineAccess,
): Promise<UndoCounts> {
  const counts = emptyUndoCounts()
  const groups = await db
    .selectFrom('history_undo_item')
    .select([
      sql<boolean>`field is null`.as('whole'),
      'outcome',
      'reason',
      sql<number>`count(*)::int`.as('n'),
    ])
    .where('undo_id', '=', undoId)
    .where('entity_type', '<>', MERGE_SECTION_ENTITY)
    .where(sql<boolean>`not ${aboutClosedDeal(pipelines)}`)
    .groupBy([sql`field is null`, 'outcome', 'reason'])
    .execute()
  for (const g of groups) {
    if (!g.whole) counts.fields[g.outcome] += g.n
    const reason = UNDO_SKIP_REASONS.find((r) => r === g.reason)
    if (reason) counts.skipped[reason] += g.n
  }
  // Запись вернулась, если у неё вернулось хотя бы одно поле или она целиком ушла в корзину.
  const { rows } = await sql<{ reverted: number; skipped: number }>`
    select count(*) filter (where r)::int as reverted, count(*) filter (where not r)::int as skipped
    from (
      select bool_or(outcome = 'reverted') as r from history_undo_item
      where undo_id = ${undoId} and entity_type <> ${MERGE_SECTION_ENTITY}
        and not ${aboutClosedDeal(pipelines)}
      group by entity_type, entity_id
    ) as records
  `.execute(db)
  counts.records = { reverted: rows[0]?.reverted ?? 0, skipped: rows[0]?.skipped ?? 0 }
  return counts
}

/**
 * Сколько сделок воронок, закрытых роли, уже в отчёте: из чисел хода они вычитаются. Раздела
 * слияний в этих числах нет.
 */
async function closedDealCount(
  db: Kysely<Database>,
  undoId: string,
  pipelines: PipelineAccess,
): Promise<number> {
  if (pipelines === 'all') return 0
  const { rows } = await sql<{ n: number }>`
    select count(distinct entity_id)::int as n from history_undo_item
    where undo_id = ${undoId} and entity_type <> ${MERGE_SECTION_ENTITY}
      and ${aboutClosedDeal(pipelines)}
  `.execute(db)
  return rows[0]?.n ?? 0
}

/** Прогресс и отчёт отката: тот, кто откатывает, и администратор; остальным — 404. */
async function undoProgress(c: Ctx) {
  const id = c.req.param('id') ?? ''
  const notFound = () => problem(c, 404, 'UNDO_NOT_FOUND' satisfies HistoryRouteErrorCode)
  if (!UUID.test(id)) return notFound()
  const limit = readLimit(c.req.query('limit'))
  if (limit === undefined) return invalidQuery(c, 'limit')
  const cursor = readCursor(c, ITEMS_SORT)
  if (cursor === undefined) return invalidQuery(c, 'cursor')
  const db = c.var.db
  const userId = c.var.session.user.id
  const undo = await db
    .selectFrom('history_operation as o')
    .innerJoin('bulk_job as j', 'j.id', 'o.bulk_job_id')
    .select([
      'o.id',
      'o.actor_id',
      'o.undo_of_id',
      'o.undo_api_key_id',
      'o.undo_from',
      'o.undo_to',
      'j.id as bulk_job_id',
      'j.status',
      'j.total',
      'j.processed',
      'j.failure',
      'j.started_at',
      'j.finished_at',
    ])
    .where('o.id', '=', id)
    .where('o.kind', '=', 'undo')
    .executeTakeFirst()
  // Чужой откат для не-администратора — как несуществующий: ответ не выдаёт, что он есть.
  if (!undo || (undo.actor_id !== userId && !(await loadMemberAccess(db, userId))?.isAdmin)) {
    return notFound()
  }
  const access = await requestAccess(c)
  if (!access) return notFound()
  const { pipelines } = access.permissions
  let items = db
    .selectFrom('history_undo_item')
    .selectAll()
    .select(isoMicros('created_at').as('created_key'))
    .where('undo_id', '=', id)
    .where(sql<boolean>`not ${aboutClosedDeal(pipelines)}`)
    .orderBy('created_at')
    .orderBy('id')
    .limit(limit + 1)
  if (cursor) items = items.where(afterPosition(timeKey('created_at'), 'asc', 'id', cursor))
  const rows = await items.execute()
  const page = rows.slice(0, limit)
  const last = page.at(-1)
  const titles = await recordTitles(
    c,
    page.map((row) => ({ entityType: row.entity_type, entityId: row.entity_id })),
  )
  const trashed = await recordsInTrash(
    c,
    page.flatMap((row) =>
      row.field === null && row.outcome === 'skipped'
        ? [{ entityType: row.entity_type, entityId: row.entity_id }]
        : [],
    ),
    titles,
  )
  const trashOf = (row: (typeof page)[number]): Pick<UndoReportRow, 'trash'> => {
    const trash = trashed.get(titleKey(row.entity_type, row.entity_id))
    return row.field === null && trash ? { trash } : {}
  }
  const report: UndoReportRow[] = page.map((row) => ({
    ...trashOf(row),
    entityType: row.entity_type,
    entityId: row.entity_id,
    title: titles.get(titleKey(row.entity_type, row.entity_id)) ?? null,
    field: row.field,
    outcome: row.outcome,
    reason: row.reason as UndoSkipReason | null,
    detail: row.detail,
    laterEdit:
      row.later_at === null
        ? null
        : {
            at: new Date(row.later_at).toISOString(),
            actorId: row.later_actor_id,
            apiKeyId: row.later_api_key_id,
            intakeSourceId: row.later_intake_source_id,
          },
    mergedIntoId: row.merged_into_id,
  }))
  const closed = await closedDealCount(db, id, pipelines)
  return c.json<UndoProgress>({
    id: undo.id,
    actorId: undo.actor_id ?? '',
    target: undo.undo_of_id
      ? { operationId: undo.undo_of_id }
      : {
          apiKeyId: undo.undo_api_key_id ?? '',
          from: iso(undo.undo_from) ?? '',
          to: iso(undo.undo_to) ?? '',
        },
    bulkJobId: undo.bulk_job_id,
    status: undo.status,
    total: undo.total === null ? null : undo.total - closed,
    processed: Math.max(0, undo.processed - closed),
    failure: undo.failure,
    startedAt: iso(undo.started_at),
    finishedAt: iso(undo.finished_at),
    counts: await reportCounts(db, id, pipelines),
    items: await withoutHiddenFields(c, report),
    next_cursor:
      rows.length > limit && last
        ? encodePageCursor(ITEMS_SORT, { v: last.created_key, id: last.id })
        : null,
  })
}

/** Маршруты `/v1/history`. */
export function historyRoutes({ undo, enqueue }: HistoryDeps) {
  return new Hono<PermissionsEnv>()
    .get('/operations', listOperations)
    .post('/operations/:id/undo/preview', async (c) => {
      const db = c.var.db
      const operationId = c.req.param('id')
      if (await isKeyRequest(db, operationId)) return notFoundOperation(c)
      // Предпросмотр делает транзакцию только на чтение (previewUndo): в точке сохранения, чтобы
      // после него запрос мог дописать своё (строку Idempotency-Key, http/idempotency.ts).
      await sql`savepoint undo_preview`.execute(db)
      const result = await previewUndo(db, undo, {
        actorId: c.var.session.user.id,
        target: { operationId },
      })
      await sql`rollback to savepoint undo_preview`.execute(db)
      await sql`release savepoint undo_preview`.execute(db)
      return result.ok
        ? c.json<UndoPreview>(await previewResponse(c, result.value))
        : refused(c, result)
    })
    .post('/operations/:id/undo', async (c) => {
      const db = c.var.db
      const operationId = c.req.param('id')
      if (await isKeyRequest(db, operationId)) return notFoundOperation(c)
      const result = await startUndo(
        db,
        undo,
        { actorId: c.var.session.user.id, target: { operationId }, ip: c.var.clientIp },
        enqueue,
      )
      return result.ok ? c.json<UndoStartedResponse>(result.value, 202) : refused(c, result)
    })
    .get('/undos/:id', undoProgress)
}
