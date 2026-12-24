import { type Database, withProject } from '@alpi/db'
import { type Kysely, sql, type Transaction } from 'kysely'
import { z } from 'zod'
import { pipedriveIds } from '../contacts/contacts.ts'
import { MAX_AMOUNT, MAX_TITLE_LENGTH } from '../deals/store.ts'
import {
  type PipedriveClient,
  PipedriveError,
  PipedriveRedirect,
  type PipedriveSyncClient,
  PipedriveTimeout,
  PipedriveUnavailable,
} from '../pipedrive-filters/client.ts'
import { sqlState } from '../roles/roles.ts'
import { withSyncProject } from './context.ts'
import { calendarDate } from './deals.ts'
import { lostReasonId } from './dictionaries.ts'
import { isNotFound, pipedriveStatus } from './entities.ts'
import { customValueMapper, fetchPdFields, isEmpty, type PdField, pdInt } from './fields.ts'
import {
  HISTORY_MAX_ATTEMPTS,
  HISTORY_RETRY_LIMIT,
  type HistoryFailure,
  type HistoryLastRun,
  type HistoryState,
  historyState,
  type StreakEntry,
  undoStreak,
  updateState,
  utcDay,
} from './history-state.ts'
import { flushIssues, newIssues } from './issues.ts'
import { findLinked, type PipedriveEntityType } from './links.ts'
import { pdTime } from './pd-schema.ts'
import {
  isPipedriveStop,
  mirrorProjects,
  pipedriveEndsPass,
  type RecordFailure,
  readCursors,
} from './poll.ts'
import {
  ensureOwner,
  fetchUsers,
  linkedAccounts,
  type PipedriveUser,
  type SyncedUser,
} from './users.ts'

// История сделок из changelog Pipedrive (тикет crm-pipedrive-sync/19; ADR 0008; spec.md, «Модель
// данных», «Лимиты API»).
//
// - По сделке — `GET /v1/deals/{id}/changelog` (курсор, 20 токенов за страницу). Строка changelog
//   → строка change_log сделки: поле — код поля CRM (системное — SYSTEM_FIELDS, пользовательское —
//   `custom.<код>` по ссылке `field`, fields.ts), значения — как их пишет CRM (id этапов,
//   контактов, вариантов CRM; сумма и название — по правилам toDeal), время и автор — из
//   Pipedrive. Автор — участник проекта сделки (ensureOwner/ensureMember, users.ts; отключённый в
//   Pipedrive — отключённым участником). Поля без пары и значения, которым нет места в CRM,
//   пропускаются и считаются в итоге.
// - Пишется только функциями базы pipedrive_replace_deal_history и
//   pipedrive_replace_stage_entries (миграция 0061): замена, а не добавление — повтор даёт те же
//   строки. Входы в этапы — каждая сопоставленная сторона смены stage_id (первый этап — со
//   временем создания сделки) и текущий этап; по ним работают условия фильтра «етап — був» и
//   «увійшов на етап» (crm-filters/15).
// - Только проекты зеркала (`project.pipedrive_mirror`; список — заново перед каждой сделкой,
//   функции базы тоже отказывают вне зеркала), только копия, для которой этот id Pipedrive
//   основной (`pipedriveIds`, тикет 03): после объединения в Pipedrive историю копии пишет её
//   основной id, а не id проигравшей.
// - Фоновая задача (jobs.ts, PIPEDRIVE_QUEUES.history) ночью: сделки от новых к старым (по id
//   Pipedrive), место остановки — `pipedrive_cursor.backfill_state` (history-state.ts). Предел —
//   доля дневного бюджета (PIPEDRIVE_SYNC_BACKGROUND_SHARE): клиент Pipedrive задачи получает
//   предел токенов на сегодня, запрос сверх него не уходит (PipedriveBudgetExceeded), задача
//   кончается и продолжает со следующей сделки при следующем запуске. Сделка, которую опрос или
//   сверка записали заново после её прохода, ставится в очередь на повтор (queueDealHistory).
// - Отказ по одной сделке (ответ Pipedrive, ошибка базы) — в итоге с кодом и на повтор следующим
//   запуском, не больше HISTORY_MAX_ATTEMPTS раз; запуск идёт дальше. Запуск обрывается только
//   остановкой расхода, недействительным токеном, сетью и потерей соединения с базой.
// - Задача не берёт блокировку записи синхронизации (trySyncLock, context.ts): опрос и сверка не
//   пропускаются из-за неё. Запросы всех задач одного токена идут через общий порядок
//   (createRateGate, jobs.ts): вместе — не больше 10 в секунду, у задачи истории своих — не больше
//   HISTORY_REQUESTS_PER_SECOND. Запись одной сделки — своя транзакция, в которой функция базы
//   блокирует строку сделки до замены; участия авторов заводятся раньше, своими транзакциями.

/** Запуск ночью по Киеву: после ночной сверки (02:00) и очистки корзины (03:00). */
export const HISTORY_CRON = '30 3 * * *'

/**
 * Дневной бюджет токенов Pipedrive, от которого считается доля: оценка исследования
 * (docs/research/pipedrive-sync.md, 3.1 — Professional, около 30 мест, около 2,7 млн в сутки).
 */
export const DAILY_TOKENS = 2_700_000

/**
 * Запросов в секунду у клиента задачи: половина общего всплеска токена (createRateGate) — опрос
 * и сверка, идущие одновременно, получают остальное.
 */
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

/** Без символа U+0000: в jsonb его нет (22P05), в старых значениях Pipedrive встречается. */
function clean(value: unknown): unknown {
  if (typeof value === 'string') return value.replaceAll('\u0000', '')
  if (Array.isArray(value)) return value.map(clean)
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clean(v)]))
  }
  return value
}

/** Положительный id Pipedrive или null. */
function positiveId(raw: unknown): number | null {
  const id = pdInt(raw)
  return id !== null && id > 0 ? id : null
}

/**
 * changelog сделки `dealId` по курсору; не той формы и без времени — пропускаются (`bad`).
 * Страниц больше CHANGELOG_MAX_PAGES — читаются первые, `truncated`. 404/410 — ошибка клиента
 * (isNotFound).
 */
export async function fetchChangelog(
  client: Pick<PipedriveSyncClient, 'getAllCursor'>,
  dealId: number,
): Promise<{ entries: ChangelogEntry[]; bad: number; truncated: boolean }> {
  const entries: ChangelogEntry[] = []
  let bad = 0
  let pages = 0
  for await (const page of client.getAllCursor(`/v1/deals/${dealId}/changelog`)) {
    // Пришла страница сверх предела — значит, их больше: она не читается.
    if (pages >= CHANGELOG_MAX_PAGES) return { entries, bad, truncated: true }
    pages++
    for (const raw of page) {
      const parsed = entrySchema.safeParse(raw)
      const at = parsed.success ? pdTime(parsed.data.time) : null
      if (!parsed.success || at === null) {
        bad++
        continue
      }
      entries.push({
        key: parsed.data.field_key,
        before: clean(parsed.data.old_value ?? null),
        after: clean(parsed.data.new_value ?? null),
        at,
        actor: positiveId(parsed.data.actor_user_id),
      })
    }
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
  /** id сделки Pipedrive: пустое название — `Pipedrive <id>`, как у toDeal. */
  pdDealId: number
}

const text: Convert = (raw) =>
  isEmpty(raw) ? null : typeof raw === 'string' || typeof raw === 'number' ? String(raw) : undefined

/** id записи CRM по ссылке `type` в проекте транзакции. */
const linked =
  (type: PipedriveEntityType): Convert =>
  async (raw, m) => {
    if (isEmpty(raw)) return null
    const id = positiveId(raw)
    return id === null ? undefined : ((await findLinked(m.trx, type, id)) ?? undefined)
  }

/** Время Pipedrive → ISO, как `wonAt` и `lostAt` в API. */
const time: Convert = (raw) => {
  if (isEmpty(raw)) return null
  const at = typeof raw === 'string' ? pdTime(raw) : null
  return at === null ? undefined : at.toISOString()
}

const owner: Convert = (raw, m) => {
  if (isEmpty(raw)) return null
  const id = positiveId(raw)
  return id === null ? undefined : (m.users.get(id)?.userId ?? undefined)
}

/**
 * Системные поля сделки Pipedrive → поле CRM (имена API, как пишет сделку `deals/deals.ts`,
 * LOGGED_FIELDS) и значение в его виде. Остальные системные поля (`update_time`, `label`,
 * `visible_to`…) пары не имеют.
 */
const SYSTEM_FIELDS: Readonly<Record<string, { field: string; value: Convert }>> = {
  title: {
    field: 'title',
    // Как toDeal (deals.ts): пусто — `Pipedrive <id>`, длиннее MAX_TITLE_LENGTH — обрезано.
    value: (raw, m) => {
      if (!isEmpty(raw) && typeof raw !== 'string' && typeof raw !== 'number') return undefined
      const title = isEmpty(raw) ? `Pipedrive ${m.pdDealId}` : String(raw).trim()
      return title.length > MAX_TITLE_LENGTH ? title.slice(0, MAX_TITLE_LENGTH).trimEnd() : title
    },
  },
  value: {
    field: 'amount',
    // Как toDeal (deals.ts): пусто — 0, копейки округляются, меньше 0 или больше MAX_AMOUNT — 0.
    value: (raw) => {
      if (isEmpty(raw)) return 0
      const n = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw) : Number.NaN
      if (Number.isNaN(n)) return undefined
      const amount = Math.round(n * 100) / 100
      return Number.isFinite(amount) && amount >= 0 && amount <= MAX_AMOUNT ? amount : 0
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
    value: (raw) => (isEmpty(raw) ? null : (calendarDate(String(raw)) ?? undefined)),
  },
  won_time: { field: 'wonAt', value: time },
  lost_time: { field: 'lostAt', value: time },
  lost_reason: {
    field: 'lostReasonId',
    value: async (raw, m) =>
      isEmpty(raw) ? null : ((await lostReasonId(m.trx, String(raw))) ?? undefined),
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
  /** Смены этапа: сопоставленные стороны (несопоставленная — null). */
  const stages: { before: string | null; after: string | null; at: string }[] = []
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
    const at = entry.at.toISOString()
    // Входы в этапы — по каждой стороне отдельно: этап, удалённый в Pipedrive или из воронки
    // другого проекта, не выбрасывает вход в сопоставленный этап другой стороны.
    if (field === 'stageId' && before !== after) {
      stages.push({
        before: typeof before === 'string' ? before : null,
        after: typeof after === 'string' ? after : null,
        at,
      })
    }
    if (before === undefined || after === undefined) {
      skip('unmapped_value')
      continue
    }
    if (JSON.stringify(before) === JSON.stringify(after)) {
      skip('same_value')
      continue
    }
    rows.push({
      occurred_at: at,
      actor_id: entry.actor === null ? null : (actors.get(entry.actor) ?? null),
      field,
      before,
      after,
    })
  }
  // Первый этап — до первой смены, со временем создания сделки; затем каждая смена.
  const entriesOut: StageEntry[] = []
  const first = stages[0]?.before
  if (first) entriesOut.push({ stage_id: first, entered_at: deal.createdAt.toISOString() })
  for (const s of stages) if (s.after) entriesOut.push({ stage_id: s.after, entered_at: s.at })
  // Больше предела функции — остаются самые новые.
  if (rows.length > HISTORY_MAX_ROWS) skip('truncated', rows.length - HISTORY_MAX_ROWS)
  return {
    rows: rows.slice(-HISTORY_MAX_ROWS),
    entries: entriesOut.slice(-HISTORY_MAX_ROWS),
    skipped,
  }
}

// ─── Запись истории сделки ───────────────────────────────────────────────────────────────────

/**
 * Пользователи Pipedrive → учётные записи CRM по email без учёта регистра, а не нашлось — по прежней
 * ссылке, как upsertUser (их заводит проход пользователей).
 */
export async function syncedUsers(
  db: Kysely<Database>,
  client: PipedriveClient,
): Promise<Map<number, SyncedUser>> {
  const users = await fetchUsers(client)
  const emails = users.flatMap((u) => (u.email === null ? [] : [u.email.toLowerCase()]))
  const accounts =
    emails.length === 0
      ? []
      : await db
          .selectFrom('user')
          .select(['id', sql<string>`lower(email)`.as('email')])
          .where(sql<string>`lower(email)`, 'in', emails)
          .execute()
  const byEmail = new Map(accounts.map((a) => [a.email, a.id]))
  const idByEmail = (u: PipedriveUser) =>
    u.email === null ? undefined : byEmail.get(u.email.toLowerCase())
  const unknown = users.filter((u) => u.email !== null && !idByEmail(u)).map((u) => u.id)
  const linked = await db.transaction().execute((trx) => linkedAccounts(trx, unknown))
  const map = new Map<number, SyncedUser>()
  for (const u of users) {
    const userId = idByEmail(u) ?? linked.get(u.id)
    if (userId) map.set(u.id, { pipedriveId: u.id, userId, active: u.active, created: false })
  }
  return map
}

/** Что нужно записи истории на весь запуск. */
export interface HistoryContext {
  db: Kysely<Database>
  /** Проекты зеркала: история пишется только в них (задача обновляет перед каждой сделкой). */
  projects: ReadonlySet<string>
  users: ReadonlyMap<number, SyncedUser>
  /** Описания пользовательских полей сделок. */
  fields: ReadonlyMap<string, PdField>
  /** Участник проекта для автора: `<проект>:<id Pipedrive>` → `user.id` или null. */
  members: Map<string, string | null>
}

/**
 * Участник проекта `projectId` для автора Pipedrive `pdUserId` (ensureOwner — ensureMember и
 * его проблемы) — своей транзакцией, раньше записи истории; на запуск — один раз. Общий с
 * переносом файлов (автор файла, files.ts, тикет 20).
 */
export async function authorMember(
  ctx: Pick<HistoryContext, 'db' | 'users' | 'members'>,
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

/** Копия сделки в проекте зеркала. */
export interface DealCopy {
  projectId: string
  dealId: string
}

/** Копии сделки Pipedrive `pdDealId` в проектах зеркала, для которых этот id основной. */
export async function dealCopies(ctx: HistoryContext, pdDealId: number): Promise<DealCopy[]> {
  const copies: DealCopy[] = []
  for (const projectId of [...ctx.projects].sort()) {
    const dealId = await withProject(ctx.db, projectId, async (trx) => {
      const id = await findLinked(trx, 'deal', pdDealId)
      if (id === null) return null
      const main = (await pipedriveIds(trx, 'deal', [id])).get(id)
      return main === pdDealId ? id : null
    })
    if (dealId !== null) copies.push({ projectId, dealId })
  }
  return copies
}

/** Итог записи истории одной сделки по проектам. */
export interface DealHistoryWrite {
  projectId: string
  dealId: string
  rows: number
  entries: number
  skipped: MappedHistory['skipped']
}

/** История сделки Pipedrive `pdDealId` из `changelog` — в копии `copies` (dealCopies). */
export async function writeDealHistory(
  ctx: HistoryContext,
  pdDealId: number,
  copies: readonly DealCopy[],
  entries: readonly ChangelogEntry[],
): Promise<DealHistoryWrite[]> {
  const authors = [...new Set(entries.flatMap((e) => (e.actor === null ? [] : [e.actor])))]
  const out: DealHistoryWrite[] = []
  for (const { projectId, dealId } of copies) {
    const actors = new Map<number, string | null>()
    for (const pdUserId of authors)
      actors.set(pdUserId, await authorMember(ctx, projectId, pdUserId))
    const written = await withSyncProject(ctx.db, projectId, async (trx) => {
      const deal = await trx
        .selectFrom('deal')
        .select('created_at')
        .where('id', '=', dealId)
        .executeTakeFirst()
      if (!deal) return null
      const mapped = await mapChangelog(
        { trx, users: ctx.users, pdDealId },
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
   * зеркале нет (или не осталось); `no-load` — первичной загрузки не было.
   */
  status: 'done' | 'budget' | 'no-mirror' | 'no-load'
  /** Исходы по сделкам: `written`, `no_copy`, `not_found`. */
  deals: Record<string, number>
  /** Сделки, которые не удалось записать (HTTP_…, DB_…, ERROR): повтор — следующим запуском. */
  failed: RecordFailure[]
  /** Записано строк истории и входов в этапы (по всем копиям). */
  rows: number
  entries: number
  /** Пропущенные строки changelog по причине. */
  skipped: Partial<Record<SkipReason | 'bad_entry', number>>
  /** Израсходовано токенов этим запуском. */
  spent: number
}

/** Условие «ссылка на сделку Pipedrive с числовым id». */
const dealLinks = (trx: Transaction<Database>) =>
  trx
    .selectFrom('external_link')
    .where('entity_type', '=', 'deal')
    .where('source', '=', 'pipedrive')
    .where('external_id', '~', '^[1-9][0-9]{0,15}$')

/**
 * Следующая порция прохода — до PASS_BATCH наибольших id Pipedrive сделок проектов зеркала меньше
 * `after` (от новых к старым); сделок не осталось — пустой список.
 */
async function nextBatch(
  db: Kysely<Database>,
  projects: ReadonlySet<string>,
  after: number | null,
): Promise<number[]> {
  const ids = new Set<number>()
  for (const projectId of projects) {
    const rows = await withProject(db, projectId, (trx) => {
      let query = dealLinks(trx).select(sql<string>`external_id::bigint`.as('id'))
      if (after !== null) query = query.where(sql<boolean>`external_id::bigint < ${after}`)
      return query.orderBy(sql`external_id::bigint`, 'desc').limit(PASS_BATCH).execute()
    })
    for (const r of rows) ids.add(Number(r.id))
  }
  return [...ids].sort((a, b) => b - a).slice(0, PASS_BATCH)
}

/**
 * Ход прохода для страницы состояния (тикет 21): сделок всего и пройдено (id не меньше `after`, или
 * все после конца прохода) без сделок в отказах и в очереди повтора (история не записана или
 * отстаёт) — по ссылкам проектов зеркала. Оценка: копия сделки в двух проектах считается дважды.
 */
async function progress(
  db: Kysely<Database>,
  projects: ReadonlySet<string>,
  state: Pick<HistoryState, 'after' | 'complete' | 'failures' | 'retry'>,
): Promise<{ done: number; total: number }> {
  const failed = [...Object.keys(state.failures).map(Number), ...state.retry].filter(
    Number.isSafeInteger,
  )
  const passed = state.complete ? Number.MIN_SAFE_INTEGER : (state.after ?? Number.MAX_SAFE_INTEGER)
  let done = 0
  let total = 0
  for (const projectId of projects) {
    const row = await withProject(db, projectId, (trx) =>
      dealLinks(trx)
        .select([
          sql<string>`count(*)`.as('total'),
          sql<string>`count(*) filter (where external_id::bigint >= ${passed} and external_id::bigint <> all(${failed}::bigint[]))`.as(
            'done',
          ),
        ])
        .executeTakeFirst(),
    )
    total += Number(row?.total ?? 0)
    done += Number(row?.done ?? 0)
  }
  return { done: Math.min(done, total), total }
}

/**
 * Ошибка, после которой запуск не продолжается: остановка расхода (доля, лимит, блокировка
 * Cloudflare), недействительный токен, 429 без конца, сеть до Pipedrive (`pipedriveEndsPass`),
 * соединение с базой. Остальное — отказ по одной сделке: и ошибки Pipedrive без HTTP-кода
 * (таймаут, не JSON, не список, тот же курсор, повтор страниц) — они повторятся на той же
 * сделке, а не на соседней. Общая с переносом файлов (files.ts, тикет 20).
 */
export function isFatal(error: unknown): boolean {
  if (pipedriveEndsPass(error)) return true
  if (error instanceof PipedriveError) return false
  const code = sqlState(error)
  if (typeof code === 'string') {
    // Классы SQLSTATE 08 (соединение), 57P (остановка сервера), 53300 (нет соединений) и коды
    // сокета Node (ECONNRESET…).
    return /^(08|57P)/.test(code) || code === '53300' || /^E[A-Z]+$/.test(code)
  }
  return error instanceof Error && /Connection terminated/i.test(error.message)
}

/**
 * Код отказа по сделке: HTTP_<код> (Pipedrive), PD_UNAVAILABLE (сеть до Pipedrive), PD_TIMEOUT
 * (Pipedrive не ответил вовремя), PD_REDIRECT (скачивание перенаправлено не на разрешённый хост),
 * PD_PROTOCOL (ответ Pipedrive не того вида), DB_<SQLSTATE>
 * (база), ERROR (другое). Общий с переносом файлов (files.ts, тикет 20).
 */
export function failureCode(error: unknown): string {
  const status = pipedriveStatus(error)
  if (status !== null) return `HTTP_${status}`
  if (error instanceof PipedriveUnavailable) return 'PD_UNAVAILABLE'
  if (error instanceof PipedriveTimeout) return 'PD_TIMEOUT'
  if (error instanceof PipedriveRedirect) return 'PD_REDIRECT'
  if (error instanceof PipedriveError) return 'PD_PROTOCOL'
  const code = sqlState(error)
  return typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? `DB_${code}` : 'ERROR'
}

/**
 * Столько отказов подряд с кодом «Pipedrive не отвечает» (`PIPEDRIVE_DOWN_CODE`) — и задача
 * проверяет тот же метод Pipedrive на заведомо живой сделке (`pipedriveAnswers`): не ответил и
 * он — changelog Pipedrive лежит или подвис для всех, запуск обрывается без попыток сделкам
 * серии; ответил — виноваты сами сделки, проход идёт дальше.
 */
export const HISTORY_FAILURE_STREAK = 5
/**
 * Коды отказа, общие для всех сделок (и файлов, files.ts) при сбое Pipedrive: таймаут, ответ не
 * того вида, 5xx.
 */
export const PIPEDRIVE_DOWN_CODE = /^(PD_TIMEOUT|PD_PROTOCOL|HTTP_5\d\d)$/

/**
 * Запуск оборван серией отказов «Pipedrive не отвечает» (`HISTORY_FAILURE_STREAK` подряд), и
 * проверочный запрос тоже не прошёл.
 */
export class PipedriveNotResponding extends PipedriveError {
  override name = 'PipedriveNotResponding'
}

/**
 * Проверка после серии отказов: отвечает ли метод Pipedrive — запрос `probe` (история: одна
 * страница changelog сделки `lastGoodDeal`, чей changelog уже отвечал, а её нет — первые сделки
 * первого запуска — `GET /users`; файлы — files.ts). Через бюджет и общий ограничитель клиента.
 * Ответ с кодом меньше 500 (и 404: запись удалили) — жив (true); таймаут, 5xx, ответ не того вида
 * — нет (false). Ошибка, обрывающая проход (остановка расхода, 401, 429, сеть), и перенаправление
 * скачивания не на разрешённый хост (PipedriveRedirect: свой общий отказ, не «Pipedrive не
 * отвечает») — бросаются.
 */
export async function pipedriveAnswers(probe: () => Promise<unknown>): Promise<boolean> {
  try {
    await probe()
    return true
  } catch (error) {
    if (pipedriveEndsPass(error) || error instanceof PipedriveRedirect) throw error
    return !PIPEDRIVE_DOWN_CODE.test(failureCode(error))
  }
}

/**
 * Отмена серии (undoStreak, history-state.ts): отказы сделок серии — как до запуска, сделки из
 * очереди повтора — снова в её начало, место прохода (`after`) — до первой сделки серии из прохода.
 */
async function undoDealStreak(
  db: Kysely<Database>,
  streak: readonly StreakEntry<number | null>[],
  finish: (s: HistoryState, inFlight: number | null, retry?: number[]) => HistoryState,
): Promise<void> {
  await updateState(db, (s) => {
    const undone = undoStreak(s, streak)
    return {
      ...finish(s, null, undone.retry),
      failures: undone.failures,
      after: undone.first === undefined ? s.after : (undone.first.place ?? null),
    }
  })
}

/** Итог запуска и ход прохода (по проектам зеркала на конец запуска) — в состояние. */
async function recordRun(db: Kysely<Database>, run: HistoryLastRun): Promise<void> {
  const counts = await progress(db, await mirrorProjects(db), await historyState(db))
  await updateState(db, (s) => ({ ...s, ...counts, lastRun: run }))
}

/** Сделка `dealId`: копии, changelog и запись. Исход — `written`, `no_copy` или `not_found`. */
async function processDeal(
  ctx: HistoryContext,
  client: HistoryClient,
  dealId: number,
  result: HistoryResult,
): Promise<string> {
  // Копии — до запроса: сделка без копии в зеркале не стоит токенов.
  const copies = await dealCopies(ctx, dealId)
  if (copies.length === 0) return 'no_copy'
  let read: Awaited<ReturnType<typeof fetchChangelog>>
  try {
    read = await fetchChangelog(client, dealId)
  } catch (error) {
    if (isNotFound(error)) return 'not_found'
    throw error
  }
  if (read.bad > 0) result.skipped.bad_entry = (result.skipped.bad_entry ?? 0) + read.bad
  if (read.truncated) result.skipped.truncated = (result.skipped.truncated ?? 0) + 1
  const written = await writeDealHistory(ctx, dealId, copies, read.entries)
  for (const w of written) {
    result.rows += w.rows
    result.entries += w.entries
    for (const [reason, n] of Object.entries(w.skipped) as [SkipReason, number][]) {
      result.skipped[reason] = (result.skipped[reason] ?? 0) + n
    }
  }
  return written.length === 0 ? 'no_copy' : 'written'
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
  // Оборванная прошлым запуском сделка и не записанные им (меньше HISTORY_MAX_ATTEMPTS попыток) —
  // снова в очередь повтора.
  const begun = await updateState(db, (s) => {
    const again = Object.entries(s.failures)
      .filter(([, f]) => f.attempts < HISTORY_MAX_ATTEMPTS)
      .map(([id]) => Number(id))
    return {
      ...s,
      retry: [...new Set([...(s.inFlight === null ? [] : [s.inFlight]), ...s.retry, ...again])],
      inFlight: null,
      day,
      spent: s.day === day ? s.spent : 0,
    }
  })
  const counted = await progress(db, projects, begun)
  const start = await updateState(db, (s) => ({ ...s, ...counted }))
  const allowance =
    Math.floor(((opts.dailyTokens ?? DAILY_TOKENS) * opts.share) / 100) - start.spent
  if (allowance <= 0) {
    log(`История Pipedrive: доля суток (${opts.share} %) уже израсходована; продолжение завтра`)
    return { ...result, status: 'budget' }
  }
  const client = opts.client(allowance)
  const spent = () => client.budget().spent
  const finish = (s: HistoryState, inFlight: number | null, retry = s.retry): HistoryState => ({
    ...s,
    retry: retry.slice(0, HISTORY_RETRY_LIMIT),
    inFlight,
    spent: start.spent + spent(),
  })
  const lastRun = (status: string): HistoryLastRun => ({
    at: opts.now().toISOString(),
    status,
    deals: result.deals,
    failed: result.failed.length,
    rows: result.rows,
    entries: result.entries,
    skipped: result.skipped,
    spent: spent(),
  })

  try {
    const ctx: HistoryContext = {
      db,
      projects,
      users: await syncedUsers(db, client),
      fields: new Map((await fetchPdFields(client, 'deal')).map((f) => [f.key, f])),
      members: new Map(),
    }
    let batch: number[] = []
    // Подряд идущие отказы «Pipedrive не отвечает» (таймаут, ответ не того вида, 5xx).
    const streak: StreakEntry<number | null>[] = []
    for (;;) {
      // Сначала очередь повтора (взятая сделка — `inFlight`: между сделками он пуст), потом проход.
      const state = await updateState(db, (s) =>
        s.retry.length === 0 ? null : finish(s, s.retry[0] ?? null, s.retry.slice(1)),
      )
      let id = state.inFlight
      // Место прохода до этой сделки (undefined — сделка из очереди повтора).
      let passFrom: number | null | undefined
      if (id === null) {
        if (state.complete) break
        if (batch.length === 0) {
          batch = await nextBatch(db, ctx.projects, state.after)
          const counts = await progress(db, ctx.projects, state)
          await updateState(db, (s) => ({ ...s, ...counts }))
        }
        const next = batch.shift()
        if (next === undefined) {
          // done/total пересчитает recordRun (без сделок в отказах).
          await updateState(db, (s) => ({ ...finish(s, null), complete: true }))
          break
        }
        id = next
        await updateState(db, (s) => ({ ...finish(s, next), after: next }))
        passFrom = state.after
      }
      const dealId = id
      // Проект мог выйти из зеркала за время запуска (переход, тикет 22): список — заново.
      ctx.projects = await mirrorProjects(db)
      if (ctx.projects.size === 0) {
        await updateState(db, (s) => finish(s, null, [dealId, ...s.retry]))
        result.status = 'no-mirror'
        break
      }
      let failure: string | null = null
      let outcome: string | null = null
      try {
        outcome = await processDeal(ctx, client, dealId, result)
        result.deals[outcome] = (result.deals[outcome] ?? 0) + 1
      } catch (error) {
        if (isFatal(error)) throw error
        failure = failureCode(error)
      }
      const key = String(dealId)
      if (failure === null) {
        streak.length = 0
        // changelog сделки ответил — её changelog проверяет метод после серии отказов.
        const answered = outcome === 'written' || outcome === 'no_copy'
        await updateState(db, (s) => {
          const { [key]: _written, ...failures } = s.failures
          return {
            ...finish(s, null),
            failures,
            lastGoodDeal: answered ? dealId : s.lastGoodDeal,
          }
        })
        continue
      }
      // Отказ по этой сделке — в итоге и на повтор следующим запуском (этот её больше не
      // берёт), не больше HISTORY_MAX_ATTEMPTS раз.
      const code = failure
      let before: HistoryFailure | undefined
      result.failed.push({ entity: 'deal', id: dealId, code })
      await updateState(db, (s) => {
        before = s.failures[key]
        return {
          ...finish(s, null),
          failures: { ...s.failures, [key]: { code, attempts: (before?.attempts ?? 0) + 1 } },
        }
      })
      if (!PIPEDRIVE_DOWN_CODE.test(code)) {
        streak.length = 0
        continue
      }
      streak.push({ id: dealId, before, place: passFrom })
      if (streak.length >= HISTORY_FAILURE_STREAK) {
        // Серия — только подозрение. Метод changelog отвечает на заведомо живой сделке —
        // виноваты сами сделки серии: их попытки засчитаны, проход идёт дальше.
        const { lastGoodDeal } = await historyState(db)
        const answer = await pipedriveAnswers(() =>
          lastGoodDeal === null
            ? client.get('/users')
            : client.get(`/deals/${lastGoodDeal}/changelog`, { limit: 1 }),
        ).catch((error: unknown) => error)
        if (answer === true) {
          streak.length = 0
          continue
        }
        await undoDealStreak(db, streak, finish)
        const ids = new Set(streak.map((d) => d.id))
        result.failed = result.failed.filter((f) => !ids.has(f.id))
        if (answer !== false) throw answer
        throw new PipedriveNotResponding(
          `Pipedrive не отвечает: ${streak.length} сделок подряд без ответа (${code}) и проверочный запрос тоже — запуск остановлен, попытки этих сделок не засчитаны`,
        )
      }
    }
  } catch (error) {
    // Сделка в работе — в начало повтора. Попытка ей засчитывается только за неожиданную ошибку
    // (не остановка расхода, не 401/429, не сеть до Pipedrive, не соединение с базой — в них она
    // ни при чём): сделка, на которой запуск обрывается раз за разом, после HISTORY_MAX_ATTEMPTS
    // остаётся в отказах, а не первой в очереди каждую ночь.
    const stop = isPipedriveStop(error)
    const blamed = !isFatal(error)
    await updateState(db, (s) => {
      const id = s.inFlight
      if (id === null) return finish(s, null)
      const key = String(id)
      const attempts = (s.failures[key]?.attempts ?? 0) + 1
      const failures = blamed
        ? { ...s.failures, [key]: { code: failureCode(error), attempts } }
        : s.failures
      const again = (!blamed || attempts < HISTORY_MAX_ATTEMPTS) && !s.retry.includes(id)
      return { ...finish(s, null, again ? [id, ...s.retry] : s.retry), failures }
    })
    if (!stop) {
      await recordRun(db, lastRun('error')).catch(() => undefined)
      throw error
    }
    result.status = 'budget'
    log(
      `История Pipedrive: остановлено — ${error instanceof Error ? error.name : 'стоп'}; продолжение следующим запуском`,
    )
  }
  result.spent = spent()
  await recordRun(db, lastRun(result.status))
  log(
    `История Pipedrive: ${result.status}; сделки ${JSON.stringify(result.deals)}, отказов ${result.failed.length}, строк ${result.rows}, входов в этапы ${result.entries}, пропущено ${JSON.stringify(result.skipped)}, токенов ${result.spent}`,
  )
  return result
}
