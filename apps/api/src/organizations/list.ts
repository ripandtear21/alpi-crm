import type { Database } from '@alpi/db'
import {
  customFieldOf,
  type FilterGroup,
  type ListCount,
  type ListSort,
  type Page,
  parseSort,
} from '@alpi/shared'
import { Hono } from 'hono'
import { type Kysely, sql } from 'kysely'
import { requestAuthor } from '../api-keys/actor.ts'
import { recordInRequest } from '../audit/record.ts'
import { type Ctx, fail, type Outcome, ok, readLimit, refuse } from '../contacts/http.ts'
import {
  bothFilters,
  type FilterIdErrorCode,
  readFilterId,
  savedListFilter,
  withUnavailable,
} from '../contacts/list.ts'
import { withKnownCurrencies } from '../currencies/store.ts'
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
import type { FieldViewer } from '../fields/access.ts'
import { type CustomValues, visibleCustom } from '../fields/values.ts'
import { compileFilter, readFilterParam } from '../filters/compile.ts'
import { type CatalogField, catalogFor, listSortKey, unknownCustomSort } from '../filters/custom.ts'
import {
  afterPosition,
  countRows,
  decodePageCursor,
  encodePageCursor,
  type PagePosition,
  type SortKey,
  textKey,
  timeKey,
} from '../filters/page.ts'
import {
  type PermissionsEnv,
  requirePermission,
  requireStandalone,
} from '../middleware/permissions.ts'
import { requestViewer } from '../roles/scope.ts'
import type { TaskScopeRole } from '../tasks/scope.ts'
import {
  cursorZone,
  exportZone,
  pageZones,
  requestZones,
  type TimeZones,
} from '../time-zone/zones.ts'

// Список организаций (тикет crm-deals/12): `GET /v1/organizations/list` — страница с фильтром,
// сортировкой (name|owner|createdAt|updatedAt, по умолчанию name:asc) и курсором,
// `GET /v1/organizations/count`, `GET /v1/organizations/export.csv` (право export). Охвата у
// организаций нет; организации в корзине не показываются.

export interface OrganizationListItem {
  id: string
  name: string
  address: string | null
  website: string | null
  /** Владелец (тикет crm-pipedrive-look/46): id участника проекта; null — нет. */
  ownerId: string | null
  /** Имя владельца — колонка «Власник»; null — владельца нет. */
  ownerName: string | null
  /** Значения пользовательских полей по коду (fields/values.ts). */
  custom: CustomValues
  createdAt: string
  updatedAt: string
}

/** Страница выдачи `/api/v1` (packages/shared, Page). */
export type OrganizationListPage = Page<OrganizationListItem>

type OrganizationSort = ListSort<'organizations'>

/** Имя владельца строки `organization` (тикет crm-pipedrive-look/46); владельца нет — null. */
const OWNER_NAME = sql<
  string | null
>`(select u.name from "user" u where u.id = organization.owner_id)`

/**
 * Ключ сортировки по имени владельца: пустой — пустая строка, как у поля «пользователь»
 * (filters/custom.ts, customSortKey) — первым по возрастанию, последним по убыванию.
 */
function ownerNameKey(): SortKey {
  const order = sql`coalesce(${OWNER_NAME}, '')`
  return { order, text: sql<string>`${order}`, cast: 'text' }
}
const DEFAULT_SORT: OrganizationSort = { column: 'name', direction: 'asc' }

const SORT_KEYS: Record<OrganizationSort['column'], SortKey> = {
  name: textKey('organization.name'),
  // Имя владельца; пустой — пустая строка, как у поля «пользователь» (filters/custom.ts).
  owner: ownerNameKey(),
  createdAt: timeKey('organization.created_at'),
  updatedAt: timeKey('organization.updated_at'),
}

export interface OrganizationListQuery {
  filter: FilterGroup | undefined
  /** Пользовательские поля, которые видит пользователь (filters/custom.ts). */
  custom: readonly CatalogField[]
  /** Пояса запроса (time-zone/zones.ts): «сегодня» фильтра — день смотрящего. */
  zones: TimeZones
  sort: OrganizationSort
  cursor?: PagePosition
  limit: number
  /** Только с `filter_id`: сколько условий сохранённого фильтра не применено. */
  unavailableConditions?: number
  /**
   * Права роли и тот, кто смотрит, — только с фильтром: охват сделок, задач и контактов в
   * условиях по связанным записям организации (тикет crm-filters/22).
   */
  role?: TaskScopeRole
}

type Result<T> = Outcome<T, 'INVALID_ORGANIZATION' | 'CUSTOM_FIELD_UNKNOWN' | FilterIdErrorCode>

/** Автор запроса для «я» в фильтре: null — ключ API (тикет crm-filters/05). */
const actorOf = (c: Ctx) => requestAuthor(c.get('actor')).actorId

const invalid = (path: string, message?: string) =>
  refuse(400, 'INVALID_ORGANIZATION', { path, ...(message ? { message } : {}) })
const unknownField = (field: string) => refuse(422, 'CUSTOM_FIELD_UNKNOWN', { field })

const sortName = (sort: OrganizationSort) => `${sort.column}:${sort.direction}`

const sortKey = (sort: OrganizationSort, custom: readonly CatalogField[]) =>
  listSortKey(sort.column, SORT_KEYS, 'organization', custom)

export async function readOrganizationListQuery(c: Ctx): Promise<Result<OrganizationListQuery>> {
  const saved = await readFilterId(c, 'organizations', invalid)
  if (!saved.ok) return saved
  const custom = await catalogFor(
    c.get('db'),
    c.get('access').permissions,
    'organization',
    c.req.query('filter'),
    c.req.query('sort'),
    c.req.query('columns'),
    saved.value && JSON.stringify(saved.value.filter),
  )
  // У ключа API «я» нет — ни в filter=, ни в сохранённом фильтре.
  const me = actorOf(c) !== null
  const filter = await withKnownCurrencies(
    c.get('db'),
    'organizations',
    readFilterParam('organizations', c.req.query('filter'), custom, { me }),
  )
  if (!filter.ok) {
    if (filter.unknownCustomField !== undefined) return unknownField(filter.unknownCustomField)
    return invalid(filter.path, filter.message)
  }
  const applied = saved.value && savedListFilter('organizations', saved.value, custom, me, invalid)
  if (applied && !applied.ok) return applied
  const limit = readLimit(c.req.query('limit'))
  if (limit === undefined) return invalid('limit')
  const rawSort = c.req.query('sort')
  const sort = rawSort === undefined ? DEFAULT_SORT : parseSort('organizations', rawSort, custom)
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
  // Список дочитывается в поясе первой страницы (time-zone/zones.ts).
  const zones = await pageZones(c.get('db'), await requestZones(c), rawCursor)
  if (!zones) return invalid('cursor')
  const combined = bothFilters(filter.filter, applied?.value.filter)
  const { permissions } = c.get('access')
  const role: TaskScopeRole | undefined =
    combined === undefined
      ? undefined
      : {
          permissions,
          viewer: await requestViewer(c.get('db'), c.get('actor'), permissions.pipelines),
        }
  return ok({
    filter: combined,
    custom,
    zones,
    sort,
    limit,
    ...(cursor ? { cursor } : {}),
    ...(applied ? { unavailableConditions: applied.value.unavailableConditions } : {}),
    ...(role ? { role } : {}),
  })
}

function baseQuery(
  db: Kysely<Database>,
  actorId: string | null,
  {
    filter,
    custom,
    zones,
    role,
  }: Pick<OrganizationListQuery, 'filter' | 'custom' | 'zones' | 'role'>,
) {
  let query = db.selectFrom('organization').where('organization.deleted_at', 'is', null)
  if (filter !== undefined) {
    // Без прав роли условия по связанным записям закрыты по умолчанию (filters/compile.ts).
    const viewer = { actorId, custom, zones, ...(role ? { tasks: role } : {}) }
    query = query.where(compileFilter('organizations', filter, viewer))
  }
  return query
}

/**
 * Строки организаций страницы списка (все столбцы `organization`) и курсор следующей: их же
 * отдаёт `GET /v1/organizations?filter_id=` в форме карточки (organizations.ts).
 */
export async function organizationListRows(
  db: Kysely<Database>,
  actorId: string | null,
  { filter, custom: catalog, zones, sort, cursor, limit, role }: OrganizationListQuery,
) {
  const key = sortKey(sort, catalog)
  let query = baseQuery(db, actorId, {
    filter,
    custom: catalog,
    zones,
    ...(role ? { role } : {}),
  })
    .selectAll('organization')
    // Имя владельца — тем же запросом, без запроса на строку.
    .select(OWNER_NAME.as('owner_name'))
    .select(key.text.as('sort_value'))
    .orderBy(key.order, sort.direction)
    .orderBy('organization.id', sort.direction)
    .limit(limit + 1)
  if (cursor) query = query.where(afterPosition(key, sort.direction, 'organization.id', cursor))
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

export async function listOrganizationsPage(
  viewer: FieldViewer,
  actorId: string | null,
  query: OrganizationListQuery,
): Promise<OrganizationListPage> {
  const { rows: page, next_cursor } = await organizationListRows(viewer.db, actorId, query)
  const custom = await visibleCustom(
    viewer,
    'organization',
    page.map((row) => row.custom),
  )
  return {
    data: page.map((row, index) => ({
      id: row.id,
      name: row.name,
      address: row.address,
      website: row.website,
      ownerId: row.owner_id,
      ownerName: row.owner_id === null ? null : row.owner_name,
      custom: custom[index] ?? {},
      createdAt: new Date(row.created_at).toISOString(),
      updatedAt: new Date(row.updated_at).toISOString(),
    })),
    next_cursor,
  }
}

export async function countOrganizations(
  db: Kysely<Database>,
  actorId: string | null,
  query: Pick<OrganizationListQuery, 'filter' | 'custom' | 'zones' | 'role'>,
): Promise<ListCount> {
  return countRows(db, baseQuery(db, actorId, query).select('organization.id'))
}

function organizationCell(
  item: OrganizationListItem,
  column: string,
  language: ExportLanguage,
  custom: { fields: readonly CatalogField[]; names: CustomNames },
): CsvValue {
  const field = customFieldOf(custom.fields, column)
  if (field) return customCell(field, item.custom[field.code], custom.names, language)
  switch (column) {
    case 'name':
      return item.name
    case 'address':
      return item.address
    case 'website':
      return item.website
    case 'owner':
      return item.ownerName
    case 'createdAt':
      return item.createdAt
    case 'updatedAt':
      return item.updatedAt
    default:
      return null
  }
}

/** Заголовок колонки «Власник» выгрузки организаций. */
const OWNER_HEADER: Record<ExportLanguage, string> = { uk: 'Власник', ru: 'Владелец' }

/** `GET /v1/organizations/export.csv`: порции — каждая в своей транзакции проекта. */
export async function exportOrganizations(c: Ctx, rootDb: Kysely<Database>): Promise<Response> {
  const query = await readOrganizationListQuery(c)
  if (!query.ok) return fail(c, query)
  const { filter, custom: catalog, zones, sort, cursor: start, role } = query.value
  const chosen = readColumns('organizations', c.req.query('columns'), catalog)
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
  const actorId = actorOf(c)
  const { permissions } = c.get('access')
  await recordInRequest(c, {
    action: 'export.downloaded',
    details: {
      list: 'organizations',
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
        // Общий заголовок owner выгрузки — «Відповідальний» сделки; у организации — владелец.
        owner: OWNER_HEADER[language],
      })
    let cursor = start
    while (true) {
      const { page, names } = await portion(async (trx) => {
        const page = await listOrganizationsPage({ db: trx, permissions }, actorId, {
          filter,
          custom: catalog,
          zones,
          sort,
          limit: EXPORT_BATCH,
          ...(role ? { role } : {}),
          ...(cursor ? { cursor } : {}),
        })
        const values = page.data.map((item) => item.custom)
        return { page, names: await loadCustomNames(trx, customFields, values) }
      })
      const custom = { fields: customFields, names }
      if (page.data.length > 0) {
        yield page.data
          .map((item) =>
            csvRow(columns.map((column) => organizationCell(item, column, language, custom))),
          )
          .join('')
      }
      if (page.next_cursor === null) return
      cursor = decodePageCursor(page.next_cursor, sortName(sort), sortKey(sort, catalog).cast)
      if (!cursor) throw new Error('выгрузка: курсор своей же страницы не разобрался')
    }
  }
  return csvResponse(exportFilename('organizations'), rows())
}

/** Маршруты списка организаций: `/v1/organizations/list`, `/count`, `/export.csv`. */
export function organizationListRoutes(rootDb: Kysely<Database>) {
  const view = requirePermission('organizations', 'view')
  return new Hono<PermissionsEnv>()
    .get('/list', view, async (c) => {
      const query = await readOrganizationListQuery(c)
      if (!query.ok) return fail(c, query)
      const page = await listOrganizationsPage(
        { db: c.get('db'), permissions: c.get('access').permissions },
        actorOf(c),
        query.value,
      )
      return c.json<OrganizationListPage>(withUnavailable(page, query.value))
    })
    .get('/count', view, async (c) => {
      const query = await readOrganizationListQuery(c)
      if (!query.ok) return fail(c, query)
      const count = await countOrganizations(c.get('db'), actorOf(c), query.value)
      return c.json<ListCount>(withUnavailable(count, query.value))
    })
    .get('/export.csv', view, requireStandalone('export'), (c) => exportOrganizations(c, rootDb))
}
