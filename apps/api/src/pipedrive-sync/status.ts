import type { Database } from '@alpi/db'
import { type Kysely, type RawBuilder, sql } from 'kysely'
import { z } from 'zod'
import { pipedriveIds } from '../contacts/contacts.ts'
import {
  decodePageCursor,
  encodePageCursor,
  isoMicros,
  type PagePosition,
} from '../filters/page.ts'
import { LOAD_ENTITIES } from './entities.ts'
import { FILES_STATE_ENTITY } from './files.ts'
import { HISTORY_STATE_ENTITY } from './history-state.ts'
import { INCOMPLETE_LIST, LIST_ENTITY } from './issues.ts'
import { DEAL_COPY, type LeftRecords, leftRecords } from './left-records.ts'
import { PIPEDRIVE_SOURCE } from './links.ts'
import { RECONCILE_STATE_ENTITY } from './reconcile.ts'
import { listSkippedPipelines } from './routes.ts'

// Состояние синхронизации с Pipedrive для администратора проекта (тикет crm-pipedrive-sync/21;
// spec.md, «API», «День перехода» — 0 расхождений и 0 блокирующих проблем).
//
// - Всё читается в транзакции проекта запроса (`c.var.db`, RLS): проблемы проекта — только его
//   строки pipedrive_issue; ссылки воронок и этапов — его external_link. Таблицы аккаунта
//   (project, pipedrive_cursor, pipedrive_route, pipedrive_inbox) роль приложения читает и так;
//   курсоры, итог сверки и очередь вебхука показываются только проекту в зеркале (и
//   администратору системы): проекту вне зеркала они не относятся.
// - Проблемы без проекта (`project_id is null`: NO_ROUTE, UNKNOWN_USER, USER_KEEPS_ACCESS…),
//   строки отчёта сверки по воронкам без маршрута, числа сверки по сущностям и её неудачные
//   записи — дело аккаунта, а не проекта: только администратору системы (`systemOwner`), через
//   функцию аккаунта pipedrive_account_issues (0059) и строку `reconcile` pipedrive_cursor.
// - Отчёт сверки проекта — строки итога сверки (reconcile.ts, pipeline-report.ts) по воронкам,
//   чей маршрут ведёт в этот проект. Строки воронок другого проекта сюда не попадают.
// - В ответах только id, коды, числа и время: ни имён, ни названий, ни телефонов, ни email.

/** Опроса не было дольше — предупреждение POLL_STALE (п. 4 тикета). */
export const POLL_STALE_MS = 60 * 60 * 1000
/** Вебхук молчит дольше — предупреждение WEBHOOK_SILENT (п. 4 тикета). */
export const WEBHOOK_SILENT_MS = 24 * 60 * 60 * 1000

/**
 * Строки pipedrive_cursor с ходом фоновой загрузки (тикеты 19 и 20): `backfill_state` —
 * `{ done, total }` (числа; остальные ключи состояния здесь не читаются). Строки нет или в ней
 * нет обоих чисел — загрузка не начиналась (null).
 */
export const BACKFILL_ENTITIES = {
  history: HISTORY_STATE_ENTITY,
  files: FILES_STATE_ENTITY,
} as const

/**
 * Курсоры, по которым считается последний опрос: все сущности опроса, кроме полей — их описания
 * опрос читает раз в час (poll.ts, FIELDS_EVERY_MS), и время их курсора отстаёт.
 */
const POLL_ENTITIES = LOAD_ENTITIES.filter((name) => name !== 'field')

export type SyncWarning = 'POLL_STALE' | 'WEBHOOK_SILENT'

/** Открытые проблемы одного кода. */
export interface IssueCount {
  code: string
  open: number
  blocking: number
}

/** Открытые проблемы: всего, блокирующих и по кодам. */
export interface IssueSummary {
  open: number
  blocking: number
  codes: IssueCount[]
}

/** Число и сумма сделок (в копейках/центах). */
export interface DealTotals {
  count: number
  cents: number
}

/** Строка отчёта сверки: этап и валюта, Pipedrive и CRM рядом, разница (CRM − Pipedrive). */
export interface ReportRow {
  /** id воронки и этапа Pipedrive. */
  pipelineId: number | null
  stageId: number
  /** id воронки и этапа CRM по ссылке Pipedrive в проекте; null — ссылки нет. */
  crmPipelineId: string | null
  crmStageId: string | null
  currency: string
  pipedrive: DealTotals
  crm: DealTotals
  /** null — числа и суммы совпадают. */
  diff: DealTotals | null
}

/** Отчёт последней сверки проекта. */
export interface SyncReport {
  at: string
  rows: ReportRow[]
  /** Строк с разницей. */
  differences: number
}

export interface BackfillProgress {
  done: number
  total: number
}

/** Запись, которую сверка не прочитала или не записала: сущность, id Pipedrive и код. */
export interface SyncFailure {
  entity: string
  id: string
  code: string
}

/** Часть аккаунта — только администратору системы. */
export interface AccountStatus {
  issues: IssueSummary
  /** Строки отчёта сверки по воронкам без маршрута (и сделки без воронки). */
  unroutedRows: ReportRow[]
  /** Неудачные записи последней сверки (первые FAILED_IN_REPORT) и их общее число. */
  failed: SyncFailure[]
  failedTotal: number
}

export interface SyncStatus {
  mirror: boolean
  lastPollAt: string | null
  lastReconcileAt: string | null
  lastWebhookAt: string | null
  warnings: SyncWarning[]
  issues: IssueSummary
  report: SyncReport | null
  backfill: { history: BackfillProgress | null; files: BackfillProgress | null }
  account: AccountStatus | null
}

const totalsSchema = z.object({ count: z.number().int(), cents: z.number().int() })
const pipelineRowSchema = z.object({
  pipelineId: z.number().int().nullable(),
  stageId: z.number().int(),
  currency: z.string(),
  pipedrive: totalsSchema,
  crm: totalsSchema,
})
const failureSchema = z.object({
  entity: z.string(),
  id: z.union([z.number(), z.string()]),
  code: z.string(),
})
/** Итог сверки в `backfill_state` строки `reconcile` (reconcile.ts, saveReport). */
const reconcileStateSchema = z.object({
  at: z.string(),
  pipelines: z.array(z.unknown()).catch([]),
  failed: z.array(z.unknown()).catch([]),
  failedTotal: z.number().int().optional(),
})
const progressSchema = z.object({
  done: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
})

const iso = (value: Date | string | null | undefined) =>
  value ? new Date(value).toISOString() : null

/** Элементы массива, прошедшие схему: чужая или испорченная строка итога не роняет экран. */
function valid<T>(schema: z.ZodType<T>, items: unknown[]): T[] {
  return items.flatMap((item) => {
    const parsed = schema.safeParse(item)
    return parsed.success ? [parsed.data] : []
  })
}

type Db = Kysely<Database>

/**
 * Состояние синхронизации проекта `projectId` (`db` — транзакция проекта запроса).
 * `systemOwner` — добавить часть аккаунта.
 */
export async function readSyncStatus(
  db: Db,
  projectId: string,
  { systemOwner, now }: { systemOwner: boolean; now: Date },
): Promise<SyncStatus> {
  const project = await db
    .selectFrom('project')
    .select('pipedrive_mirror')
    .where('id', '=', projectId)
    .executeTakeFirst()
  const mirror = project?.pipedrive_mirror === true
  // Таблицы аккаунта (курсоры, итог сверки, очередь вебхука) — общие на все проекты (spec.md,
  // «Модель данных»): проекту вне зеркала они не относятся и не показываются, кроме
  // администратора системы.
  const shared = mirror || systemOwner
  const cursors = shared
    ? await db
        .selectFrom('pipedrive_cursor')
        .select(['entity', 'last_poll_at', 'last_full_at', 'backfill_state'])
        .where('entity', 'in', [
          ...POLL_ENTITIES,
          RECONCILE_STATE_ENTITY,
          ...Object.values(BACKFILL_ENTITIES),
        ])
        .execute()
    : []
  const byEntity = new Map(cursors.map((c) => [c.entity, c]))
  // Последний полный опрос: самое раннее из времён опроса сущностей (опрос, оборвавшийся
  // посередине, сдвинул только первые).
  const polls = cursors
    .filter((c) => (POLL_ENTITIES as readonly string[]).includes(c.entity))
    .flatMap((c) => (c.last_poll_at ? [new Date(c.last_poll_at).getTime()] : []))
  const lastPoll = polls.length > 0 ? new Date(Math.min(...polls)) : null
  const reconcile = byEntity.get(RECONCILE_STATE_ENTITY)
  const inbox = shared
    ? await db
        .selectFrom('pipedrive_inbox')
        .select((eb) => eb.fn.max('received_at').as('last'))
        .executeTakeFirst()
    : undefined
  const lastWebhook = inbox?.last ? new Date(inbox.last) : null

  const warnings: SyncWarning[] = []
  if (mirror && (lastPoll === null || now.getTime() - lastPoll.getTime() > POLL_STALE_MS)) {
    warnings.push('POLL_STALE')
  }
  // Вебхук включён, если от него хоть раз было событие (приёмник — эпик запуска).
  if (mirror && lastWebhook !== null && now.getTime() - lastWebhook.getTime() > WEBHOOK_SILENT_MS) {
    warnings.push('WEBHOOK_SILENT')
  }

  const state = reconcileStateSchema.safeParse(reconcile?.backfill_state)
  const rows = state.success ? valid(pipelineRowSchema, state.data.pipelines) : []
  const routes = new Map(
    (
      await db
        .selectFrom('pipedrive_route')
        .select(['pipedrive_pipeline_id', 'project_id'])
        .execute()
    ).map((r) => [r.pipedrive_pipeline_id, r.project_id]),
  )
  // Воронка из списка «не переносить» — решение владельца, а не забытый маршрут (тикет 31).
  const skipped = new Set(await listSkippedPipelines(db))
  const links = await crmLinks(db, projectId)
  const reportRow = (row: z.infer<typeof pipelineRowSchema>): ReportRow => {
    const diff = {
      count: row.crm.count - row.pipedrive.count,
      cents: row.crm.cents - row.pipedrive.cents,
    }
    return {
      pipelineId: row.pipelineId,
      stageId: row.stageId,
      crmPipelineId:
        row.pipelineId === null ? null : (links.pipeline.get(String(row.pipelineId)) ?? null),
      crmStageId: links.stage.get(String(row.stageId)) ?? null,
      currency: row.currency,
      pipedrive: row.pipedrive,
      crm: row.crm,
      diff: diff.count === 0 && diff.cents === 0 ? null : diff,
    }
  }
  const routeOf = (row: z.infer<typeof pipelineRowSchema>) =>
    row.pipelineId === null ? undefined : routes.get(row.pipelineId)
  const own = rows.filter((row) => routeOf(row) === projectId).map(reportRow)
  const report: SyncReport | null = state.success
    ? { at: state.data.at, rows: own, differences: own.filter((r) => r.diff !== null).length }
    : null

  const progress = (entity: string): BackfillProgress | null => {
    const parsed = progressSchema.safeParse(byEntity.get(entity)?.backfill_state)
    return parsed.success ? parsed.data : null
  }

  let account: AccountStatus | null = null
  if (systemOwner) {
    const failed = state.success ? valid(failureSchema, state.data.failed) : []
    account = {
      issues: await countIssues(db, sql`pipedrive_account_issues() where resolved_at is null`),
      unroutedRows: rows
        .filter((row) => routeOf(row) === undefined && !skipped.has(row.pipelineId ?? 0))
        .map(reportRow),
      failed: failed.map((f) => ({ entity: f.entity, id: String(f.id), code: f.code })),
      failedTotal: state.success ? (state.data.failedTotal ?? failed.length) : 0,
    }
  }

  return {
    mirror,
    lastPollAt: iso(lastPoll),
    lastReconcileAt: iso(reconcile?.last_full_at),
    lastWebhookAt: iso(lastWebhook),
    warnings,
    issues: await countIssues(
      db,
      sql`pipedrive_issue where project_id = ${projectId} and resolved_at is null`,
    ),
    report,
    backfill: {
      history: progress(BACKFILL_ENTITIES.history),
      files: progress(BACKFILL_ENTITIES.files),
    },
    account,
  }
}

/**
 * Открытые проблемы источника `from` (таблица или функция с условием) по кодам: блокирующие
 * коды первыми, дальше по числу и по коду.
 */
async function countIssues(db: Db, from: RawBuilder<unknown>): Promise<IssueSummary> {
  const { rows } = await sql<IssueCount>`
    select code, count(*)::int as open, (count(*) filter (where blocking))::int as blocking
    from ${from}
    group by code
  `.execute(db)
  const codes = rows.sort(
    (a, b) =>
      Number(b.blocking > 0) - Number(a.blocking > 0) ||
      b.open - a.open ||
      a.code.localeCompare(b.code),
  )
  return {
    open: codes.reduce((n, c) => n + c.open, 0),
    blocking: codes.reduce((n, c) => n + c.blocking, 0),
    codes,
  }
}

/** Открытая проблема в списке: только id, коды и время. */
export interface IssueItem {
  id: string
  /** Сущность Pipedrive: `deal`, `person`, `activity`… */
  entity: string
  /** id Pipedrive; у прежней копии сделки (CRM_RECORDS_LEFT) его может уже не быть — null. */
  pipedriveId: string | null
  code: string
  blocking: boolean
  /** Проблема аккаунта (без проекта) — видна только администратору системы. */
  account: boolean
  /** Неполный список (INCOMPLETE_LIST): скольких записей с живой копией в CRM в нём не было; иначе null. */
  missing: number | null
  /** Созданное в CRM осталось у прежней копии сделки (CRM_RECORDS_LEFT): сколько чего; иначе null. */
  left: LeftRecords | null
  firstSeenAt: string
  lastSeenAt: string
}

export interface IssuePage {
  data: IssueItem[]
  next_cursor: string | null
}

/** Код проблемы — как проверка столбца `pipedrive_issue.code` (0059). */
export const ISSUE_CODE = /^[A-Z][A-Z0-9_]{0,63}$/

/** Сортировка списка проблем в курсоре (filters/page.ts): курсор другой выдачи не подходит. */
export const ISSUES_SORT = 'lastSeenAt:desc'

/** Курсор страницы проблем (`next_cursor`); неверный или чужой — undefined (400). */
export const decodeIssueCursor = (raw: string): PagePosition | undefined =>
  decodePageCursor(raw, ISSUES_SORT, 'timestamptz')

/**
 * Открытые проблемы проекта `projectId` (`db` — транзакция проекта), новые сверху по
 * `last_seen_at`; с `systemOwner` — и проблемы аккаунта. `code` — только этот код; `cursor` —
 * после этой строки. Страница — `limit` строк.
 */
export async function listIssues(
  db: Db,
  projectId: string,
  opts: {
    systemOwner: boolean
    code: string | null
    cursor: PagePosition | undefined
    limit: number
  },
): Promise<IssuePage> {
  const columns = sql`id, entity, pipedrive_id, code, blocking, first_seen_at, last_seen_at`
  const accountPart = opts.systemOwner
    ? sql`union all select ${columns}, true as account from pipedrive_account_issues()
        where resolved_at is null`
    : sql``
  const { rows } = await sql<{
    id: string
    entity: string
    pipedrive_id: string
    code: string
    blocking: boolean
    account: boolean
    first_seen_at: Date
    last_seen_at: Date
    cursor_at: string
    missing: number | null
  }>`
    select i.*, ${isoMicros('i.last_seen_at')} as cursor_at,
      case when i.account and i.code = ${INCOMPLETE_LIST} then
        (select (c.backfill_state ->> i.pipedrive_id)::int from pipedrive_cursor c
          where c.entity = ${LIST_ENTITY}) end as missing
    from (
      select ${columns}, false as account from pipedrive_issue
      where project_id = ${projectId} and resolved_at is null
      ${accountPart}
    ) i
    where (${opts.code}::text is null or i.code = ${opts.code})
      and ${
        opts.cursor
          ? sql`(i.last_seen_at, i.id) < (${opts.cursor.v}::timestamptz, ${opts.cursor.id}::uuid)`
          : sql`true`
      }
    order by i.last_seen_at desc, i.id desc
    limit ${opts.limit + 1}
  `.execute(db)
  const items = rows.slice(0, opts.limit)
  const last = items.at(-1)
  // Проблема прежней копии стоит под id сделки CRM: показываются номер сделки и что у неё сейчас.
  // Номера нет, если сделку объединили в Pipedrive: он перешёл к победителю.
  const copies = items.filter((r) => r.entity === DEAL_COPY).map((r) => r.pipedrive_id)
  const numbers = await pipedriveIds(db, 'deal', copies)
  const left = await leftRecords(db, copies)
  return {
    data: items.map((r) => ({
      id: r.id,
      entity: r.entity === DEAL_COPY ? 'deal' : r.entity,
      pipedriveId:
        r.entity === DEAL_COPY
          ? (numbers.get(r.pipedrive_id)?.toString() ?? null)
          : r.pipedrive_id,
      code: r.code,
      blocking: r.blocking,
      account: r.account,
      missing: r.missing,
      left: left.get(r.pipedrive_id) ?? null,
      firstSeenAt: r.first_seen_at.toISOString(),
      lastSeenAt: r.last_seen_at.toISOString(),
    })),
    next_cursor:
      rows.length > opts.limit && last
        ? encodePageCursor(ISSUES_SORT, { v: last.cursor_at, id: last.id })
        : null,
  }
}

/** Воронки и этапы CRM проекта по id Pipedrive (ссылки external_link). */
async function crmLinks(db: Db, projectId: string) {
  const rows = await db
    .selectFrom('external_link')
    .select(['entity_type', 'external_id', 'entity_id'])
    .where('project_id', '=', projectId)
    .where('source', '=', PIPEDRIVE_SOURCE)
    .where('entity_type', 'in', ['pipeline', 'stage'])
    .execute()
  const pipeline = new Map<string, string>()
  const stage = new Map<string, string>()
  for (const r of rows)
    (r.entity_type === 'pipeline' ? pipeline : stage).set(r.external_id, r.entity_id)
  return { pipeline, stage }
}
