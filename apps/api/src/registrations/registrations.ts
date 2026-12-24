import type { Database } from '@alpi/db'
import {
  can,
  normalizeEmail,
  type Page,
  phoneKey,
  phoneLinks,
  type RegistrationMark,
  registrationPhone,
  type Scope,
} from '@alpi/shared'
import type { z } from '@hono/zod-openapi'
import { OpenAPIHono } from '@hono/zod-openapi'
import { type Kysely, type SqlBool, sql } from 'kysely'
import {
  type Ctx,
  fail,
  type Outcome,
  ok,
  readLimit,
  refusalHook,
  refuse,
  typed,
  UUID,
} from '../contacts/http.ts'
import { contactScopePredicate } from '../contacts/scope.ts'
import { dealInScope } from '../deals/scope.ts'
import {
  afterPosition,
  decodePageCursor,
  encodePageCursor,
  isoMicros,
  type PagePosition,
  timeKey,
} from '../filters/page.ts'
import type { PermissionsEnv } from '../middleware/permissions.ts'
import { validationHook } from '../openapi/openapi.ts'
import { requestViewer, type Viewer } from '../roles/scope.ts'
import { type EntityErrorCode, entityFor } from '../timeline/entity.ts'
import {
  contactRegistrationsRoute,
  dealRegistrationsRoute,
  getRegistrationRoute,
  listRegistrationsRoute,
  PERIOD_SORT,
  type RegistrationListQuery,
  type RegistrationSchema,
  SCOPED_PERIOD_DAYS,
} from './openapi.ts'

// Чтение регистраций (тикет crm-intake/09): `/v1/registrations/:id`, `/v1/deals/:id/registrations`
// и `/v1/contacts/:id/registrations`; открыты ключу API и карточкам apps/web. Выгрузка за период —
// `/v1/registrations` (тикет crm-integrations-api/03) — по тем же правилам видимости.
//
// - Регистрация видна тому, кто видит её сделку: право «сделки: смотреть» (на маршруте) и сделка
//   в охвате чтения, не в корзине и не слитая; иначе 404, как несуществующая (решено без
//   владельца — подтвердить). Регистрация без сделки (сделку удалили окончательно, тикет 06)
//   видна только с охватом сделок «все» (решено без владельца — подтвердить).
// - Регистрации слитой сделки слияние переносит к оставшейся (merge/deal-registry.ts), поэтому
//   отдельной логики для слитых здесь нет: слитая сделка отвечает 404 (entityFor).
// - Персональные данные — null, если контакт регистрации вне охвата чтения контактов или у роли
//   нет права «контакты: смотреть»: так же карточки сделок не показывают имя контакта вне
//   охвата (deals/board.ts; решено без владельца — подтвердить). Кроме имени, телефона и email
//   это адрес страницы и referrer (в строке запроса бывают email и телефон) и `extra` — пустой
//   объект: туда попадают неизвестные ключи и поля не той формы (телефон массивом); так же
//   скрыты лишние ключи просмотра вебинара (`view.extra` — null).
// - Те же поля закрыты у контакта в корзине, при любом охвате, пока его не восстановят (тикет
//   crm-integrations-api/16). Имя, телефон и email — решение владельца 2026-12-21; остальные —
//   подтверждено владельцем 2026-12-22.
// - Пометки `warnings` (тикет crm-intake/15) в базе не хранятся: «номер неполный» и «без контактов»
//   видны из самой регистрации, «номер у нескольких» — как сейчас в контактах (sharedPhones):
//   объединили контакты — пометка ушла. Предупреждения на момент приёма — в журнале входящих,
//   30 дней. Скрыты вместе с персональными данными.
// - Выгрузка за период — в порядке прихода (created_at, id), курсор — до микросекунд. created_at —
//   начало транзакции приёма, а видна строка после её фиксации: зафиксированную позже соседней с
//   большим created_at курсор, уже прошедший соседнюю, пропустит. Поэтому описание маршрута велит
//   начинать следующую выгрузку с запасом по `from` и отбрасывать повторы по id.
// - С охватом сделок уже «все» выгрузка перебирает и строки, которые роль не видит, поэтому период
//   ограничен (periodAllowed, тикет crm-integrations-api/19). Охват контактов строк не скрывает и
//   периода не ограничивает.
// - Чужой проект: запросы идут в транзакции проекта, RLS отдаёт только его строки.

export type RegistrationView = z.infer<typeof RegistrationSchema>

type RegistrationsErrorCode = EntityErrorCode | 'REGISTRATION_NOT_FOUND' | 'INVALID_INPUT'
type Result<T> = Outcome<T, RegistrationsErrorCode>

/** Сортировка регистраций сделки и контакта: новые сверху (время прихода в CRM, затем id). */
const REGISTRATIONS_SORT = 'createdAt:desc'

/** Кто читает регистрации: транзакция проекта, смотрящий и охваты его роли. */
export interface Reader {
  db: Kysely<Database>
  viewer: Viewer
  dealScope: Scope
  /** Охват чтения контактов; null — у роли нет права «контакты: смотреть». */
  contactScope: Scope | null
}

async function readerOf(c: Ctx): Promise<Reader> {
  const db = c.get('db')
  const { permissions } = c.get('access')
  return {
    db,
    viewer: await requestViewer(db, c.get('actor')),
    dealScope: permissions.scopes.deals.read,
    contactScope: can(permissions, 'contacts', 'view') ? permissions.scopes.contacts.read : null,
  }
}

/** Строки регистраций, видимые читателю, с названием источника и сделки. */
function selectVisible({ db, dealScope, viewer }: Reader) {
  return db
    .selectFrom('registration as r')
    .innerJoin('intake_source as s', 's.id', 'r.intake_source_id')
    .leftJoin('deal as d', 'd.id', 'r.deal_id')
    .selectAll('r')
    .select(['s.name as source_name', 'd.title as deal_title'])
    .select(isoMicros('r.created_at').as('cursor_at'))
    .where(
      sql<SqlBool>`case when r.deal_id is null then ${dealScope === 'all' ? sql`true` : sql`false`}
        else d.deleted_at is null and d.merged_into_id is null
          and ${dealInScope(sql.ref('d.owner_id'), dealScope, viewer)} end`,
    )
}

type Row = Awaited<ReturnType<ReturnType<typeof selectVisible>['executeTakeFirstOrThrow']>>

/**
 * Контакты из `ids`, которые читатель видит: им — персональные данные регистрации. Корзину
 * contactScopePredicate не отсекает (по нему же ищут саму корзину), поэтому условие — здесь.
 */
async function visibleContacts(reader: Reader, ids: string[]): Promise<Set<string>> {
  const { contactScope } = reader
  if (contactScope === null || ids.length === 0) return new Set()
  const rows = await reader.db
    .selectFrom('contact')
    .select('id')
    .where('id', 'in', [...new Set(ids)])
    .where('deleted_at', 'is', null)
    .where((eb) => contactScopePredicate(eb, contactScope, reader.viewer))
    .execute()
  return new Set(rows.map((row) => row.id))
}

/** Ключ номера регистрации, по которому приём искал контакт; null — номера нет. */
function phoneKeyOf(row: Row): string | null {
  const phone =
    row.phone ?? (row.phone_raw === null ? null : registrationPhone(row.phone_raw, row.dial_code))
  return phone === null ? null : phoneKey(phone)
}

/** Какие из ключей номеров `keys` есть у нескольких контактов (вне корзины и не слитых). */
async function sharedPhones(db: Kysely<Database>, keys: string[]): Promise<Set<string>> {
  // Короткий номер двух клиентов не связывает (crm-deals/18).
  const links = [...new Set(keys.filter(phoneLinks))]
  if (links.length === 0) return new Set()
  const rows = await db
    .selectFrom('contact_phone as k')
    .innerJoin('contact as c', 'c.id', 'k.contact_id')
    .select('k.phone_key')
    .where('k.phone_key', 'in', links)
    .where('c.deleted_at', 'is', null)
    .where('c.merged_into_id', 'is', null)
    .groupBy('k.phone_key')
    .having(sql<boolean>`count(distinct k.contact_id) > 1`)
    .execute()
  return new Set(rows.map((row) => row.phone_key))
}

/** Пометки регистрации: что проверить менеджеру. */
function marksOf(row: Row, shared: ReadonlySet<string>): RegistrationMark[] {
  const key = phoneKeyOf(row)
  const marks: RegistrationMark[] = []
  if (row.phone === null && row.phone_raw !== null) marks.push('PHONE_INVALID')
  if (key !== null && shared.has(key)) marks.push('PHONE_SHARED')
  // Неразобранный email лежит в столбце как прислан.
  if (key === null && normalizeEmail(row.email ?? '') === null) marks.push('CONTACT_KEYS_MISSING')
  return marks
}

const iso = (value: Date | null) => (value === null ? null : new Date(value).toISOString())

function toView(row: Row, contactVisible: boolean, shared: ReadonlySet<string>): RegistrationView {
  const person = <T>(value: T) => (contactVisible ? value : null)
  return {
    id: row.id,
    sourceId: row.intake_source_id,
    sourceName: row.source_name,
    contactId: row.contact_id,
    dealId: row.deal_id,
    dealTitle: row.deal_id === null ? null : row.deal_title,
    eventId: row.event_id,
    createdAt: new Date(row.created_at).toISOString(),
    registeredAt: iso(row.registered_at),
    name: person(row.name),
    phone: person(row.phone),
    phoneRaw: person(row.phone_raw),
    dialCode: person(row.dial_code),
    email: person(row.email),
    form: row.form,
    webinar: row.webinar,
    planName: row.plan_name,
    pageUrl: person(row.page_url),
    referrer: person(row.referrer),
    utmSource: row.utm_source,
    utmMedium: row.utm_medium,
    utmCampaign: row.utm_campaign,
    utmTerm: row.utm_term,
    utmContent: row.utm_content,
    adId: row.ad_id,
    gclid: row.gclid,
    gbraid: row.gbraid,
    wbraid: row.wbraid,
    fbclid: row.fbclid,
    fbp: row.fbp,
    fbc: row.fbc,
    userAgent: row.user_agent,
    extra: contactVisible ? row.extra : {},
    warnings: contactVisible ? marksOf(row, shared) : [],
    // Просмотр вебинара (тикет crm-intake/08, миграция 0030): null view_updated_at — просмотра не
    // было. Лишние ключи платформы (view_extra) скрыты вне охвата контактов, как `extra`.
    view:
      row.view_updated_at === null
        ? null
        : {
            startedAt: iso(row.view_started_at),
            finishedAt: iso(row.view_finished_at),
            minutes: row.view_minutes,
            extra: contactVisible ? row.view_extra : null,
            updatedAt: new Date(row.view_updated_at).toISOString(),
          },
  }
}

async function toViews(reader: Reader, rows: Row[]): Promise<RegistrationView[]> {
  const contacts = await visibleContacts(
    reader,
    rows.map((row) => row.contact_id),
  )
  const shared = await sharedPhones(
    reader.db,
    rows.flatMap((row) => (contacts.has(row.contact_id) ? (phoneKeyOf(row) ?? []) : [])),
  )
  return rows.map((row) => toView(row, contacts.has(row.contact_id), shared))
}

async function getRegistration(c: Ctx, id: string): Promise<Result<RegistrationView>> {
  if (!UUID.test(id)) return refuse(404, 'REGISTRATION_NOT_FOUND')
  const reader = await readerOf(c)
  const row = await selectVisible(reader).where('r.id', '=', id.toLowerCase()).executeTakeFirst()
  if (!row) return refuse(404, 'REGISTRATION_NOT_FOUND')
  const [view] = await toViews(reader, [row])
  return view ? ok(view) : refuse(404, 'REGISTRATION_NOT_FOUND')
}

/** Позиция из `?cursor=` для сортировки `sort`: undefined — курсора нет, null — не тот. */
function readCursor(raw: string | undefined, sort: string): PagePosition | null | undefined {
  if (raw === undefined) return undefined
  return decodePageCursor(raw, sort, 'timestamptz') ?? null
}

/** Страница из `limit` строк упорядоченного запроса `query` и курсор следующей. */
async function pageOf(
  reader: Reader,
  query: ReturnType<typeof selectVisible>,
  limit: number,
  sort: string,
): Promise<Page<RegistrationView>> {
  const rows = await query.limit(limit + 1).execute()
  const page = rows.slice(0, limit)
  const last = page.at(-1)
  return {
    data: await toViews(reader, page),
    next_cursor:
      rows.length > limit && last
        ? encodePageCursor(sort, { v: last.cursor_at, id: last.id })
        : null,
  }
}

/**
 * Страница регистраций записи `type` с id `id` (сделка или контакт в охвате чтения), новые
 * сверху.
 */
async function recordRegistrations(
  c: Ctx,
  type: 'deal' | 'contact',
  id: string,
): Promise<Result<Page<RegistrationView>>> {
  // Форму `limit` уже проверила схема маршрута (PageQuerySchema); курсор разбирается здесь.
  const limit = readLimit(c.req.query('limit'))
  if (limit === undefined) return refuse(400, 'INVALID_INPUT', { path: 'limit' })
  const cursor = readCursor(c.req.query('cursor'), REGISTRATIONS_SORT)
  if (cursor === null) return refuse(400, 'INVALID_INPUT', { path: 'cursor' })
  const entity = await entityFor(c, type, id, 'read')
  if (!entity.ok) return entity
  const reader = await readerOf(c)
  let query = selectVisible(reader)
    .where(type === 'deal' ? 'r.deal_id' : 'r.contact_id', '=', entity.value.id)
    .orderBy('r.created_at', 'desc')
    .orderBy('r.id', 'desc')
  if (cursor) {
    query = query.where(afterPosition(timeKey('r.created_at'), 'desc', 'r.id', cursor))
  }
  return ok(await pageOf(reader, query, limit, REGISTRATIONS_SORT))
}

/** Регистрации за `[from, to)` в охвате читателя, в порядке прихода, после позиции `after`. */
export function selectPeriod(
  reader: Reader,
  { from, to, source }: Pick<RegistrationListQuery, 'from' | 'to' | 'source'>,
  after?: PagePosition,
) {
  // К UTC через Date: пояс дальше ±15:59 схема пропускает, а timestamptz — нет.
  const moment = (value: string) => sql`${new Date(value).toISOString()}::timestamptz`
  let query = selectVisible(reader).orderBy('r.created_at').orderBy('r.id')
  if (from !== undefined) query = query.where(sql<SqlBool>`r.created_at >= ${moment(from)}`)
  if (to !== undefined) query = query.where(sql<SqlBool>`r.created_at < ${moment(to)}`)
  if (source !== undefined) query = query.where('r.intake_source_id', '=', source)
  if (after) query = query.where(afterPosition(timeKey('r.created_at'), 'asc', 'r.id', after))
  return query
}

/**
 * Период допустим для охвата чтения сделок: «все» — любой; уже — `from` обязателен, и до `to`
 * (без него — до текущего момента) не больше SCOPED_PERIOD_DAYS суток по 24 часа.
 */
function periodAllowed(scope: Scope, { from, to }: RegistrationListQuery): boolean {
  if (scope === 'all') return true
  if (from === undefined) return false
  const end = to === undefined ? Date.now() : Date.parse(to)
  return end - Date.parse(from) <= SCOPED_PERIOD_DAYS * 86_400_000
}

/** Страница регистраций за период (`GET /v1/registrations`), в порядке прихода. */
async function listRegistrations(
  c: Ctx,
  query: RegistrationListQuery,
): Promise<Result<Page<RegistrationView>>> {
  const cursor = readCursor(query.cursor, PERIOD_SORT)
  if (cursor === null) return refuse(400, 'INVALID_INPUT', { path: 'cursor' })
  if (!periodAllowed(c.get('access').permissions.scopes.deals.read, query)) {
    return refuse(400, 'INVALID_INPUT', { path: 'from' })
  }
  const reader = await readerOf(c)
  return ok(await pageOf(reader, selectPeriod(reader, query, cursor), query.limit, PERIOD_SORT))
}

/** Маршруты регистраций; монтируются на `/v1` (пути — полные: `/registrations/{id}`, …). */
export function registrationsRoutes() {
  const respond = <T>(c: Ctx, outcome: Result<T>) =>
    typed(outcome.ok ? c.json(outcome.value as object, 200) : fail(c, outcome))
  const app = new OpenAPIHono<PermissionsEnv>()
  app.openapi(
    listRegistrationsRoute,
    async (c) =>
      respond(c, await listRegistrations(c, c.req.valid('query') as RegistrationListQuery)),
    refusalHook('INVALID_INPUT'),
  )
  app.openapi(
    getRegistrationRoute,
    async (c) => respond(c, await getRegistration(c, c.req.param('id') ?? '')),
    validationHook,
  )
  app.openapi(
    dealRegistrationsRoute,
    async (c) => respond(c, await recordRegistrations(c, 'deal', c.req.param('id') ?? '')),
    validationHook,
  )
  app.openapi(
    contactRegistrationsRoute,
    async (c) => respond(c, await recordRegistrations(c, 'contact', c.req.param('id') ?? '')),
    validationHook,
  )
  return app
}
