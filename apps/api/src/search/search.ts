import type { Database } from '@alpi/db'
import { can, internationalPhone, phoneSearchDigits, type Scope } from '@alpi/shared'
import { Hono } from 'hono'
import { type Kysely, type RawBuilder, sql } from 'kysely'
import { pipedriveLinked, pipedriveNumber } from '../contacts/contacts.ts'
import { type Ctx, fail, likePattern, refuse } from '../contacts/http.ts'
import { withPhoneKey } from '../contacts/phones.ts'
import { contactScopePredicate } from '../contacts/scope.ts'
import { dealInScope } from '../deals/scope.ts'
import type { DealStatus } from '../deals/store.ts'
import { problem } from '../http/problem.ts'
import type { PermissionsEnv } from '../middleware/permissions.ts'
import { isoOrNull } from '../pipelines/directory.ts'
import { loadMemberAccess, type MemberAccess } from '../roles/access.ts'
import { PROJECT_TEAMS, resolveViewer, type Viewer } from '../roles/scope.ts'

// Быстрый поиск (тикет crm-deals/08; spec.md MVP, раздел 5.4): `GET /v1/search?q=…` (снаружи —
// /api/v1/search) по сделкам, контактам и организациям текущего проекта. Ничего не меняет и
// событий не отправляет (ADR 0003).
//
// - Вид запроса: с «@» — email контакта; из цифр (хотя бы одной), пробелов, скобок, «+», «-»
//   и «.» — телефон контакта; остальное — название сделки, имя и фамилия контакта, название
//   организации.
// - Номер сделки Pipedrive (тикет crm-pipedrive-sync/03): запрос из одних цифр или «#» и цифр
//   ещё и находит сделку со ссылкой Pipedrive с этим номером (целиком, не частью) — она первая в
//   группе сделок. Название сделки ищется и таким запросом: цифры — как текст, поэтому название
//   из цифр находится; контакт по цифрам по-прежнему ищется как телефон.
// - Полный номер, у которого известна страна (`067 123 45 67`, `+34 612 345 678`), ищется точно, по
//   ключу номера; остальное — по цифрам как части ключа: `067 123`, `+38067123`, `67123` и
//   `671234567` находят `+380671234567` (тикет crm-deals/18; contact_phone.phone_key и phone_digits).
// - Текст — подстрока (ILIKE) или похожие слова (оператор <% pg_trgm): находит часть фамилии
//   с опечаткой. Выше — более похожие (word_similarity).
// - Похожих на частый запрос — десятки тысяч, а показать надо десять первых (тикет crm-build/24).
//   Поэтому сначала ищутся только сильно похожие (STRONG_SIMILARITIES): порядок выдачи — по
//   похожести, и если их набралось на группу, остальные всё равно стояли бы ниже. Не набралось —
//   полный поиск. Выдача и «есть ещё» от ступеней не зависят (search.test.ts).
// - Кандидатов выбирают представления *_search (packages/db/migrations/0015_search.ts): только
//   через них триграммный индекс работает под row-level security. Подзапрос с OFFSET 0 —
//   граница для планировщика: иначе он сливает представление с той же таблицей запроса
//   (устранение самосоединения, PostgreSQL 18) и снова читает её под политикой без индекса.
// - Охват — в самом запросе: сделки — охват чтения сделок плюс общая очередь (deals/scope.ts),
//   контакты — охват чтения контактов (contacts/scope.ts), организации — право «смотреть».
//   Скрытое не попадает ни в выдачу, ни в признак «есть ещё»: берётся GROUP_SIZE + 1 строк уже
//   после охвата. Корзина не находится; архивные сделки находятся с отметкой archivedAt.

/** Короче — пустой ответ. */
const MIN_QUERY_LENGTH = 2
/** Длиннее — 400: строка поиска в шапке столько не вводит. */
const MAX_QUERY_LENGTH = 200
/** Сколько результатов в группе. */
const GROUP_SIZE = 10
/**
 * Порог оператора <% (pg_trgm.word_similarity_threshold) на время запроса. Стандартный 0.6
 * не находит часть фамилии с одной опечаткой в середине: «Вигоданенк» к «Вигаданенко» — 0.5,
 * «Ковеленк» к «Коваленко» — 0.55. При 0.4 непохожее остаётся за порогом («Петренко» к
 * «Вигаданенко» — 0.3), а выше в выдаче всё равно стоят более похожие.
 */
const WORD_SIMILARITY_THRESHOLD = 0.4
/**
 * Ступени сильной похожести до полного поиска: 1 — запрос стоит в тексте целыми словами; 0.66 —
 * начало слова от двух букв (у него похожесть от 2/3).
 */
const STRONG_SIMILARITIES = [1, 0.66] as const

const PHONE_LIKE = /^\+?[\d\s().-]+$/

/** Группа результатов одного типа. */
export interface SearchGroup<T> {
  items: T[]
  /** Есть ещё результаты этого типа сверх показанных (в охвате пользователя). */
  hasMore: boolean
}

export interface DealHit {
  id: string
  title: string
  status: DealStatus
  /** Отметка архива; null — не в архиве. */
  archivedAt: string | null
}

export interface ContactHit {
  id: string
  firstName: string
  lastName: string | null
}

export interface OrganizationHit {
  id: string
  name: string
}

/** Ответ `GET /v1/search`. */
export interface SearchResponse {
  deals: SearchGroup<DealHit>
  contacts: SearchGroup<ContactHit>
  organizations: SearchGroup<OrganizationHit>
}

/**
 * Что ищем: `q` — запрос как есть; текст (подстрока `pattern` для ILIKE), email или телефон.
 * `pipedriveId` — номер сделки Pipedrive (тикет crm-pipedrive-sync/03): запрос — только цифры или
 * «#» и цифры; null — запрос не номер.
 */
export type SearchQuery = { q: string; pipedriveId: number | null } & (
  | { kind: 'text'; pattern: string }
  | { kind: 'email'; pattern: string }
  | { kind: 'phone'; key: string }
  | { kind: 'phone-digits'; pattern: string }
)

/** Номер сделки Pipedrive в строке поиска: цифры, можно с «#» впереди. */
const PIPEDRIVE_NUMBER = /^#?(\d+)$/

export function parseQuery(q: string): SearchQuery {
  const digits = PIPEDRIVE_NUMBER.exec(q)?.[1]
  const pipedriveId = digits === undefined ? null : pipedriveNumber(digits)
  if (q.includes('@'))
    return { q, pipedriveId, kind: 'email', pattern: likePattern(q.toLowerCase()) }
  if (PHONE_LIKE.test(q) && /\d/.test(q)) {
    const key = internationalPhone(q)
    if (key !== null) return { q, pipedriveId, kind: 'phone', key }
    return { q, pipedriveId, kind: 'phone-digits', pattern: likePattern(phoneSearchDigits(q)) }
  }
  return { q, pipedriveId, kind: 'text', pattern: likePattern(q) }
}

const empty = <T>(): SearchGroup<T> => ({ items: [], hasMore: false })

function group<T>(rows: T[]): SearchGroup<T> {
  return { items: rows.slice(0, GROUP_SIZE), hasMore: rows.length > GROUP_SIZE }
}

/** Подзапрос id кандидатов из представления `view` (столбцы id, text) по условию `match`. */
function candidates(view: string, match: RawBuilder<unknown>) {
  return sql<string>`(select id from ${sql.table(view)} where ${match} offset 0)`
}

/** Какие совпадения текста ищутся: все или только похожие не меньше порога pg_trgm. */
export type TextMatches = 'all' | 'similar'

/**
 * Текст похож на запрос `q`: подстрока `pattern` или похожие слова (индекс gin_trgm_ops);
 * `similar` — только похожие слова: подстрока бывает похожа меньше порога.
 */
function textMatch(q: string, pattern: string, matches: TextMatches) {
  return matches === 'similar' ? sql`${q} <% text` : sql`(text ilike ${pattern} or ${q} <% text)`
}

/** Порог оператора <% — до следующего вызова, не дольше транзакции (третий аргумент true). */
export async function setSimilarityThreshold(db: Kysely<Database>, threshold: number) {
  await sql`select set_config('pg_trgm.word_similarity_threshold', ${String(threshold)}, true)`.execute(
    db,
  )
}

/**
 * Первые строки поиска по тексту: ступенями, от сильно похожих ко всем. `build` строит запрос
 * группы — он упорядочен по похожести, до GROUP_SIZE + 1 строк. Полная группа на ступени — ответ.
 */
export async function rankedRows<T>(
  db: Kysely<Database>,
  build: (matches: TextMatches) => { execute(): Promise<T[]> },
): Promise<T[]> {
  for (const threshold of STRONG_SIMILARITIES) {
    await setSimilarityThreshold(db, threshold)
    const rows = await build('similar').execute()
    if (rows.length > GROUP_SIZE) return rows
  }
  await setSimilarityThreshold(db, WORD_SIMILARITY_THRESHOLD)
  return build('all').execute()
}

const CONTACT_NAME = sql`contact.first_name || ' ' || coalesce(contact.last_name, '')`

/** Ищутся ли сделки: по тексту и по номеру Pipedrive; у email и телефона — нет. */
const searchesDeals = (query: SearchQuery) => query.kind === 'text' || query.pipedriveId !== null

export function dealsQuery(
  db: Kysely<Database>,
  query: SearchQuery,
  scope: Scope,
  viewer: Viewer,
  matches: TextMatches = 'all',
) {
  // Номер Pipedrive из одних цифр — запрос вида «телефон»: название ищется теми же цифрами.
  const pattern = query.kind === 'text' ? query.pattern : likePattern(query.q)
  const titled = candidates('deal_search', textMatch(query.q, pattern, matches))
  const linked = query.pipedriveId === null ? null : pipedriveLinked('deal', query.pipedriveId)
  // Кандидаты по названию и по номеру — одним подзапросом (UNION): условие на id то же, что без
  // номера.
  let ordered = db
    .selectFrom('deal')
    .select(['id', 'title', 'status', 'archived_at'])
    .where('id', 'in', linked === null ? titled : sql<string>`(${titled} union ${linked})`)
    .where('deleted_at', 'is', null)
    // Слитая сделка скрыта (тикет crm-intake/02).
    .where('merged_into_id', 'is', null)
    .where(dealInScope(sql.ref('deal.owner_id'), scope, viewer))
  // Сделка по номеру Pipedrive — первой.
  if (linked !== null) ordered = ordered.orderBy(sql`deal.id in ${linked}`, 'desc')
  return ordered
    .orderBy(sql`word_similarity(${query.q}, title)`, 'desc')
    .orderBy('title')
    .orderBy('id')
    .limit(GROUP_SIZE + 1)
}

export function contactsQuery(
  db: Kysely<Database>,
  query: SearchQuery,
  scope: Scope,
  viewer: Viewer,
  matches: TextMatches = 'all',
) {
  const ids =
    query.kind === 'text'
      ? candidates('contact_search', textMatch(query.q, query.pattern, matches))
      : query.kind === 'email'
        ? candidates('contact_email_search', sql`text like ${query.pattern}`)
        : query.kind === 'phone-digits'
          ? candidates('contact_phone_search', sql`text like ${query.pattern}`)
          : // Полный номер — точное равенство: обычный индекс contact_phone_key_idx работает и под
            // политикой.
            withPhoneKey(query.key)
  let ordered = db
    .selectFrom('contact')
    .select(['id', 'first_name', 'last_name'])
    .where('id', 'in', ids)
    .where('deleted_at', 'is', null)
    .where((eb) => contactScopePredicate(eb, scope, viewer))
  // Телефон и email совпадают целиком или подстрокой — похожесть имени тут ни при чём.
  if (query.kind === 'text') {
    ordered = ordered.orderBy(sql`word_similarity(${query.q}, ${CONTACT_NAME})`, 'desc')
  }
  return ordered
    .orderBy('first_name')
    .orderBy('last_name')
    .orderBy('id')
    .limit(GROUP_SIZE + 1)
}

export function organizationsQuery(
  db: Kysely<Database>,
  query: SearchQuery & { kind: 'text' },
  matches: TextMatches = 'all',
) {
  return db
    .selectFrom('organization')
    .select(['id', 'name'])
    .where(
      'id',
      'in',
      candidates('organization_search', textMatch(query.q, query.pattern, matches)),
    )
    .where('deleted_at', 'is', null)
    .orderBy(sql`word_similarity(${query.q}, name)`, 'desc')
    .orderBy('name')
    .orderBy('id')
    .limit(GROUP_SIZE + 1)
}

async function search(c: Ctx, query: SearchQuery): Promise<SearchResponse | null> {
  const db = c.get('db')
  const userId = c.get('session').user.id
  const access =
    (c.get('access') as MemberAccess | undefined) ?? (await loadMemberAccess(db, userId))
  // projectContext уже проверил участие; пропасть оно могло только в этой же транзакции.
  if (!access) return null
  const { permissions } = access
  const viewer = await resolveViewer(db, userId, PROJECT_TEAMS)
  const { deals, contacts } = permissions.scopes

  // Запросы идут по очереди: у транзакции проекта одно соединение.
  const dealRows =
    can(permissions, 'deals', 'view') && searchesDeals(query)
      ? await rankedRows(db, (matches) => dealsQuery(db, query, deals.read, viewer, matches))
      : []
  // Телефон и email — без ступеней: похожесть имени в их порядке не участвует.
  const contactRows = !can(permissions, 'contacts', 'view')
    ? []
    : query.kind === 'text'
      ? await rankedRows(db, (matches) => contactsQuery(db, query, contacts.read, viewer, matches))
      : await contactsQuery(db, query, contacts.read, viewer).execute()
  const organizationRows =
    can(permissions, 'organizations', 'view') && query.kind === 'text'
      ? await rankedRows(db, (matches) => organizationsQuery(db, query, matches))
      : []
  return {
    deals: group(
      dealRows.map((row) => ({
        id: row.id,
        title: row.title,
        status: row.status as DealStatus,
        archivedAt: isoOrNull(row.archived_at),
      })),
    ),
    contacts: group(
      contactRows.map((row) => ({
        id: row.id,
        firstName: row.first_name,
        lastName: row.last_name,
      })),
    ),
    organizations: group(organizationRows.map((row) => ({ id: row.id, name: row.name }))),
  }
}

/** Маршрут поиска: `/v1/search`. */
export function searchRoutes() {
  return new Hono<PermissionsEnv>().get('/', async (c) => {
    const q = c.req.query('q')?.trim() ?? ''
    if (q.length > MAX_QUERY_LENGTH) return fail(c, refuse(400, 'INVALID_SEARCH', { path: 'q' }))
    if (q.length < MIN_QUERY_LENGTH) {
      return c.json<SearchResponse>({ deals: empty(), contacts: empty(), organizations: empty() })
    }
    const result = await search(c, parseQuery(q))
    if (!result) return problem(c, 403, 'PERMISSION_DENIED')
    return c.json<SearchResponse>(result)
  })
}
