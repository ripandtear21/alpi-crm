import type { Database } from '@alpi/db'
import { can, type Scope } from '@alpi/shared'
import { OpenAPIHono } from '@hono/zod-openapi'
import { type Kysely, sql } from 'kysely'
import { pipedriveLinked, pipedriveNumber } from '../contacts/contacts.ts'
import { type Ctx, fail, likePattern, refusalHook, refuse, typed } from '../contacts/http.ts'
import { keysOfContacts, plainKeys } from '../contacts/keys.ts'
import { contactScopePredicate } from '../contacts/scope.ts'
import { dealColumns, dealInScope } from '../deals/scope.ts'
import type { DealStatus } from '../deals/store.ts'
import { problem } from '../http/problem.ts'
import { type PermissionsEnv, requestAccess } from '../middleware/permissions.ts'
import { isoOrNull } from '../pipelines/directory.ts'
import { requestViewer, type Viewer } from '../roles/scope.ts'
import {
  CONTACT_NAME,
  type ContactMatch,
  candidates,
  contactCandidates,
  contactsQuery,
  GROUP_SIZE,
  MAX_QUERY_LENGTH,
  MIN_QUERY_LENGTH,
  NEAREST_ROWS,
  type NearestSearch,
  nearestRows,
  parseMatch,
  rankedRows,
  type TextMatches,
  textMatch,
} from './match.ts'
import { searchRoute } from './openapi.ts'
import { type DealRow, visibleDeals } from './visible-deals.ts'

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
// - Роль со списком воронок до полного поиска доходит чаще: сильно похожих среди видимых мало. Если и
//   самих видимых сделок мало, полный поиск идёт от них (visible-deals.ts, тикет crm-build/33). Роль
//   «все воронки» ищет прежними запросами.
// - Кандидатов выбирают представления *_search (packages/db/migrations/0015_search.ts): только
//   через них триграммный индекс работает под row-level security. Подзапрос с OFFSET 0 —
//   граница для планировщика: иначе он сливает представление с той же таблицей запроса
//   (устранение самосоединения, PostgreSQL 18) и снова читает её под политикой без индекса.
// - Охват — в самом запросе: сделки — охват чтения сделок плюс общая очередь (deals/scope.ts),
//   контакты — охват чтения контактов (contacts/scope.ts), организации — право «смотреть».
//   Скрытое не попадает ни в выдачу, ни в признак «есть ещё»: берётся GROUP_SIZE + 1 строк уже
//   после охвата. Корзина не находится; архивные сделки находятся с отметкой archivedAt.
// - `deals_by_contact=true` — выбор сделки в окне слияния (тикет crm-deals/19): телефон и email ищут
//   ещё и сделки — по основному контакту (dealsOfContactsQuery), имя — тоже (dealsByNameQuery, тикет
//   crm-deals/31), а у найденных сделок приходит этот контакт с номерами. Окну нужны только
//   сделки, поэтому группы контактов и организаций с параметром пустые. Шапка его не шлёт: там
//   клиент — отдельной группой. Контакт вне охвата или без права «контакты: смотреть» сделку не
//   находит и в ответе не назван: иначе по ответу узнали бы его номер.
// - Часть номера или email, общая почти для всех («380»), ищется сначала среди первых записей в
//   порядке выдачи (nearestRows, match.ts, тикет crm-deals/31).
// - Ключу API поиск открыт (тикет crm-integrations-api/31, openapi.ts) с правами и охватом его роли:
//   «свои» у ключа — созданные им контакты, своих сделок у него нет (roles/scope.ts, apiKeyViewer).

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
  /** Только с `deals_by_contact`: основной контакт; null — его нет, он вне охвата или нет права. */
  contact?: DealContact | null
}

export interface DealContact {
  firstName: string
  lastName: string | null
  /** Как введены, основной — первым. */
  phones: string[]
  emails: string[]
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
 * Что ищем: вид запроса (match.ts) и `pipedriveId` — номер сделки Pipedrive (тикет
 * crm-pipedrive-sync/03): запрос — только цифры или «#» и цифры; null — запрос не номер.
 */
export type SearchQuery = ContactMatch & { pipedriveId: number | null }

/** Номер сделки Pipedrive в строке поиска: цифры, можно с «#» впереди. */
const PIPEDRIVE_NUMBER = /^#?(\d+)$/

export function parseQuery(q: string): SearchQuery {
  const digits = PIPEDRIVE_NUMBER.exec(q)?.[1]
  return { ...parseMatch(q), pipedriveId: digits === undefined ? null : pipedriveNumber(digits) }
}

const empty = <T>(): SearchGroup<T> => ({ items: [], hasMore: false })

function group<T>(rows: T[]): SearchGroup<T> {
  return { items: rows.slice(0, GROUP_SIZE), hasMore: rows.length > GROUP_SIZE }
}

const DEAL_COLUMNS = ['id', 'title', 'status', 'archived_at', 'primary_contact_id'] as const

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
    .select(DEAL_COLUMNS)
    .where('id', 'in', linked === null ? titled : sql<string>`(${titled} union ${linked})`)
    .where('deleted_at', 'is', null)
    // Слитая сделка скрыта (тикет crm-intake/02).
    .where('merged_into_id', 'is', null)
    .where(dealInScope(dealColumns(), scope, viewer))
  // Сделка по номеру Pipedrive — первой.
  if (linked !== null) ordered = ordered.orderBy(sql`deal.id in ${linked}`, 'desc')
  return ordered
    .orderBy(sql`word_similarity(${query.q}, title)`, 'desc')
    .orderBy('title')
    .orderBy('id')
    .limit(GROUP_SIZE + 1)
}

/**
 * Сделки по телефону или email основного контакта, новые сверху; ещё — с этими цифрами в названии
 * и сделка по номеру Pipedrive (первой). `contacts` — охват чтения контактов; null — права нет.
 * `nearest` — только среди самых новых сделок охвата (nearestRows, match.ts).
 */
export function dealsOfContactsQuery(
  db: Kysely<Database>,
  query: SearchQuery,
  scopes: { deals: Scope; contacts: Scope | null },
  viewer: Viewer,
  nearest = false,
) {
  const linked = query.pipedriveId === null ? null : pipedriveLinked('deal', query.pipedriveId)
  const from = sql.table(nearest ? 'newest' : 'deal')
  const titled = candidates('deal_search', sql`text ilike ${likePattern(query.q)}`)
  let found = nearest ? sql`select id from newest where id in ${titled}` : sql`${titled}`
  if (linked !== null) found = sql`${found} union ${linked}`
  if (scopes.contacts !== null) {
    const contactScope = scopes.contacts
    let contacts = db
      .selectFrom('contact')
      .select('id')
      .where('id', 'in', contactCandidates(query))
      .where('deleted_at', 'is', null)
      .where((eb) => contactScopePredicate(eb, contactScope, viewer))
    if (nearest) {
      contacts = contacts.where('id', 'in', sql<string>`(select primary_contact_id from newest)`)
    }
    found = sql`${found} union (select d.id from ${from} d where d.primary_contact_id in ${contacts})`
  }
  if (nearest) {
    found = sql`with newest as materialized (
      select id, primary_contact_id from deal
      where deleted_at is null and merged_into_id is null
        and ${dealInScope(dealColumns(), scopes.deals, viewer)}
      order by created_at desc, id limit ${NEAREST_ROWS}
    ) ${found}`
  }
  let ordered = db
    .selectFrom('deal')
    .select(DEAL_COLUMNS)
    .where('id', 'in', sql<string>`(${found})`)
    .where('deleted_at', 'is', null)
    .where('merged_into_id', 'is', null)
    .where(dealInScope(dealColumns(), scopes.deals, viewer))
  if (linked !== null) ordered = ordered.orderBy(sql`deal.id in ${linked}`, 'desc')
  return ordered
    .orderBy('created_at', 'desc')
    .orderBy('id')
    .limit(GROUP_SIZE + 1)
}

/**
 * Сделки по тексту — в названии или в имени основного контакта; выше та, у которой одно из двух
 * больше похоже, сделка по номеру Pipedrive — первой. `scopes` — как у dealsOfContactsQuery.
 */
export function dealsByNameQuery(
  db: Kysely<Database>,
  query: SearchQuery & { kind: 'text' },
  scopes: { deals: Scope; contacts: Scope | null },
  viewer: Viewer,
  matches: TextMatches = 'all',
) {
  const titled = candidates('deal_search', textMatch(query.q, query.pattern, matches))
  let found = sql`select id, word_similarity(${query.q}, title) as rank from deal where id in ${titled}`
  if (query.pipedriveId !== null) {
    // Похожесть не больше 1.
    found = sql`${found} union all select id, 2 from deal where id in ${pipedriveLinked('deal', query.pipedriveId)}`
  }
  if (scopes.contacts !== null) {
    const contactScope = scopes.contacts
    const contacts = db
      .selectFrom('contact')
      .select(['id', sql<number>`word_similarity(${query.q}, ${CONTACT_NAME})`.as('rank')])
      .where('id', 'in', contactCandidates(query, matches))
      .where('deleted_at', 'is', null)
      .where((eb) => contactScopePredicate(eb, contactScope, viewer))
    found = sql`${found} union all
      select d.id, c.rank from ${contacts} c join deal d on d.primary_contact_id = c.id`
  }
  return db
    .selectFrom('deal')
    .innerJoin(
      sql<{
        id: string
        rank: number
      }>`(select id, max(rank) as rank from (${found}) f group by id)`.as('found'),
      'found.id',
      'deal.id',
    )
    .select(DEAL_COLUMNS.map((column) => `deal.${column}` as const))
    .where('deal.deleted_at', 'is', null)
    .where('deal.merged_into_id', 'is', null)
    .where(dealInScope(dealColumns(), scopes.deals, viewer))
    .orderBy('found.rank', 'desc')
    .orderBy('deal.title')
    .orderBy('deal.id')
    .limit(GROUP_SIZE + 1)
}

/**
 * То же, что dealsByNameQuery при пороге похожести 1, но только среди первых NEAREST_ROWS сделок
 * охвата в порядке выдачи: слово, которое есть почти у каждого контакта (rankedRows, match.ts;
 * тикет crm-build/26). Номера Pipedrive здесь нет: такую сделку порядок ставит первой.
 */
export function nearestDealsByNameQuery(
  db: Kysely<Database>,
  q: string,
  scopes: { deals: Scope; contacts: Scope },
  viewer: Viewer,
) {
  const people = db
    .selectFrom('contact')
    .select('id')
    .where('id', 'in', sql<string>`(select primary_contact_id from nearest)`)
    .where('deleted_at', 'is', null)
    .where((eb) => contactScopePredicate(eb, scopes.contacts, viewer))
    .where(sql<boolean>`${q} <% (${CONTACT_NAME})`)
  return sql<DealRow>`with nearest as materialized (
      select ${sql.join(DEAL_COLUMNS.map((column) => sql.ref(column)))} from deal
      where deleted_at is null and merged_into_id is null
        and ${dealInScope(dealColumns(), scopes.deals, viewer)}
      order by title, id limit ${NEAREST_ROWS}
    )
    select * from nearest where ${q} <% title or primary_contact_id in ${people}
    order by title, id limit ${GROUP_SIZE + 1}`
}

/** Основные контакты сделок с номерами и email: только в охвате чтения `scope`. */
async function contactsOfDeals(
  db: Kysely<Database>,
  ids: readonly string[],
  scope: Scope,
  viewer: Viewer,
): Promise<Map<string, DealContact>> {
  if (ids.length === 0) return new Map()
  const rows = await db
    .selectFrom('contact')
    .select(['id', 'first_name', 'last_name'])
    .where('id', 'in', ids)
    .where('deleted_at', 'is', null)
    .where((eb) => contactScopePredicate(eb, scope, viewer))
    .execute()
  const keys = await keysOfContacts(
    db,
    rows.map((row) => row.id),
  )
  return new Map(
    rows.map((row) => [
      row.id,
      { firstName: row.first_name, lastName: row.last_name, ...plainKeys(keys.get(row.id)) },
    ]),
  )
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

async function search(
  c: Ctx,
  query: SearchQuery,
  dealsByContact: boolean,
): Promise<SearchResponse | null> {
  const db = c.get('db')
  const access = await requestAccess(c)
  // projectContext уже проверил участие или ключ; пропасть они могли только в этой же транзакции.
  if (!access) return null
  const { permissions } = access
  const viewer = await requestViewer(db, c.get('actor'), permissions.pipelines)
  const { deals, contacts } = permissions.scopes
  const seesContacts = can(permissions, 'contacts', 'view')

  // Запросы идут по очереди: у транзакции проекта одно соединение.
  const dealScopes = { deals: deals.read, contacts: seesContacts ? contacts.read : null }
  const rankedDeals = (
    build: (matches: TextMatches) => { execute(): Promise<DealRow[]> },
    nearest?: NearestSearch<DealRow>,
  ) =>
    rankedRows(
      db,
      build,
      undefined,
      viewer.pipelines === 'all'
        ? undefined
        : () => visibleDeals(db, query, dealScopes, viewer, { byContact: dealsByContact }),
      nearest,
    )
  const findDeals = () => {
    if (!dealsByContact) {
      return searchesDeals(query)
        ? rankedDeals((matches) => dealsQuery(db, query, deals.read, viewer, matches))
        : []
    }
    return query.kind === 'text'
      ? rankedDeals(
          (matches) => dealsByNameQuery(db, query, dealScopes, viewer, matches),
          seesContacts && query.pipedriveId === null
            ? {
                match: query,
                find: async () => {
                  const scopes = { deals: deals.read, contacts: contacts.read }
                  return (await nearestDealsByNameQuery(db, query.q, scopes, viewer).execute(db))
                    .rows
                },
              }
            : undefined,
        )
      : nearestRows(db, query, (nearest) =>
          dealsOfContactsQuery(db, query, dealScopes, viewer, nearest),
        )
  }
  const dealRows = can(permissions, 'deals', 'view') ? await findDeals() : []
  const dealContacts =
    dealsByContact && seesContacts
      ? await contactsOfDeals(
          db,
          dealRows.flatMap((row) => row.primary_contact_id ?? []),
          contacts.read,
          viewer,
        )
      : new Map<string, DealContact>()
  // Телефон и email — без ступеней похожести: похожесть имени в их порядке не участвует.
  const contactRows =
    !seesContacts || dealsByContact
      ? []
      : query.kind === 'text'
        ? await rankedRows(
            db,
            (matches) => contactsQuery(db, query, contacts.read, viewer, matches),
            undefined,
            undefined,
            {
              match: query,
              find: () =>
                contactsQuery(
                  db,
                  query,
                  contacts.read,
                  viewer,
                  'similar',
                  undefined,
                  true,
                ).execute(),
            },
          )
        : await nearestRows(db, query, (nearest) =>
            contactsQuery(db, query, contacts.read, viewer, 'all', undefined, nearest),
          )
  const organizationRows =
    can(permissions, 'organizations', 'view') && query.kind === 'text' && !dealsByContact
      ? await rankedRows(db, (matches) => organizationsQuery(db, query, matches))
      : []
  // Сделка без контакта (тикет crm-deals/20) находится по названию и номеру, контакт у неё — null.
  const contactOf = (id: string | null) => (id === null ? null : (dealContacts.get(id) ?? null))
  return {
    deals: group(
      dealRows.map((row) => ({
        id: row.id,
        title: row.title,
        status: row.status as DealStatus,
        archivedAt: isoOrNull(row.archived_at),
        ...(dealsByContact ? { contact: contactOf(row.primary_contact_id) } : {}),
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
  const app = new OpenAPIHono<PermissionsEnv>({ defaultHook: refusalHook('INVALID_SEARCH') })
  app.openapi(searchRoute, async (c) => {
    const q = c.req.query('q')?.trim() ?? ''
    if (q.length > MAX_QUERY_LENGTH) {
      return typed(fail(c, refuse(400, 'INVALID_SEARCH', { path: 'q' })))
    }
    if (q.length < MIN_QUERY_LENGTH) {
      return typed(
        c.json<SearchResponse>({ deals: empty(), contacts: empty(), organizations: empty() }),
      )
    }
    const dealsByContact = c.req.query('deals_by_contact') === 'true'
    const result = await search(c, parseQuery(q), dealsByContact)
    if (!result) return typed(problem(c, 403, 'PERMISSION_DENIED'))
    return typed(c.json<SearchResponse>(result))
  })
  return app
}
