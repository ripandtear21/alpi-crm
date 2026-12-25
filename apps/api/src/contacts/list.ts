import type { Database } from '@alpi/db'
import {
  type ConditionEntity,
  can,
  customFieldOf,
  type FieldNames,
  type FilterGroup,
  fieldName,
  type ListCount,
  type ListSort,
  type Page,
  parseFilter,
  parseSort,
  type RolePermissions,
  type Scope,
  withoutUnavailable,
} from '@alpi/shared'
import { Hono } from 'hono'
import { type Kysely, sql } from 'kysely'
import { requestAuthor } from '../api-keys/actor.ts'
import { recordInRequest } from '../audit/record.ts'
import { withKnownCurrencies } from '../currencies/store.ts'
import { dealColumns, dealInScope } from '../deals/scope.ts'
import {
  type CsvValue,
  csvHeader,
  csvResponse,
  csvRow,
  EXPORT_BATCH,
  type ExportLanguage,
  exportFilename,
  readColumns,
  readLanguage,
  UTF8_BOM,
  unknownColumnText,
} from '../export/csv.ts'
import { type CustomNames, customCell, customHeaders, loadCustomNames } from '../export/custom.ts'
import { exportPortions } from '../export/portion.ts'
import { type CustomValues, visibleCustom } from '../fields/values.ts'
import { closedRefs } from '../filters/closed-refs.ts'
import { compileFilter, readFilterParam } from '../filters/compile.ts'
import { type CatalogField, catalogFor, listSortKey, unknownCustomSort } from '../filters/custom.ts'
import {
  afterPosition,
  countRows,
  decodePageCursor,
  encodePageCursor,
  type PagePosition,
  type SortKey,
  timeKey,
} from '../filters/page.ts'
import {
  type PermissionsEnv,
  requirePermission,
  requireStandalone,
} from '../middleware/permissions.ts'
import { requestViewer, type Viewer } from '../roles/scope.ts'
import {
  findVisibleFilter,
  pathOfMe,
  type SavedFilterRow,
  savedFilterViewer,
} from '../saved-filters/store.ts'
import { taskReadPredicate } from '../tasks/scope.ts'
import {
  cursorZone,
  exportZone,
  ownDay,
  pageZones,
  requestZones,
  type TimeZones,
  viewerClockSql,
} from '../time-zone/zones.ts'
import { listValueNames } from '../value-lists/value-lists.ts'
import { BIRTHDAY_DAY } from './birthdays.ts'
import { type Ctx, fail, type Outcome, ok, type Refusal, readLimit, refuse, UUID } from './http.ts'
import { contactScopePredicate } from './scope.ts'

// Список контактов (тикет crm-deals/12): `GET /v1/contacts/list` — страница с фильтром
// (filter=<JSON>, поля FILTER_FIELDS.contacts), сортировкой (sort=name|createdAt|updatedAt:
// asc|desc, по умолчанию createdAt:desc) и курсором; `GET /v1/contacts/count` — счётчик;
// `GET /v1/contacts/export.csv` — выгрузка (право export). Охват — охват чтения контактов
// (contacts/scope.ts), контакты в корзине не показываются. Прежний `GET /v1/contacts`
// (подсказки и карточки) не меняется.

// ---- Сохранённый фильтр списка: `filter_id` (тикет crm-filters/05) -------------------------
//
// Один разбор для сделок (deals/board.ts), контактов, организаций и задач (filters/tasks.ts,
// тикет crm-filters/17): `filter_id` — id сохранённого фильтра (saved-filters/store.ts). Фильтр должен быть виден тому, кто спрашивает
// (пользователь или ключ API), иначе 404 FILTER_NOT_FOUND — как несуществующий; фильтр другой
// сущности — 422 FILTER_TYPE_MISMATCH; не UUID — 400. Условия по пользовательским полям,
// недоступным роли, и о закрытых ей воронках не применяются, их число — `unavailableConditions` ответа (как у экрана,
// withoutUnavailable); «я» у ключа — 400. С `filter=` — оба условия через «І». Охват роли
// применяет сам список: фильтр его не расширяет.

/** Отказы разбора `filter_id`, кроме 400 своего списка. */
export type FilterIdErrorCode = 'FILTER_NOT_FOUND' | 'FILTER_TYPE_MISMATCH'

/** Условия сохранённого фильтра для того, кто спрашивает. */
export interface SavedListFilter {
  filter: FilterGroup
  /** Сколько условий не применено: поле скрыто от роли, в архиве или удалено. */
  unavailableConditions: number
}

/** Сохранённый фильтр и id из его условий, закрытые роли автора запроса (filters/closed-refs.ts). */
export interface ReadFilter extends SavedFilterRow {
  closed: ReadonlySet<string>
}

/**
 * Сохранённый фильтр сущности `entity` из параметра `filter_id`, видимый автору запроса; нет
 * параметра — undefined. `invalid` — 400 своего списка (путь `filter_id`).
 */
export async function readFilterId<C extends string>(
  c: Ctx,
  entity: ConditionEntity,
  invalid: (path: string, message?: string) => Refusal<C>,
): Promise<Outcome<ReadFilter | undefined, C | FilterIdErrorCode>> {
  const raw = c.req.query('filter_id')
  if (raw === undefined) return ok(undefined)
  if (!UUID.test(raw)) return invalid('filter_id')
  const db = c.get('db')
  const row = await findVisibleFilter(db, await savedFilterViewer(db, c.get('actor')), raw)
  if (!row) return refuse(404, 'FILTER_NOT_FOUND')
  if (row.entity !== entity) return refuse(422, 'FILTER_TYPE_MISMATCH')
  return ok({ ...row, closed: await closedRefs(c, [row.filter as FilterGroup]) })
}

/**
 * Условия сохранённого фильтра `row` для автора запроса: без полей вне каталога `custom`
 * (их число — `unavailableConditions`), заново проверенные parseFilter; «я» без `me` — 400. У
 * отказа по условию путь — `filter_id.and.0.value`, как у `filter`.
 */
export function savedListFilter<C extends string>(
  entity: ConditionEntity,
  row: Pick<ReadFilter, 'filter' | 'closed'>,
  custom: readonly CatalogField[],
  me: boolean,
  invalid: (path: string, message?: string) => Refusal<C>,
): Outcome<SavedListFilter, C> {
  const applied = withoutUnavailable(row.filter as FilterGroup, custom, row.closed)
  // Фильтр проверен при сохранении, но поля, их варианты и сами проверки с тех пор могли измениться.
  const parsed = parseFilter(entity, applied.filter, custom)
  if (!parsed.ok) {
    // Без недоступных условий номера в пути уже не те, что в сохранённом фильтре.
    const path = applied.removed === 0 ? parsed.error.path : ''
    return invalid(`filter_id${path}`, parsed.error.message)
  }
  if (!me && pathOfMe(entity, parsed.filter, custom) !== null) {
    return invalid('filter_id', 'значения «я» у ключа API нет')
  }
  return ok({ filter: parsed.filter, unavailableConditions: applied.removed })
}

/** Фильтр `filter=` и сохранённый фильтр через «І»; нет ни одного — undefined. */
export function bothFilters(
  param: FilterGroup | undefined,
  saved: FilterGroup | undefined,
): FilterGroup | undefined {
  return param && saved ? { and: [saved, param] } : (param ?? saved)
}

/** Строка списка контактов. */
export interface ContactListItem {
  id: string
  firstName: string
  lastName: string | null
  /** Основной телефон, как введён, или первый; null — телефонов нет. */
  phone: string | null
  email: string | null
  organizationId: string | null
  /** null — организации нет или она в корзине. */
  organizationName: string | null
  /** Должность и день рождения ГГГГ-ММ-ДД (тикет crm-deals/23); null — не указаны. */
  jobTitle: string | null
  birthday: string | null
  language: string | null
  possibleDuplicate: boolean
  /** Владелец (тикет crm-pipedrive-look/46): id участника проекта; null — нет. */
  ownerId: string | null
  /** Имя владельца — колонка «Власник» (тикет crm-pipedrive-look/19); null — владельца нет. */
  ownerName: string | null
  /**
   * Закрытые (выигранные и проигранные) сделки, где контакт основной, — не в архиве, только в
   * охвате сделок того, кто смотрит. Только если колонка запрошена (`columns`).
   */
  closedDeals?: number
  /** Открытые сделки, где контакт основной, не в архиве, в охвате сделок; если запрошена. */
  openDeals?: number
  /**
   * Дата (YYYY-MM-DD) ближайшей невыполненной задачи контакта в охвате задач того, кто смотрит;
   * null — задач с датой нет. Только если колонка запрошена.
   */
  nextTaskDate?: string | null
  /** Невыполненные задачи есть, но все без даты (тикет crm-tasks/16): `nextTaskDate` — null. */
  nextTaskUndated?: true
  /** Значения пользовательских полей по коду (fields/values.ts). */
  custom: CustomValues
  createdAt: string
  updatedAt: string
}

/**
 * Колонки списка контактов, которые считаются по сделкам и задачам (тикет crm-pipedrive-look/19):
 * выдача считает только запрошенные в `columns`; без `columns` — все.
 */
export const CONTACT_COUNTED_COLUMNS = ['closedDeals', 'openDeals', 'nextTaskDate'] as const
export type ContactCountedColumn = (typeof CONTACT_COUNTED_COLUMNS)[number]

/** Значения считаемых колонок одного контакта: только запрошенные. */
export type ContactCounted = Partial<
  Pick<ContactListItem, ContactCountedColumn | 'nextTaskUndated'>
>

/** Страница выдачи `/api/v1` (packages/shared, Page). */
export type ContactListPage = Page<ContactListItem>

type ContactSort = ListSort<'contacts'>
const DEFAULT_SORT: ContactSort = { column: 'createdAt', direction: 'desc' }

/** Имя владельца строки `contact` (тикет crm-pipedrive-look/46); владельца нет — null. */
const OWNER_NAME = sql<string | null>`(select u.name from "user" u where u.id = contact.owner_id)`

/**
 * Ключ сортировки по имени владельца: пустой — пустая строка, как у организаций
 * (organizations/list.ts) — первым по возрастанию, последним по убыванию.
 */
function ownerNameKey(): SortKey {
  const order = sql`coalesce(${OWNER_NAME}, '')`
  return { order, text: sql<string>`${order}`, cast: 'text' }
}

const SORT_KEYS: Record<ContactSort['column'], SortKey> = {
  name: {
    order: sql`concat_ws(' ', contact.first_name, contact.last_name)`,
    text: sql<string>`concat_ws(' ', contact.first_name, contact.last_name)`,
    cast: 'text',
  },
  // Имя владельца (тикет crm-pipedrive-look/19); пустой — пустая строка, как у организаций.
  owner: ownerNameKey(),
  createdAt: timeKey('contact.created_at'),
  updatedAt: timeKey('contact.updated_at'),
}

/** Кто смотрит список. */
export interface ContactListContext {
  db: Kysely<Database>
  projectId: string
  /** null — ключ API: «я» у него нет. */
  actorId: string | null
  /** Охват чтения контактов. */
  scope: Scope
  viewer: Viewer
  /** Права роли: какие группы полей видны (fields/access.ts). */
  permissions: RolePermissions
}

export interface ContactListQuery {
  filter: FilterGroup | undefined
  /** Пользовательские поля, которые видит пользователь (filters/custom.ts). */
  custom: readonly CatalogField[]
  /** Пояса запроса (time-zone/zones.ts): «сегодня» фильтра и день задачи — смотрящего. */
  zones: TimeZones
  sort: ContactSort
  cursor?: PagePosition
  limit: number
  /** Только с `filter_id`: сколько условий сохранённого фильтра не применено. */
  unavailableConditions?: number
  /** Какие считаемые колонки посчитать (тикет crm-pipedrive-look/19); нет — ни одной. */
  counted?: readonly ContactCountedColumn[]
}

type Result<T> = Outcome<T, 'INVALID_CONTACT' | 'CUSTOM_FIELD_UNKNOWN' | FilterIdErrorCode>

const invalid = (path: string, message?: string) =>
  refuse(400, 'INVALID_CONTACT', { path, ...(message ? { message } : {}) })
const unknownField = (field: string) => refuse(422, 'CUSTOM_FIELD_UNKNOWN', { field })

const sortName = (sort: ContactSort) => `${sort.column}:${sort.direction}`
const sortKey = (sort: ContactSort, custom: readonly CatalogField[]) =>
  listSortKey(sort.column, SORT_KEYS, 'contact', custom)

/** Кто смотрит список: участник или ключ API (тикет crm-filters/05: `GET /v1/contacts`). */
export async function contactListContext(c: Ctx): Promise<ContactListContext> {
  const db = c.get('db')
  const actor = c.get('actor')
  const { permissions } = c.get('access')
  return {
    db,
    projectId: c.get('projectId'),
    actorId: requestAuthor(actor).actorId,
    scope: permissions.scopes.contacts.read,
    viewer: await requestViewer(db, actor, permissions.pipelines),
    permissions,
  }
}

/** Тело ответа и `unavailableConditions`, если список шёл по `filter_id`. */
export function withUnavailable<T extends object>(
  body: T,
  { unavailableConditions }: { unavailableConditions?: number },
): T & { unavailableConditions?: number } {
  return unavailableConditions === undefined ? body : { ...body, unavailableConditions }
}

/**
 * Считаемые колонки из параметра `columns` (колонки списка через запятую, как у выгрузки): без
 * параметра — все, с ним — только названные. Неизвестная колонка — 400 `columns`, поле вне
 * каталога — 422.
 */
function readCounted(
  raw: string | undefined,
  custom: readonly CatalogField[],
): Result<readonly ContactCountedColumn[]> {
  if (raw === undefined) return ok(CONTACT_COUNTED_COLUMNS)
  const chosen = readColumns('contacts', raw, custom)
  if (!chosen.ok) {
    return chosen.unknownCustomField === undefined
      ? invalid('columns', unknownColumnText(chosen))
      : unknownField(chosen.unknownCustomField)
  }
  const columns: readonly string[] = chosen.columns
  return ok(CONTACT_COUNTED_COLUMNS.filter((column) => columns.includes(column)))
}

export async function readContactListQuery(c: Ctx): Promise<Result<ContactListQuery>> {
  const saved = await readFilterId(c, 'contacts', invalid)
  if (!saved.ok) return saved
  const custom = await catalogFor(
    c.get('db'),
    c.get('access').permissions,
    'contact',
    c.req.query('filter'),
    c.req.query('sort'),
    c.req.query('columns'),
    saved.value && JSON.stringify(saved.value.filter),
  )
  // У ключа API «я» нет — ни в filter=, ни в сохранённом фильтре.
  const me = c.get('actor').type === 'user'
  const filter = await withKnownCurrencies(
    c.get('db'),
    'contacts',
    readFilterParam('contacts', c.req.query('filter'), custom, { me }),
  )
  if (!filter.ok) {
    if (filter.unknownCustomField !== undefined) return unknownField(filter.unknownCustomField)
    return invalid(filter.path, filter.message)
  }
  const applied = saved.value && savedListFilter('contacts', saved.value, custom, me, invalid)
  if (applied && !applied.ok) return applied
  const limit = readLimit(c.req.query('limit'))
  if (limit === undefined) return invalid('limit')
  const rawSort = c.req.query('sort')
  const sort = rawSort === undefined ? DEFAULT_SORT : parseSort('contacts', rawSort, custom)
  if (!sort) {
    const unknown = rawSort === undefined ? null : unknownCustomSort(rawSort, custom)
    return unknown === null ? invalid('sort') : unknownField(unknown)
  }
  const rawCursor = c.req.query('cursor')
  const cursor =
    rawCursor === undefined
      ? undefined
      : decodePageCursor(rawCursor, sortName(sort), sortKey(sort, custom).cast)
  if (rawCursor !== undefined && cursor === undefined) return invalid('cursor')
  const counted = readCounted(c.req.query('columns'), custom)
  if (!counted.ok) return counted
  // Список дочитывается в поясе первой страницы (time-zone/zones.ts).
  const zones = await pageZones(c.get('db'), await requestZones(c), rawCursor)
  if (!zones) return invalid('cursor')
  return ok({
    filter: bothFilters(filter.filter, applied?.value.filter),
    custom,
    zones,
    sort,
    limit,
    counted: counted.value,
    ...(cursor ? { cursor } : {}),
    ...(applied ? { unavailableConditions: applied.value.unavailableConditions } : {}),
  })
}

/** Контакты в охвате, не в корзине, по фильтру. */
function baseQuery(
  ctx: ContactListContext,
  { filter, custom, zones }: Pick<ContactListQuery, 'filter' | 'custom' | 'zones'>,
) {
  let query = ctx.db
    .selectFrom('contact')
    .where('contact.deleted_at', 'is', null)
    .where((eb) => contactScopePredicate(eb, ctx.scope, ctx.viewer))
  if (filter !== undefined) {
    // Права и смотрящий — для условий по сделкам, задачам, товарам и организации контакта
    // (тикет crm-filters/22): без них построитель закрывает их по умолчанию.
    const tasks = { permissions: ctx.permissions, viewer: ctx.viewer }
    query = query.where(
      compileFilter('contacts', filter, { actorId: ctx.actorId, custom, zones, tasks }),
    )
  }
  return query
}

/**
 * Строки контактов страницы списка (все столбцы `contact`) и курсор следующей: их же отдаёт
 * `GET /v1/contacts?filter_id=` в форме карточки контакта (contacts.ts).
 */
export async function contactListRows(
  ctx: ContactListContext,
  { filter, custom: catalog, zones, sort, cursor, limit }: ContactListQuery,
) {
  const key = sortKey(sort, catalog)
  let query = baseQuery(ctx, { filter, custom: catalog, zones })
    .selectAll('contact')
    // Имя владельца — тем же запросом, без запроса на строку.
    .select(OWNER_NAME.as('owner_name'))
    .select(BIRTHDAY_DAY.as('birthday_day'))
    .select(key.text.as('sort_value'))
    .orderBy(key.order, sort.direction)
    .orderBy('contact.id', sort.direction)
    .limit(limit + 1)
  if (cursor) {
    query = query.where(afterPosition(key, sort.direction, 'contact.id', cursor))
  }
  const rows = await query.execute()
  const page = rows.slice(0, limit)
  const last = page.at(-1)
  const nextCursor =
    rows.length > limit && last
      ? encodePageCursor(sortName(sort), {
          v: last.sort_value,
          id: last.id,
          ...cursorZone(zones),
        })
      : null
  return { rows: page, next_cursor: nextCursor }
}

/**
 * Считаемые колонки `columns` контактов `ids` (тикет crm-pipedrive-look/19): по запросу на
 * колонку-группу (сделки, задачи) на всю страницу, без запроса на строку. Сделки — где контакт
 * основной, не в корзине, не в архиве, не слитые, в охвате чтения сделок того, кто смотрит (и
 * роль может смотреть сделки); задачи — люди задачи (`task_contact`), не выполненные, не в корзине, в охвате
 * чтения задач.
 */
export async function loadCounted(
  ctx: ContactListContext,
  ids: readonly string[],
  columns: readonly ContactCountedColumn[],
  zones: TimeZones,
): Promise<Map<string, ContactCounted>> {
  const result = new Map<string, ContactCounted>()
  if (ids.length === 0 || columns.length === 0) return result
  const wantDeals = columns.includes('openDeals') || columns.includes('closedDeals')
  const wantTask = columns.includes('nextTaskDate')
  const [deals, tasks] = await Promise.all([
    wantDeals ? countDeals(ctx, ids) : new Map<string, { open: number; closed: number }>(),
    wantTask ? nextTaskDates(ctx, ids, zones) : new Map<string, string | null>(),
  ])
  for (const id of ids) {
    const counted: ContactCounted = {}
    if (columns.includes('closedDeals')) counted.closedDeals = deals.get(id)?.closed ?? 0
    if (columns.includes('openDeals')) counted.openDeals = deals.get(id)?.open ?? 0
    if (wantTask) {
      counted.nextTaskDate = tasks.get(id) ?? null
      if (tasks.get(id) === null) counted.nextTaskUndated = true
    }
    result.set(id, counted)
  }
  return result
}

/**
 * Открытые и закрытые сделки контактов `ids` (контакт основной) одним запросом с группировкой.
 * Сделки в архиве не считаются, как в списке сделок по умолчанию: колонка не показывает больше
 * сделок, чем пользователь найдёт в списке (решено без владельца — подтвердить). Без права
 * «угоди: дивитись» — ни одной сделки, как у условий фильтра по сделкам контакта.
 */
async function countDeals(
  ctx: ContactListContext,
  ids: readonly string[],
): Promise<Map<string, { open: number; closed: number }>> {
  if (!can(ctx.permissions, 'deals', 'view')) return new Map()
  const rows = await ctx.db
    .selectFrom('deal')
    .select((eb) => eb.ref('deal.primary_contact_id').$notNull().as('contact_id'))
    .select(sql<number>`cast(count(*) filter (where deal.status = 'open') as int)`.as('open'))
    .select(
      sql<number>`cast(count(*) filter (where deal.status in ('won', 'lost')) as int)`.as('closed'),
    )
    .where('deal.primary_contact_id', 'in', ids)
    .where('deal.deleted_at', 'is', null)
    .where('deal.merged_into_id', 'is', null)
    .where('deal.archived_at', 'is', null)
    .where(dealInScope(dealColumns(), ctx.permissions.scopes.deals.read, ctx.viewer))
    .groupBy('deal.primary_contact_id')
    .execute()
  return new Map(rows.map((row) => [row.contact_id, { open: row.open, closed: row.closed }]))
}

/**
 * Дата ближайшей невыполненной задачи контактов `ids` (люди задачи, `task_contact`) одним
 * запросом с группировкой: задачи не в корзине, в охвате чтения задач (без права «задачі:
 * дивитись» — ни одной). Просроченная задача — тоже ближайшая, как в Pipedrive. Задачи есть, но все
 * без даты — null; задач нет — контакта в ответе нет.
 *
 * Это один день без времени, поэтому своими часами его экран не покажет: у задачи со временем это
 * день смотрящего (тикет crm-build/34).
 */
async function nextTaskDates(
  ctx: ContactListContext,
  ids: readonly string[],
  zones: TimeZones,
): Promise<Map<string, string | null>> {
  const day = ownDay(zones)
    ? sql`least(min(t.start_date) filter (where t.start_time is null),
        cast(${viewerClockSql(sql`min(t.start_date + t.start_time)`, zones)} as date))`
    : sql`min(t.start_date)`
  const rows = await ctx.db
    .selectFrom('task_contact as tc')
    .innerJoin('task as t', (join) =>
      join.onRef('t.project_id', '=', 'tc.project_id').onRef('t.id', '=', 'tc.task_id'),
    )
    .select('tc.contact_id')
    // date — текстом: иначе драйвер сдвинет её часовым поясом.
    .select(sql<string | null>`to_char(${day}, 'YYYY-MM-DD')`.as('start_date'))
    .where('tc.contact_id', 'in', ids)
    .where('t.done_at', 'is', null)
    .where('t.deleted_at', 'is', null)
    .where(taskReadPredicate(ctx, sql.ref('t.owner_id')))
    .groupBy('tc.contact_id')
    .execute()
  return new Map(rows.map((row) => [row.contact_id, row.start_date]))
}

export async function listContactsPage(
  ctx: ContactListContext,
  query: ContactListQuery,
): Promise<ContactListPage> {
  const { rows: page, next_cursor: nextCursor } = await contactListRows(ctx, query)
  const ids = page.map((row) => row.id)
  const firstOf = async (table: 'contact_phone' | 'contact_email', column: 'phone' | 'email') => {
    if (ids.length === 0) return new Map<string, string>()
    // Основной — первым, дальше по алфавиту: та же очередь, что в карточке контакта.
    const keys = await ctx.db
      .selectFrom(table)
      .select(['contact_id', sql<string>`${sql.ref(column)}`.as('key')])
      .where('contact_id', 'in', ids)
      .orderBy('contact_id')
      .orderBy('is_primary', 'desc')
      .orderBy(sql.ref(column))
      .execute()
    const first = new Map<string, string>()
    for (const row of keys) if (!first.has(row.contact_id)) first.set(row.contact_id, row.key)
    return first
  }
  const [phones, emails] = await Promise.all([
    firstOf('contact_phone', 'phone'),
    firstOf('contact_email', 'email'),
  ])
  const organizationIds = [
    ...new Set(page.flatMap((row) => (row.organization_id ? [row.organization_id] : []))),
  ]
  const organizations = new Map(
    organizationIds.length === 0
      ? []
      : (
          await ctx.db
            .selectFrom('organization')
            .select(['id', 'name'])
            .where('id', 'in', organizationIds)
            .where('deleted_at', 'is', null)
            .execute()
        ).map((row) => [row.id, row.name]),
  )
  const custom = await visibleCustom(
    ctx,
    'contact',
    page.map((row) => row.custom),
  )
  const counted = await loadCounted(ctx, ids, query.counted ?? [], query.zones)
  return {
    data: page.map((row, index) => ({
      id: row.id,
      firstName: row.first_name,
      lastName: row.last_name,
      phone: phones.get(row.id) ?? null,
      email: emails.get(row.id) ?? null,
      organizationId: row.organization_id,
      organizationName:
        row.organization_id === null ? null : (organizations.get(row.organization_id) ?? null),
      jobTitle: row.job_title,
      birthday: row.birthday_day,
      language: row.language,
      possibleDuplicate: row.possible_duplicate,
      ownerId: row.owner_id,
      ownerName: row.owner_id === null ? null : row.owner_name,
      ...counted.get(row.id),
      custom: custom[index] ?? {},
      createdAt: new Date(row.created_at).toISOString(),
      updatedAt: new Date(row.updated_at).toISOString(),
    })),
    next_cursor: nextCursor,
  }
}

export async function countContacts(
  ctx: ContactListContext,
  query: Pick<ContactListQuery, 'filter' | 'custom' | 'zones'>,
): Promise<ListCount> {
  return countRows(ctx.db, baseQuery(ctx, query).select('contact.id'))
}

function contactCell(
  item: ContactListItem,
  column: string,
  language: ExportLanguage,
  custom: { fields: readonly CatalogField[]; names: CustomNames },
  languages: ReadonlyMap<string, FieldNames>,
): CsvValue {
  const field = customFieldOf(custom.fields, column)
  if (field) return customCell(field, item.custom[field.code], custom.names, language)
  switch (column) {
    case 'name':
      return [item.firstName, item.lastName].filter(Boolean).join(' ')
    case 'phone':
      return item.phone
    case 'email':
      return item.email
    case 'organization':
      return item.organizationName
    case 'language': {
      // Название из справочника проекта, и у архивного значения.
      const names = item.language === null ? undefined : languages.get(item.language)
      return names ? fieldName(names, language) : item.language
    }
    case 'jobTitle':
      return item.jobTitle
    case 'birthday':
      return item.birthday
    case 'possibleDuplicate':
      return item.possibleDuplicate
    case 'createdAt':
      return item.createdAt
    case 'updatedAt':
      return item.updatedAt
    case 'closedDeals':
      return item.closedDeals ?? null
    case 'openDeals':
      return item.openDeals ?? null
    case 'nextTaskDate':
      return item.nextTaskDate ?? (item.nextTaskUndated ? WITHOUT_DATE[language] : null)
    case 'owner':
      return item.ownerName
    default:
      return null
  }
}

/** Ближайшая задача без даты в выгрузке — как в списке, а не пустая ячейка «задач нет». */
const WITHOUT_DATE: Record<ExportLanguage, string> = { uk: 'Без дати', ru: 'Без даты' }

/**
 * Заголовки колонок выгрузки контактов (тикет crm-pipedrive-look/19). Общий заголовок owner
 * выгрузки — «Відповідальний» сделки; у контакта — владелец.
 */
const CONTACT_HEADERS: Record<ExportLanguage, Record<string, string>> = {
  uk: {
    closedDeals: 'Закриті угоди',
    openDeals: 'Відкриті угоди',
    nextTaskDate: 'Дата наступної задачі',
    owner: 'Власник',
    jobTitle: 'Посада',
    birthday: 'День народження',
  },
  ru: {
    closedDeals: 'Закрытые сделки',
    openDeals: 'Открытые сделки',
    nextTaskDate: 'Дата следующей задачи',
    owner: 'Владелец',
    jobTitle: 'Должность',
    birthday: 'День рождения',
  },
}

/** `GET /v1/contacts/export.csv`: как у сделок (export/deals.ts), порции — в своих транзакциях. */
export async function exportContacts(c: Ctx, rootDb: Kysely<Database>): Promise<Response> {
  const ctx = await contactListContext(c)
  const query = await readContactListQuery(c)
  if (!query.ok) return fail(c, query)
  const { filter, custom: catalog, zones, sort, cursor: start, counted = [] } = query.value
  const chosen = readColumns('contacts', c.req.query('columns'), catalog)
  if (!chosen.ok) {
    return fail(
      c,
      chosen.unknownCustomField === undefined
        ? invalid('columns', unknownColumnText(chosen))
        : unknownField(chosen.unknownCustomField),
    )
  }
  const lang = readLanguage(c.req.query('lang'))
  if (!lang) return fail(c, invalid('lang'))
  const columns: readonly string[] = chosen.columns
  const language: ExportLanguage = lang
  const customFields = catalog.filter((field) => columns.includes(`custom.${field.id}`))
  const languages = await listValueNames(ctx.db, c.get('projectId'), 'contactLanguages')
  await recordInRequest(c, {
    action: 'export.downloaded',
    details: {
      list: 'contacts',
      columns,
      sort: sortName(sort),
      ...(filter ? { filter } : {}),
      ...exportZone(zones),
    },
  })
  const portion = exportPortions(c, rootDb)
  async function* rows(): AsyncGenerator<string> {
    yield UTF8_BOM +
      csvHeader(columns, language, {
        ...customHeaders(columns, catalog, language),
        ...CONTACT_HEADERS[language],
      })
    let cursor = start
    while (true) {
      const { page, names } = await portion(async (trx) => {
        const page = await listContactsPage(
          { ...ctx, db: trx },
          {
            filter,
            custom: catalog,
            zones,
            sort,
            limit: EXPORT_BATCH,
            // Только колонки выгрузки (readContactListQuery разобрал те же `columns`).
            counted,
            ...(cursor ? { cursor } : {}),
          },
        )
        const values = page.data.map((item) => item.custom)
        return { page, names: await loadCustomNames(trx, customFields, values) }
      })
      const custom = { fields: customFields, names }
      if (page.data.length > 0) {
        yield page.data
          .map((item) =>
            csvRow(columns.map((column) => contactCell(item, column, language, custom, languages))),
          )
          .join('')
      }
      if (page.next_cursor === null) return
      cursor = decodePageCursor(page.next_cursor, sortName(sort), sortKey(sort, catalog).cast)
      if (!cursor) throw new Error('выгрузка: курсор своей же страницы не разобрался')
    }
  }
  return csvResponse(exportFilename('contacts'), rows())
}

/**
 * Маршруты списка контактов: `/v1/contacts/list`, `/count`, `/export.csv`. Монтируются до
 * contactsRoutes, иначе `list` разобрался бы как id контакта. `rootDb` — для порций выгрузки.
 */
export function contactListRoutes(rootDb: Kysely<Database>) {
  const view = requirePermission('contacts', 'view')
  return new Hono<PermissionsEnv>()
    .get('/list', view, async (c) => {
      const query = await readContactListQuery(c)
      if (!query.ok) return fail(c, query)
      const page = await listContactsPage(await contactListContext(c), query.value)
      return c.json<ContactListPage>(withUnavailable(page, query.value))
    })
    .get('/count', view, async (c) => {
      const query = await readContactListQuery(c)
      if (!query.ok) return fail(c, query)
      const count = await countContacts(await contactListContext(c), query.value)
      return c.json<ListCount>(withUnavailable(count, query.value))
    })
    .get('/export.csv', view, requireStandalone('export'), (c) => exportContacts(c, rootDb))
}
