import { type Database, withProject } from '@alpi/db'
import {
  INBOUND_OUTCOMES,
  type InboundChannel,
  type InboundOutcome,
  type InboundRequestView,
  type Page,
  type ProblemDetails,
  parseRegistration,
  type RegistrationAccepted,
  type RegistrationErrorCode,
  type RolePermissions,
  registrationEventId,
} from '@alpi/shared'
import { type Kysely, sql } from 'kysely'
import { ok } from '../contacts/http.ts'
import { closedDealIds } from '../deals/scope.ts'
import { decodePageCursor, encodePageCursor } from '../filters/page.ts'
import { retryBusy } from '../http/busy-retry.ts'
import { problemBody } from '../http/problem.ts'
import type { IntakeSource } from './auth.ts'
import type { StoredFieldIssue } from './deal-fields.ts'
import { fieldIssuesFor } from './field-view.ts'
import { type ProcessResult, processRegistration } from './process.ts'

// Журнал входящих (тикет crm-intake/06; пункт 38, ADR 0006): каждый входящий запрос приёма с
// сырым телом и итогом — 30 дней (ночная очистка — jobs/inbound-purge.ts). 401 (ключ) и 429
// (лимит) сюда не пишутся: до проекта запрос не дошёл или источник сам превысил лимит
// (решено без владельца — подтвердить).
//
// - Принятый запрос и повтор пишутся той же транзакцией, что обработка: строка журнала есть
//   ровно тогда, когда есть их данные.
// - Ошибка обработки (отказ или сбой) откатывает транзакцию обработки целиком; строка с ошибкой
//   и сырым телом пишется отдельной транзакцией после отката — данных нет, строка есть.
//   Взаимная блокировка — не ошибка заявки: обработка повторяется той же
//   транзакцией (http/busy-retry.ts); откат попытки снимает и пару «источник, event_id».
// - «Провести заново» (intake/replay.ts) зовёт ту же handleRegistration с `replayOf`.

/** Канал журнала для регистраций. */
export const REGISTRATION_CHANNEL: InboundChannel = 'intake.registration'

/** Строка журнала для записи. */
export interface InboundEntry {
  channel: InboundChannel
  sourceId: string
  statusCode: number
  outcome: InboundOutcome
  errorCode: string | null
  eventId: string | null
  body: string
  result: Record<string, unknown> | null
  warnings: readonly string[]
  /** Значения, не попавшие в поля сделки (тикет crm-intake/16); у просмотра вебинара их нет. */
  fieldIssues?: readonly StoredFieldIssue[]
  replayOf: string | null
}

/** Символ NUL: в text PostgreSQL его не сохранить — в журнале он заменяется на U+FFFD. */
const NUL = String.fromCharCode(0)
const REPLACEMENT = String.fromCharCode(0xfffd)

/** Пишет строку журнала транзакцией проекта `trx` (и для просмотров вебинара, webinar.ts). */
export async function writeInbound(
  trx: Kysely<Database>,
  projectId: string,
  entry: InboundEntry,
): Promise<string> {
  const { id } = await trx
    .insertInto('inbound_request')
    .values({
      project_id: projectId,
      channel: entry.channel,
      intake_source_id: entry.sourceId,
      status_code: entry.statusCode,
      outcome: entry.outcome,
      error_code: entry.errorCode,
      event_id: entry.eventId,
      body: entry.body.replaceAll(NUL, REPLACEMENT),
      result: entry.result === null ? null : JSON.stringify(entry.result),
      warnings: [...entry.warnings],
      field_issues: JSON.stringify(entry.fieldIssues ?? []),
      replay_of: entry.replayOf,
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  return id
}

/** Ответ на входящую регистрацию: код, тело и строка журнала. */
export interface IntakeAnswer {
  status: number
  outcome: InboundOutcome
  body: RegistrationAccepted | ProblemDetails
  journalId: string
}

type ProcessRefusal = Extract<ProcessResult, { ok: false }>

/** Отказ обработки: бросается из транзакции, чтобы откатить всё, что она успела записать. */
class ProcessingRefusal extends Error {
  readonly refusal: ProcessRefusal

  constructor(refusal: ProcessRefusal) {
    super(refusal.code)
    this.refusal = refusal
  }
}

/** Тело запроса как JSON; не JSON — undefined. */
export function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown
  } catch {
    return undefined
  }
}

/**
 * Регистрация от источника `source` с сырым телом `raw`: разбор, обработка, строка журнала.
 * `replayOf` — строка журнала, которую проводят заново.
 */
export async function handleRegistration(
  db: Kysely<Database>,
  source: IntakeSource,
  raw: string,
  options: { replayOf?: string } = {},
): Promise<IntakeAnswer> {
  const body = parseJson(raw)
  const entry = {
    channel: REGISTRATION_CHANNEL,
    sourceId: source.id,
    // Та же функция, что в разборе тела: проведение строки заново находит ту же регистрацию.
    eventId: registrationEventId(body),
    body: raw,
    replayOf: options.replayOf ?? null,
  }
  const failed = async (status: number, code: RegistrationErrorCode): Promise<IntakeAnswer> => {
    const journalId = await withProject(db, source.projectId, (trx) =>
      writeInbound(trx, source.projectId, {
        ...entry,
        statusCode: status,
        outcome: 'error',
        errorCode: code,
        result: null,
        warnings: [],
      }),
    )
    return { status, outcome: 'error', body: problemBody(status, code), journalId }
  }

  const parsed = parseRegistration(body)
  if (!parsed.ok) return failed(400, parsed.code)
  try {
    return await withProject(db, source.projectId, async (trx) => {
      const done = await retryBusy(trx, async () => {
        const processed = await processRegistration(trx, source, parsed.value)
        if (!processed.ok) throw new ProcessingRefusal(processed)
        return ok(processed)
      })
      if (!done.ok) throw new Error('записи заняты: попытки кончились')
      const result = done.value
      const journalId = await writeInbound(trx, source.projectId, {
        ...entry,
        statusCode: result.status,
        outcome: result.outcome,
        errorCode: null,
        result: {
          registration_id: result.body.registration_id,
          contact_id: result.body.contact_id,
          deal_id: result.body.deal_id,
        },
        warnings: result.body.warnings,
        fieldIssues: result.fieldIssues,
      })
      return { status: result.status, outcome: result.outcome, body: result.body, journalId }
    })
  } catch (error) {
    if (error instanceof ProcessingRefusal) {
      return failed(error.refusal.status, error.refusal.code)
    }
    console.error(`приём регистрации источника ${source.id}: сбой обработки`, error)
    return failed(500, 'INTERNAL')
  }
}

// ---- Чтение журнала --------------------------------------------------------------------------

/** Сортировка журнала источника: новые сверху. */
const INBOUND_SORT = 'receivedAt:desc'

/** Курсор, фильтр итога и размер страницы журнала источника. */
export interface InboundQuery {
  limit: number
  cursor?: string
  outcome?: string
}

/**
 * Страница журнала входящих источника `sourceId` (новые сверху), с телом запроса; null —
 * неверный фильтр итога или курсор. Транзакция проекта: RLS отдаёт только свои строки. Поля сделки,
 * скрытые от роли с правами `permissions`, не названы (field-view.ts).
 */
export async function inboundPage(
  db: Kysely<Database>,
  permissions: RolePermissions,
  sourceId: string,
  query: InboundQuery,
): Promise<Page<InboundRequestView> | null> {
  const outcome = query.outcome
  if (outcome !== undefined && !INBOUND_OUTCOMES.some((value) => value === outcome)) return null
  const cursor =
    query.cursor === undefined
      ? undefined
      : decodePageCursor(query.cursor, INBOUND_SORT, 'timestamptz')
  if (query.cursor !== undefined && cursor === undefined) return null
  const { rows } = await sql<{
    id: string
    channel: InboundChannel
    intake_source_id: string | null
    received_at: Date
    status_code: number
    outcome: InboundOutcome
    error_code: string | null
    event_id: string | null
    body: string
    result: Record<string, unknown> | null
    warnings: string[]
    field_issues: StoredFieldIssue[]
    replay_of: string | null
    cursor_at: string
  }>`
    select id, channel, intake_source_id, received_at, status_code, outcome, error_code,
      event_id, body, result, warnings, field_issues, replay_of,
      to_char(received_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as cursor_at
    from inbound_request
    where intake_source_id = ${sourceId}
      and ${outcome === undefined ? sql`true` : sql`outcome = ${outcome}`}
      and ${
        cursor ? sql`(received_at, id) < (${cursor.v}::timestamptz, ${cursor.id}::uuid)` : sql`true`
      }
    order by received_at desc, id desc
    limit ${query.limit + 1}
  `.execute(db)
  const page = rows.slice(0, query.limit)
  const last = page.at(-1)
  const issues = await fieldIssuesFor(
    { db, permissions },
    page.map((row) => row.field_issues),
  )
  // Источник в открытой роли воронке, а сделку с тех пор могли увести в закрытую: её id ответ не
  // называет (тикет crm-build/33).
  const dealOf = (row: (typeof page)[number]) =>
    typeof row.result?.deal_id === 'string' ? row.result.deal_id : null
  const closed = await closedDealIds(db, permissions.pipelines, page.map(dealOf))
  return {
    data: page.map((row, i) => ({
      id: row.id,
      channel: row.channel,
      sourceId: row.intake_source_id,
      receivedAt: new Date(row.received_at).toISOString(),
      statusCode: row.status_code,
      outcome: row.outcome,
      errorCode: row.error_code,
      eventId: row.event_id,
      body: row.body,
      result: closed.has(dealOf(row) ?? '') ? { ...row.result, deal_id: null } : row.result,
      warnings: row.warnings,
      fieldIssues: issues[i] ?? [],
      replayOf: row.replay_of,
    })),
    next_cursor:
      rows.length > query.limit && last
        ? encodePageCursor(INBOUND_SORT, { v: last.cursor_at, id: last.id })
        : null,
  }
}
