import { type Database, withProject } from '@alpi/db'
import { type Kysely, sql, type Transaction } from 'kysely'
import { z } from 'zod'
import { pipedriveIds } from '../contacts/contacts.ts'
import type { PipedriveClient, PipedriveSyncClient } from '../pipedrive-filters/client.ts'
import { withSyncProject } from './context.ts'
import { calendarDate } from './deals.ts'
import { lostReasonId } from './dictionaries.ts'
import { isNotFound } from './entities.ts'
import { customValueMapper, fetchPdFields, type PdField } from './fields.ts'
import { flushIssues, newIssues } from './issues.ts'
import { findLinked, type PipedriveEntityType } from './links.ts'
import { pdTime } from './pd-schema.ts'
import {
  isPipedriveStop,
  mirrorProjects,
  oneRecord,
  type RecordFailure,
  readCursors,
} from './poll.ts'
import { ensureOwner, fetchUsers, type SyncedUser } from './users.ts'

// История сделок из changelog Pipedrive (тикет crm-pipedrive-sync/19; ADR 0008; spec.md, «Модель
// данных», «Лимиты API»).
//
// - По сделке — `GET /v1/deals/{id}/changelog` (курсор, 20 токенов за страницу). Строка changelog
//   → строка change_log сделки: поле — код поля CRM (системное — SYSTEM_FIELDS, пользовательское —
//   `custom.<код>` по ссылке `field`, fields.ts), значения — как их пишет CRM (id этапов,
//   контактов, вариантов CRM), время и автор — из Pipedrive. Автор — участник проекта сделки
//   (ensureOwner/ensureMember, users.ts; отключённый в Pipedrive — отключённым участником).
//   Поля без пары и значения, которым нет места в CRM, пропускаются и считаются в итоге.
// - Пишется только функциями базы pipedrive_replace_deal_history и
//   pipedrive_replace_stage_entries (миграция 0061): замена, а не добавление — повтор даёт те же
//   строки. Входы в этапы — смены stage_id (первый этап — со временем создания сделки) и текущий
//   этап; по ним работают условия фильтра «етап — був» и «увійшов на етап» (crm-filters/15).
// - Только проекты зеркала (`project.pipedrive_mirror`), только копия, для которой этот id
//   Pipedrive основной (`pipedriveIds`, тикет 03): после объединения в Pipedrive историю копии
//   пишет её основной id, а не id проигравшей.
// - Фоновая задача (jobs.ts, HISTORY_QUEUE) ночью: сделки от новых к старым (по id Pipedrive),
//   место остановки — `pipedrive_cursor.backfill_state` строки HISTORY_STATE_ENTITY. Предел —
//   доля дневного бюджета (PIPEDRIVE_SYNC_BACKGROUND_SHARE): клиент Pipedrive задачи получает
//   предел токенов на сегодня, запрос сверх него не уходит (PipedriveBudgetExceeded), задача
//   кончается и продолжает со следующей сделки при следующем запуске. Сделка, которую опрос или
//   сверка записали заново после её прохода (её update_time в Pipedrive новее), ставится в
//   очередь на повтор (queueDealHistory — точка в poll.ts и reconcile.ts).
// - Задача не берёт блокировку записи синхронизации (trySyncLock, context.ts): опрос и сверка
//   всегда идут первыми и не пропускаются из-за неё. Запись одной сделки — своя транзакция, в
//   которой функция базы блокирует строку сделки до замены (запись этой сделки опросом ждёт её,
//   и наоборот); участия авторов заводятся раньше, своими транзакциями.

/** Строка `pipedrive_cursor` с состоянием фоновой загрузки истории. */
export const HISTORY_STATE_ENTITY = 'deal_history'

/** Очередь pg-boss фоновой загрузки истории (jobs.ts). */
export const HISTORY_QUEUE = 'pipedrive-history'

/** Запуск ночью по Киеву: после ночной сверки (02:00) и очистки корзины (03:00). */
export const HISTORY_CRON = '30 3 * * *'

/**
 * Дневной бюджет токенов Pipedrive, от которого считается доля: оценка исследования
 * (docs/research/pipedrive-sync.md, 3.1 — Professional, около 30 мест, около 2,7 млн в сутки).
 */
export const DAILY_TOKENS = 2_700_000

/** Запросов в секунду у клиента задачи: вдвое меньше опроса — опрос и сверка идут первыми. */
export const HISTORY_REQUESTS_PER_SECOND = 5

/** Строк за вызов функции базы самое большее (миграция 0061, MAX_ROWS). */
export const HISTORY_MAX_ROWS = 10_000

/** Страниц changelog одной сделки самое большее (по 500 строк). */
const CHANGELOG_MAX_PAGES = 100

/** Сделок, которые проход берёт из базы за раз. */
const PASS_BATCH = 200

/** Строка changelog Pipedrive. */
export interface ChangelogEntry {
  /** Ключ поля: системное (`stage_id`, `value`…) или хэш пользовательского. */
  key: string
  before: unknown
  after: unknown
  at: Date
  /** id пользователя Pipedrive — автора; null — нет. */
  actor: number | null
}

const entrySchema = z.object({
  field_key: z.string().min(1),
  old_value: z.unknown().optional(),
  new_value: z.unknown().optional(),
  time: z.string(),
  actor_user_id: z.unknown().optional(),
})

/**
 * changelog сделки `dealId` по курсору; не той формы и без времени — пропускаются (`bad`).
 * Больше CHANGELOG_MAX_PAGES страниц — `truncated`. 404/410 — ошибка клиента (isNotFound).
 */
export async function fetchChangelog(
  client: Pick<PipedriveSyncClient, 'getAllCursor'>,
  dealId: number,
): Promise<{ entries: ChangelogEntry[]; bad: number; truncated: boolean }> {
  const entries: ChangelogEntry[] = []
  let bad = 0
  let pages = 0
  for await (const page of client.getAllCursor(`/v1/deals/${dealId}/changelog`)) {
    for (const raw of page) {
      const parsed = entrySchema.safeParse(raw)
      const at = parsed.success ? pdTime(parsed.data.time) : null
      if (!parsed.success || at === null) {
        bad++
        continue
      }
      entries.push({
        key: parsed.data.field_key,
        before: parsed.data.old_value ?? null,
        after: parsed.data.new_value ?? null,
        at,
        actor: intOf(parsed.data.actor_user_id),
      })
    }
    if (++pages >= CHANGELOG_MAX_PAGES) return { entries, bad, truncated: true }
  }
  return { entries, bad, truncated: false }
}

// ─── Значения changelog в вид CRM ────────────────────────────────────────────────────────────

/** Значение в вид CRM: null — пусто, undefined — места в CRM нет (строка пропускается). */
type Convert = (raw: unknown, m: MapContext) => unknown

interface MapContext {
  trx: Transaction<Database>
  /** Пользователи Pipedrive → учётные записи CRM. */
  users: ReadonlyMap<number, SyncedUser>
}

const empty = (raw: unknown) =>
  raw === null || raw === undefined || (typeof raw === 'string' && raw.trim() === '')

/** Целое id Pipedrive из числа или десятичной строки; иначе null. */
function intOf(raw: unknown): number | null {
  const n = typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw) : raw
  return typeof n === 'number' && Number.isSafeInteger(n) && n > 0 ? n : null
}

const text: Convert = (raw) =>
  empty(raw) ? null : typeof raw === 'string' || typeof raw === 'number' ? String(raw) : undefined

/** id записи CRM по ссылке `type` в проекте транзакции. */
const linked =
  (type: PipedriveEntityType): Convert =>
  async (raw, m) => {
    if (empty(raw)) return null
    const id = intOf(raw)
    return id === null ? undefined : ((await findLinked(m.trx, type, id)) ?? undefined)
  }

/** Время Pipedrive → ISO, как `wonAt` и `lostAt` в API. */
const time: Convert = (raw) => {
  if (empty(raw)) return null
  const at = typeof raw === 'string' ? pdTime(raw) : null
  return at === null ? undefined : at.toISOString()
}

const owner: Convert = (raw, m) => {
  if (empty(raw)) return null
  const id = intOf(raw)
  return id === null ? undefined : (m.users.get(id)?.userId ?? undefined)
}

/**
 * Системные поля сделки Pipedrive → поле CRM (имена API, как пишет сделку `deals/deals.ts`,
 * LOGGED_FIELDS) и значение в его виде. Остальные системные поля (`update_time`, `label`,
 * `visible_to`…) пары не имеют.
 */
const SYSTEM_FIELDS: Readonly<Record<string, { field: string; value: Convert }>> = {
  title: { field: 'title', value: text },
  value: {
    field: 'amount',
    // Как toDeal (deals.ts): пусто — 0, копейки округляются.
    value: (raw) => {
      if (empty(raw)) return 0
      const n = typeof raw === 'number' ? raw : Number(raw)
      return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : undefined
    },
  },
  currency: { field: 'currency', value: text },
  pipeline_id: { field: 'pipelineId', value: linked('pipeline') },
  stage_id: { field: 'stageId', value: linked('stage') },
  status: {
    field: 'status',
    value: (raw) => (raw === 'open' || raw === 'won' || raw === 'lost' ? raw : undefined),
  },
  user_id: { field: 'ownerId', value: owner },
  owner_id: { field: 'ownerId', value: owner },
  person_id: { field: 'primaryContactId', value: linked('contact') },
  org_id: { field: 'organizationId', value: linked('organization') },
  expected_close_date: {
    field: 'expectedCloseDate',
    value: (raw) => (empty(raw) ? null : (calendarDate(String(raw)) ?? undefined)),
  },
  won_time: { field: 'wonAt', value: time },
  lost_time: { field: 'lostAt', value: time },
  lost_reason: {
    field: 'lostReasonId',
    value: async (raw, m) =>
      empty(raw) ? null : ((await lostReasonId(m.trx, String(raw))) ?? undefined),
  },
}

/** Строка истории для pipedrive_replace_deal_history. */
export interface HistoryRow {
  occurred_at: string
  actor_id: string | null
  field: string
  before: unknown
  after: unknown
}

/** Вход в этап для pipedrive_replace_stage_entries. */
export interface StageEntry {
  stage_id: string
  entered_at: string
}

/** Почему строка changelog не стала строкой истории. */
export type SkipReason = 'no_field' | 'unmapped_value' | 'same_value' | 'truncated'

export interface MappedHistory {
  rows: HistoryRow[]
  entries: StageEntry[]
  skipped: Partial<Record<SkipReason, number>>
}

/**
 * changelog `entries` сделки `deal` (транзакция проекта копии) → строки истории и входы в этапы.
 * `actors` — автор Pipedrive → участник проекта (null — без автора).
 */
export async function mapChangelog(
  m: MapContext,
  fields: ReadonlyMap<string, PdField>,
  deal: { createdAt: Date },
  entries: readonly ChangelogEntry[],
  actors: ReadonlyMap<number, string | null>,
): Promise<MappedHistory> {
  const skipped: MappedHistory['skipped'] = {}
  const skip = (reason: SkipReason, n = 1) => {
    skipped[reason] = (skipped[reason] ?? 0) + n
  }
  const custom = customValueMapper(m.trx, 'deal', fields)
  // По времени; одно время — в порядке ответа.
  const ordered = [...entries].sort((a, b) => a.at.getTime() - b.at.getTime())
  const rows: HistoryRow[] = []
  const stages: { before: string | null; after: string; at: string }[] = []
  for (const entry of ordered) {
    let field: string
    let before: unknown
    let after: unknown
    const system = SYSTEM_FIELDS[entry.key]
    if (system) {
      field = system.field
      before = await system.value(entry.before, m)
      after = await system.value(entry.after, m)
    } else {
      const was = await custom(entry.key, entry.before)
      const now = await custom(entry.key, entry.after)
      if (was === null || now === null) {
        skip('no_field')
        continue
      }
      field = `custom.${now.code}`
      before = was.value
      after = now.value
    }
    if (before === undefined || after === undefined) {
      skip('unmapped_value')
      continue
    }
    if (JSON.stringify(before) === JSON.stringify(after)) {
      skip('same_value')
      continue
    }
    const at = entry.at.toISOString()
    rows.push({
      occurred_at: at,
      actor_id: entry.actor === null ? null : (actors.get(entry.actor) ?? null),
      field,
      before,
      after,
    })
    if (field === 'stageId' && typeof after === 'string') {
      stages.push({ before: typeof before === 'string' ? before : null, after, at })
    }
  }
  // Первый этап — до первой смены, со временем создания сделки; затем каждая смена.
  const entriesOut: StageEntry[] = []
  const first = stages[0]
  if (first?.before) {
    entriesOut.push({ stage_id: first.before, entered_at: deal.createdAt.toISOString() })
  }
  for (const s of stages) entriesOut.push({ stage_id: s.after, entered_at: s.at })
  // Больше предела функции — остаются самые новые.
  if (rows.length > HISTORY_MAX_ROWS) skip('truncated', rows.length - HISTORY_MAX_ROWS)
  return {
    rows: rows.slice(-HISTORY_MAX_ROWS),
    entries: entriesOut.slice(-HISTORY_MAX_ROWS),
    skipped,
  }
}

// ─── Запись истории сделки ───────────────────────────────────────────────────────────────────

/** Пользователи Pipedrive → учётные записи CRM по email (их заводит проход пользователей). */
export async function syncedUsers(
  db: Kysely<Database>,
  client: PipedriveClient,
): Promise<Map<number, SyncedUser>> {
  const users = await fetchUsers(client)
  const emails = users.flatMap((u) => (u.email === null ? [] : [u.email]))
  const accounts =
    emails.length === 0
      ? []
      : await db.selectFrom('user').select(['id', 'email']).where('email', 'in', emails).execute()
  const byEmail = new Map(accounts.map((a) => [a.email, a.id]))
  const map = new Map<number, SyncedUser>()
  for (const u of users) {
    const userId = u.email === null ? undefined : byEmail.get(u.email)
    if (userId) map.set(u.id, { pipedriveId: u.id, userId, active: u.active, created: false })
  }
  return map
}

/** Что нужно записи истории на весь запуск. */
export interface HistoryContext {
  db: Kysely<Database>
  /** Проекты зеркала: история пишется только в них. */
  projects: ReadonlySet<string>
  users: ReadonlyMap<number, SyncedUser>
  /** Описания пользовательских полей сделок. */
  fields: ReadonlyMap<string, PdField>
  /** Участник проекта для автора: `<проект>:<id Pipedrive>` → `user.id` или null. */
  members: Map<string, string | null>
}

/**
 * Участник проекта `projectId` для автора Pipedrive `pdUserId` (ensureOwner — ensureMember и
 * его проблемы) — своей транзакцией, раньше записи истории; на запуск — один раз.
 */
async function member(
  ctx: HistoryContext,
  projectId: string,
  pdUserId: number,
): Promise<string | null> {
  const key = `${projectId}:${pdUserId}`
  if (ctx.members.has(key)) return ctx.members.get(key) ?? null
  // Учётной записи ещё нет (пользователь появился после прохода пользователей) — без автора;
  // проблемы аккаунта ставит и снимает проход пользователей, а не история.
  if (!ctx.users.has(pdUserId)) return null
  const issues = newIssues()
  const { ownerId } = await withSyncProject(ctx.db, projectId, (trx) =>
    ensureOwner(trx, projectId, pdUserId, ctx.users, issues),
  )
  await flushIssues(ctx.db, issues)
  ctx.members.set(key, ownerId)
  return ownerId
}

/** Итог записи истории одной сделки по проектам. */
export interface DealHistoryWrite {
  projectId: string
  dealId: string
  rows: number
  entries: number
  skipped: MappedHistory['skipped']
}

/**
 * История сделки Pipedrive `pdDealId` из `changelog` — во все копии проектов зеркала, для которых
 * этот id основной. Копии нет — пустой список.
 */
export async function writeDealHistory(
  ctx: HistoryContext,
  pdDealId: number,
  entries: readonly ChangelogEntry[],
): Promise<DealHistoryWrite[]> {
  const copies: { projectId: string; dealId: string }[] = []
  for (const projectId of [...ctx.projects].sort()) {
    const dealId = await withProject(ctx.db, projectId, async (trx) => {
      const id = await findLinked(trx, 'deal', pdDealId)
      if (id === null) return null
      const main = (await pipedriveIds(trx, 'deal', [id])).get(id)
      return main === pdDealId ? id : null
    })
    if (dealId !== null) copies.push({ projectId, dealId })
  }
  const authors = [...new Set(entries.flatMap((e) => (e.actor === null ? [] : [e.actor])))]
  const out: DealHistoryWrite[] = []
  for (const { projectId, dealId } of copies) {
    const actors = new Map<number, string | null>()
    for (const pdUserId of authors) actors.set(pdUserId, await member(ctx, projectId, pdUserId))
    const written = await withSyncProject(ctx.db, projectId, async (trx) => {
      const deal = await trx
        .selectFrom('deal')
        .select('created_at')
        .where('id', '=', dealId)
        .executeTakeFirst()
      if (!deal) return null
      const mapped = await mapChangelog(
        { trx, users: ctx.users },
        ctx.fields,
        { createdAt: new Date(deal.created_at) },
        entries,
        actors,
      )
      await sql`
        select pipedrive_replace_deal_history(${dealId}::uuid, ${JSON.stringify(mapped.rows)}::jsonb)
      `.execute(trx)
      const { rows } = await sql<{ n: number }>`
        select pipedrive_replace_stage_entries(${dealId}::uuid, ${JSON.stringify(mapped.entries)}::jsonb) as n
      `.execute(trx)
      return { mapped, entries: rows[0]?.n ?? 0 }
    })
    if (written === null) continue
    out.push({
      projectId,
      dealId,
      rows: written.mapped.rows.length,
      entries: written.entries,
      skipped: written.mapped.skipped,
    })
  }
  return out
}

// ─── Состояние фоновой загрузки ──────────────────────────────────────────────────────────────

/** `pipedrive_cursor.backfill_state` строки HISTORY_STATE_ENTITY. */
export interface HistoryState {
  /**
   * Наименьший id Pipedrive, до которого дошёл проход (от новых к старым): сделки с id не меньше
   * — пройдены или в работе. null — проход не начинался.
   */
  after: number | null
  /** Проход дошёл до самой старой сделки: пройдены все. */
  complete: boolean
  /** Сделки на повтор (id Pipedrive): записаны заново после своего прохода или не дописаны. */
  retry: number[]
  /** Отказ Pipedrive по сделке (403, 500) в этом запуске — в `retry` следующего запуска. */
  failed: number[]
  /** Сделка в работе: оборванная запись (остановка, падение процесса) — снова в `retry`. */
  inFlight: number | null
  /** Сутки (UTC, ГГГГ-ММ-ДД) и израсходованные за них токены задачи. */
  day: string | null
  spent: number
}

const stateSchema = z.object({
  after: z.number().int().positive().nullable().catch(null),
  complete: z.boolean().catch(false),
  retry: z.array(z.number().int().positive()).catch([]),
  failed: z.array(z.number().int().positive()).catch([]),
  inFlight: z.number().int().positive().nullable().catch(null),
  day: z.string().nullable().catch(null),
  spent: z.number().nonnegative().catch(0),
})

const EMPTY_STATE: HistoryState = {
  after: null,
  complete: false,
  retry: [],
  failed: [],
  inFlight: null,
  day: null,
  spent: 0,
}

function readState(raw: unknown): HistoryState {
  if (raw === null || typeof raw !== 'object') return { ...EMPTY_STATE }
  return stateSchema.parse({ ...EMPTY_STATE, ...raw })
}

/**
 * Меняет состояние одной транзакцией со строкой под блокировкой: задача и опрос (queueDealHistory)
 * не затирают изменения друг друга. `change` вернул null — без записи.
 */
async function updateState(
  db: Kysely<Database>,
  change: (state: HistoryState) => HistoryState | null,
): Promise<HistoryState> {
  return db.transaction().execute(async (trx) => {
    const row = await trx
      .selectFrom('pipedrive_cursor')
      .select('backfill_state')
      .where('entity', '=', HISTORY_STATE_ENTITY)
      .forUpdate()
      .executeTakeFirst()
    const state = readState(row?.backfill_state ?? null)
    const next = change(state)
    if (next === null) return state
    const json = JSON.stringify(next)
    await trx
      .insertInto('pipedrive_cursor')
      .values({ entity: HISTORY_STATE_ENTITY, backfill_state: json })
      .onConflict((oc) => oc.column('entity').doUpdateSet({ backfill_state: json }))
      .execute()
    return next
  })
}

/** Состояние фоновой загрузки истории (для отчёта и тестов). */
export async function historyState(db: Kysely<Database>): Promise<HistoryState> {
  return updateState(db, () => null)
}

/**
 * Точка опроса и сверки (poll.ts, reconcile.ts): сделки `pdDealIds`, записанные заново после
 * своего прохода истории, — в очередь на повтор. Сделка ещё не пройдена — её история и так
 * прочитается проходом позже.
 */
export async function queueDealHistory(
  db: Kysely<Database>,
  pdDealIds: Iterable<number>,
): Promise<number> {
  const ids = [...new Set(pdDealIds)].filter((id) => Number.isSafeInteger(id) && id > 0)
  if (ids.length === 0) return 0
  let queued = 0
  await updateState(db, (state) => {
    const { after, complete } = state
    if (after === null && !complete) return null
    const present = new Set(state.retry)
    const add = ids.filter((id) => (complete || id >= (after ?? 0)) && !present.has(id))
    queued = add.length
    return add.length === 0 ? null : { ...state, retry: [...state.retry, ...add] }
  })
  return queued
}

// ─── Фоновая задача ──────────────────────────────────────────────────────────────────────────

/** Клиент задачи: чтение Pipedrive и счёт расхода. */
export type HistoryClient = Pick<PipedriveSyncClient, 'get' | 'getAll' | 'getAllCursor' | 'budget'>

export interface HistoryJobOptions {
  /** Роль приложения. */
  db: Kysely<Database>
  /** Клиент Pipedrive с пределом токенов `maxTokens` (остаток доли на сегодня). */
  client(maxTokens: number): HistoryClient
  /** Доля дневного бюджета, % (PIPEDRIVE_SYNC_BACKGROUND_SHARE). */
  share: number
  /** Дневной бюджет токенов; по умолчанию DAILY_TOKENS. */
  dailyTokens?: number
  now: () => Date
  log: (message: string) => void
}

export interface HistoryResult {
  /**
   * `done` — пройдены все сделки и очередь повтора; `budget` — израсходована доля суток (или
   * Pipedrive остановил расход), продолжение — следующим запуском; `no-mirror` — проектов в
   * зеркале нет; `no-load` — первичной загрузки не было.
   */
  status: 'done' | 'budget' | 'no-mirror' | 'no-load'
  /** Исходы по сделкам: `written`, `no_copy`, `not_found`. */
  deals: Record<string, number>
  /** Сделки, которые Pipedrive не отдал (403, 500): повтор — следующим запуском. */
  failed: RecordFailure[]
  /** Записано строк истории и входов в этапы (по всем копиям). */
  rows: number
  entries: number
  /** Пропущенные строки changelog по причине. */
  skipped: Partial<Record<SkipReason | 'bad_entry', number>>
  /** Израсходовано токенов этим запуском. */
  spent: number
}

const utcDay = (at: Date) => at.toISOString().slice(0, 10)

/**
 * Следующая сделка прохода — наибольший id Pipedrive сделок проектов зеркала меньше `after`;
 * сделок не осталось — null.
 */
async function nextBatch(
  db: Kysely<Database>,
  projects: ReadonlySet<string>,
  after: number | null,
): Promise<number[]> {
  const ids = new Set<number>()
  for (const projectId of projects) {
    const rows = await withProject(db, projectId, (trx) => {
      let query = trx
        .selectFrom('external_link')
        .select(sql<string>`external_id::bigint`.as('id'))
        .where('entity_type', '=', 'deal')
        .where('source', '=', 'pipedrive')
        .where('external_id', '~', '^[1-9][0-9]{0,15}$')
      if (after !== null) query = query.where(sql<boolean>`external_id::bigint < ${after}`)
      return query.orderBy(sql`external_id::bigint`, 'desc').limit(PASS_BATCH).execute()
    })
    for (const r of rows) ids.add(Number(r.id))
  }
  return [...ids].sort((a, b) => b - a).slice(0, PASS_BATCH)
}

/**
 * Фоновая загрузка истории сделок: очередь повтора, затем проход от новых сделок к старым, пока
 * не израсходована доля суток. Только проекты зеркала и после первичной загрузки.
 */
export async function runHistory(opts: HistoryJobOptions): Promise<HistoryResult> {
  const { db, log } = opts
  const result: HistoryResult = {
    status: 'done',
    deals: {},
    failed: [],
    rows: 0,
    entries: 0,
    skipped: {},
    spent: 0,
  }
  const projects = await mirrorProjects(db)
  if (projects.size === 0) return { ...result, status: 'no-mirror' }
  if (!(await readCursors(db)).has('deal')) {
    log('История Pipedrive пропущена: первичной загрузки не было (pipedrive-sync load)')
    return { ...result, status: 'no-load' }
  }
  const day = utcDay(opts.now())
  // Оборванная прошлым запуском сделка и не прочитанные им — снова в очередь повтора.
  const start = await updateState(db, (s) => ({
    ...s,
    retry: [...new Set([...(s.inFlight === null ? [] : [s.inFlight]), ...s.retry, ...s.failed])],
    failed: [],
    inFlight: null,
    day,
    spent: s.day === day ? s.spent : 0,
  }))
  const allowance =
    Math.floor(((opts.dailyTokens ?? DAILY_TOKENS) * opts.share) / 100) - start.spent
  if (allowance <= 0) {
    log(`История Pipedrive: доля суток (${opts.share} %) уже израсходована; продолжение завтра`)
    return { ...result, status: 'budget' }
  }
  const client = opts.client(allowance)
  const spent = () => client.budget().spent
  const add = (outcome: string) => {
    result.deals[outcome] = (result.deals[outcome] ?? 0) + 1
  }
  const finish = (s: HistoryState, inFlight: number | null, retry = s.retry): HistoryState => ({
    ...s,
    retry,
    inFlight,
    spent: start.spent + spent(),
  })

  let current: number | null = null
  try {
    const ctx: HistoryContext = {
      db,
      projects,
      users: await syncedUsers(db, client),
      fields: new Map((await fetchPdFields(client, 'deal')).map((f) => [f.key, f])),
      members: new Map(),
    }
    let batch: number[] = []
    for (;;) {
      // Сначала очередь повтора (взятая сделка — `inFlight`: между сделками он пуст), потом проход.
      const state = await updateState(db, (s) =>
        s.retry.length === 0 ? null : finish(s, s.retry[0] ?? null, s.retry.slice(1)),
      )
      let id = state.inFlight
      if (id === null) {
        if (state.complete) break
        if (batch.length === 0) batch = await nextBatch(db, projects, state.after)
        const next = batch.shift()
        if (next === undefined) {
          await updateState(db, (s) => ({ ...finish(s, null), complete: true }))
          break
        }
        id = next
        await updateState(db, (s) => ({ ...finish(s, next), after: next }))
      }
      current = id
      const dealId = id
      const outcome = await oneRecord(result.failed, 'deal', dealId, async () => {
        let read: Awaited<ReturnType<typeof fetchChangelog>>
        try {
          read = await fetchChangelog(client, dealId)
        } catch (error) {
          if (isNotFound(error)) return 'not_found'
          throw error
        }
        if (read.bad > 0) result.skipped.bad_entry = (result.skipped.bad_entry ?? 0) + read.bad
        if (read.truncated) result.skipped.truncated = (result.skipped.truncated ?? 0) + 1
        const written = await writeDealHistory(ctx, dealId, read.entries)
        for (const w of written) {
          result.rows += w.rows
          result.entries += w.entries
          for (const [reason, n] of Object.entries(w.skipped) as [SkipReason, number][]) {
            result.skipped[reason] = (result.skipped[reason] ?? 0) + n
          }
        }
        return written.length === 0 ? 'no_copy' : 'written'
      })
      current = null
      if (outcome === null) {
        // Отказ Pipedrive по этой сделке (403, 500) — на повтор следующим запуском (`failed`
        // переходит в `retry` в начале запуска: этот запуск её больше не берёт).
        await updateState(db, (s) => ({
          ...finish(s, null),
          failed: s.failed.includes(dealId) ? s.failed : [...s.failed, dealId],
        }))
      } else {
        add(outcome)
        await updateState(db, (s) => finish(s, null))
      }
    }
  } catch (error) {
    // Остановка расхода (доля суток, дневной лимит, блокировка) или сбой: сделка в работе — на
    // повтор.
    const stop = isPipedriveStop(error)
    const id = current
    await updateState(db, (s) =>
      finish(s, null, id === null || s.retry.includes(id) ? s.retry : [id, ...s.retry]),
    )
    if (!stop) throw error
    result.status = 'budget'
    log(
      `История Pipedrive: остановлено — ${error instanceof Error ? error.name : 'стоп'}; продолжение следующим запуском`,
    )
  }
  result.spent = spent()
  return result
}
