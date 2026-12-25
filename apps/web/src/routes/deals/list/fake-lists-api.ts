import {
  CUSTOM_FIELD_PREFIX,
  type CurrencyCode,
  can,
  FILTER_FIELD_ENTITY,
  type FieldDefinitionSummary,
  type FilterEntity,
  type FilterGroup,
  type FilterNode,
  fieldGroupAccess,
  fullPermissions,
  groupParts,
  isFilterGroup,
  LIST_COLUMNS,
  mentionsField,
  type PipelineRequiredFields,
  type PipelineSummary,
  parseCustomRef,
  type RolePermissions,
} from '@alpi/shared'
import type { PhoneMatch } from '../../../components/contact-form/contacts-api.ts'
import {
  type FakeFilterMenuApi,
  fakeFilterMenuApi,
} from '../../../components/filter-menu/fake-filter-menu-api.ts'
import { type FakeIdempotency, fakeIdempotency } from '../fake-idempotency.ts'
import type { DealWarnings } from '../owner-warning.ts'
import {
  type BulkJob,
  type BulkStart,
  type ContactRow,
  type DealRow,
  type DealTotals,
  type ListOwner,
  type ListRows,
  type ListScope,
  type ListsApi,
  ListsApiError,
  type OrganizationRow,
  type TrashItem,
} from './lists-api.ts'

// Подставной клиент списков для тестов: данные в памяти, фильтр и сортировка — как у API
// (настолько, насколько нужно тестам экранов), журнал вызовов, массовая операция идёт порциями
// при каждом опросе прогресса. Сохранённые фильтры — в подставном меню «Фільтр» (`menu`):
// `filter_id` выдачи берёт условия оттуда, как API (невидимый или удалённый — 404).

export const LIST_ME: ListOwner = { id: 'user-1', name: 'Власник' }
export const LIST_COLLEAGUE: ListOwner = { id: 'user-2', name: 'Остап Тестовий' }
export const LIST_PIPELINE = '00000000-0000-4000-9400-000000000001'
export const LIST_STAGE_NEW = '00000000-0000-4000-9400-000000000011'
export const LIST_STAGE_CALL = '00000000-0000-4000-9400-000000000012'
/** Команда подставного API: в ней — LIST_COLLEAGUE (teamMembers). */
export const LIST_TEAM = '00000000-0000-4000-9400-0000000000b1'

const PIPELINES: PipelineSummary[] = [
  {
    id: LIST_PIPELINE,
    code: 'alpi',
    name: 'ALPI',
    position: 1,
    isUpsell: false,
    archivedAt: null,
    stages: [
      { id: LIST_STAGE_NEW, pipelineId: LIST_PIPELINE, name: 'Новий лід', position: 1 },
      { id: LIST_STAGE_CALL, pipelineId: LIST_PIPELINE, name: 'Дзвінок', position: 2 },
    ],
  },
]

let counter = 0
const nextId = (prefix: string) => {
  counter += 1
  return `00000000-0000-4000-${prefix}-${String(counter).padStart(12, '0')}`
}

export function fakeDealRow(fields: Partial<DealRow> = {}): DealRow {
  return {
    id: nextId('9500'),
    title: 'Угода',
    pipelineId: LIST_PIPELINE,
    stageId: LIST_STAGE_NEW,
    amount: 0,
    currency: 'EUR',
    ownerId: LIST_ME.id,
    ownerName: LIST_ME.name,
    status: 'open',
    primaryContactId: nextId('9600'),
    contactName: 'Ірина Вигадана',
    stageChangedAt: '2026-11-01T10:00:00.000000Z',
    organizationId: null,
    organizationName: null,
    lostReasonId: null,
    lostReasonText: null,
    createdAt: '2026-11-01T10:00:00.000Z',
    wonAt: null,
    lostAt: null,
    archivedAt: null,
    expectedCloseDate: null,
    updatedAt: '2026-11-01T10:00:00.000Z',
    nextTask: fields.status === 'won' || fields.status === 'lost' ? null : { state: 'none' },
    labelIds: [],
    ...fields,
  }
}

export function fakeContactRow(fields: Partial<ContactRow> = {}): ContactRow {
  return {
    id: nextId('9700'),
    firstName: 'Ірина',
    lastName: 'Вигадана',
    phone: '+380671234567',
    email: null,
    organizationId: null,
    organizationName: null,
    jobTitle: null,
    birthday: null,
    language: null,
    possibleDuplicate: false,
    ownerId: null,
    ownerName: null,
    createdAt: '2026-11-01T10:00:00.000Z',
    updatedAt: '2026-11-01T10:00:00.000Z',
    ...fields,
  }
}

export function fakeOrganizationRow(fields: Partial<OrganizationRow> = {}): OrganizationRow {
  return {
    id: nextId('9800'),
    name: 'ТОВ Вигадка',
    address: null,
    website: null,
    ownerId: null,
    ownerName: null,
    createdAt: '2026-11-01T10:00:00.000Z',
    updatedAt: '2026-11-01T10:00:00.000Z',
    ...fields,
  }
}

export interface FakeListsCall {
  method: string
  entity?: string
  value?: unknown
}

/** Курсы НБУ подставного API: дата курса и гривен за единицу (тикет crm-rates/02). */
export interface FakeRates {
  date: string
  EUR: number
  USD: number
}

/**
 * Итог в гривнах по курсам `rates`, до копеек, и суммы валют без курса. Правило — как у API
 * (deals/board.ts, uahTotal), но в двоичных дробях: подставным суммам тестов хватает, точный расчёт в
 * копейках — только в API.
 */
export function fakeUahTotal(
  sums: Partial<Record<CurrencyCode, number>>,
  { date: _, ...known }: FakeRates,
): Pick<DealTotals, 'totalUah' | 'unrated'> {
  const rates: Partial<Record<CurrencyCode, number>> = { UAH: 1, ...known }
  let total = 0
  const unrated: Partial<Record<CurrencyCode, number>> = {}
  for (const [currency, sum = 0] of Object.entries(sums)) {
    const rate = rates[currency]
    if (rate !== undefined) total += sum * rate
    else if (sum !== 0) unrated[currency] = sum
  }
  const partial = Object.keys(unrated).length > 0
  return {
    ...(partial && total === 0 ? {} : { totalUah: Math.round(total * 100) / 100 }),
    ...(partial ? { unrated } : {}),
  }
}

export interface FakeListsApi extends ListsApi {
  rows: { deals: DealRow[]; contacts: ContactRow[]; organizations: OrganizationRow[] }
  /** Курсы НБУ для итога сделок; null — курсов нет. */
  rates: FakeRates | null
  /** Меню «Фільтр»: сохранённые фильтры (`filter_id` выдачи), люди и команды. */
  menu: FakeFilterMenuApi
  /** Участники команд: условие `owner in_team <id>`. */
  teamMembers: Record<string, string[]>
  /** Пользовательские поля всех сущностей (отдаются по сущности, без архивных). */
  customFields: FieldDefinitionSummary[]
  /** Обязательные поля по воронкам, кроме своих полей сделки (тикет crm-fields/12). */
  requiredByPipeline: Record<string, PipelineRequiredFields>
  trashItems: TrashItem[]
  /** Скольким сделкам вернётся восстановленный контакт: id контакта → число. */
  returnedDeals: Record<string, number>
  calls: FakeListsCall[]
  /**
   * Колонки списков «на сервере» (настройка вида одного пользователя, тикет
   * crm-pipedrive-look/14): тот же объект между двумя рендерами — другой браузер того же
   * пользователя. Списка нет — колонки по умолчанию.
   */
  savedColumns: Partial<Record<FilterEntity, string[]>>
  /**
   * Записи колонок по порядку, и отклонённые тоже (отдельно от `calls`: запись идёт и при
   * открытии — перенос).
   */
  columnSaves: { entity: FilterEntity; columns: string[] | null }[]
  /** Чтение колонок отклоняется этим отказом (сервер не ответил). */
  failColumns: Error | null
  /** Запись колонок отклоняется этим отказом (после проверки ключей). */
  failColumnSaves: Error | null
  permissions: RolePermissions
  /** Люди меню «Власники» и «кому назначить» (`/deals/owners`). Свою сделку передают всем — `transferOwners`. */
  ownerList: (ListOwner & { disabled?: true })[]
  /** Свои команды в ответе `GET /project/access` (тикеты crm-filters/31, crm-build/30). */
  teams: { id: string; name: string }[]
  /**
   * Администратор ли пользователь в ответе `GET /project/access`. По умолчанию — да, а с правами,
   * заданными тестом, — нет: так выглядит обычная роль, и со всеми правами тоже.
   */
  isAdmin: boolean
  /** Размер страницы списка (курсор — смещение). */
  pageSize: number
  /** Сколько записей массовая операция обрабатывает за один опрос. */
  bulkStep: number
  /** Следующий вызов, меняющий данные, отклоняется этим отказом. */
  failNext: Error | null
  /** У кого ещё есть телефон, который запишут в ячейке списка сделок; null — ни у кого. */
  phoneMatch: Omit<PhoneMatch, 'phone'> | null
  /** `Idempotency-Key` запуска массовой операции: повторы и потерянный ответ. */
  idempotency: FakeIdempotency
  /**
   * Обязательные поля этапов (тикет crm-pipedrive-look/17): id этапа → коды своих полей сделки.
   * Смена этапа без них — 422 STAGE_REQUIREMENTS_MISSING, как у API (deals/stage-requirements.ts).
   */
  stageRequirements: Record<string, string[]>
}

/** Свойство строки сделки → колонка поля контакта или организации (тикет crm-pipedrive-look/16). */
const RELATED_VALUES = {
  contactPhone: 'contact.phone',
  contactEmail: 'contact.email',
  organizationAddress: 'organization.address',
  organizationWebsite: 'organization.website',
} as const

/** Свои поля контакта и организации в строке сделки: свойство → запись. */
const RELATED_CUSTOM = { contactCustom: 'contact', organizationCustom: 'organization' } as const

/**
 * Строка сделки, как её отдаёт сервер с `columns`: значения полей контакта и организации, товары и
 * последняя заявка — только запрошенных колонок (apps/api/src/deals/board.ts), свои поля — только
 * запрошенные коды.
 */
function withRequestedColumns(
  row: Record<string, unknown>,
  columns: readonly string[],
  fields: readonly FieldDefinitionSummary[],
): Record<string, unknown> {
  const result = { ...row }
  if (!columns.includes('products')) delete result.productSummary
  if (!columns.some((column) => column.startsWith('registration.'))) delete result.lastRegistration
  for (const [key, column] of Object.entries(RELATED_VALUES)) {
    if (!columns.includes(column)) delete result[key]
    else result[key] = row[key] ?? null
  }
  for (const [key, record] of Object.entries(RELATED_CUSTOM)) {
    const codes = fields
      .filter((f) => f.entity === record && columns.includes(`${record}.custom.${f.id}`))
      .map((f) => f.code)
    if (codes.length === 0) {
      delete result[key]
      continue
    }
    const values = (row[key] ?? {}) as Record<string, unknown>
    result[key] = Object.fromEntries(
      Object.entries(values).filter(([code]) => codes.includes(code)),
    )
  }
  return result
}

/** Значения своих полей после правки: null — значение убрано. */
function withCustom(
  values: Readonly<Record<string, unknown>> | undefined,
  change: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...values }
  for (const [code, value] of Object.entries(change)) {
    if (value === null) delete next[code]
    else next[code] = value
  }
  return next
}

/** Значение строки для поля фильтра; `custom.<id>[.start|.end]` — из `custom` строки. */
function fieldValue(
  entity: FilterEntity,
  row: Record<string, unknown>,
  field: string,
  custom: readonly FieldDefinitionSummary[] = [],
): unknown {
  const ref = parseCustomRef(field)
  if (ref) {
    const definition = custom.find((f) => f.id === ref.key || f.code === ref.key)
    const value = definition
      ? (row.custom as Record<string, unknown> | undefined)?.[definition.code]
      : undefined
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      const parts = value as { amount?: unknown; from?: unknown; to?: unknown }
      if (ref.part === 'start') return parts.from
      if (ref.part === 'end') return parts.to
      return parts.amount
    }
    return value
  }
  if (entity === 'deals') {
    const map: Record<string, unknown> = {
      pipeline: row.pipelineId,
      stage: row.stageId,
      owner: row.ownerId,
      archived: row.archivedAt !== null,
      lostReason: row.lostReasonId,
      organization: row.organizationId,
      nextTask: (row.nextTask as { state?: string } | null)?.state ?? null,
      'contact.phone': row.contactPhone,
      'contact.email': row.contactEmail,
    }
    if (field in map) return map[field]
  }
  if (entity === 'contacts' && field === 'name') {
    return [row.firstName, row.lastName].filter(Boolean).join(' ')
  }
  if (entity === 'contacts' && field === 'organization') return row.organizationId
  // Условие «Власник» контакта и организации — по id владельца, как сервер.
  if (entity !== 'deals' && field === 'owner') return row.ownerId
  return row[field]
}

/** Числа сравниваются как числа, остальное — как строки. */
function compare(value: unknown, target: unknown): number {
  if (typeof value === 'number' && typeof target === 'number') return value - target
  return String(value).localeCompare(String(target))
}

/** Подходит ли строка под фильтр (подставные клиенты списка и канбана). */
export function matchesFilter(
  entity: FilterEntity,
  row: Record<string, unknown>,
  node: FilterNode,
  custom: readonly FieldDefinitionSummary[] = [],
  teamMembers: Readonly<Record<string, readonly string[]>> = {},
): boolean {
  if (isFilterGroup(node)) {
    const { op, items } = groupParts(node)
    if (items.length === 0) return true
    return op === 'and'
      ? items.every((item) => matchesFilter(entity, row, item, custom, teamMembers))
      : items.some((item) => matchesFilter(entity, row, item, custom, teamMembers))
  }
  const value = fieldValue(entity, row, node.field, custom)
  const target = node.value === 'me' ? LIST_ME.id : node.value
  const many = Array.isArray(value) ? (value as unknown[]) : [value]
  switch (node.op) {
    case 'eq':
      return value === target
    case 'neq':
      return value !== target
    case 'in':
      return Array.isArray(target) && many.some((v) => (target as unknown[]).includes(v))
    case 'not_in':
      return Array.isArray(target) && !many.some((v) => (target as unknown[]).includes(v))
    case 'between': {
      if (!Array.isArray(target) || value === null || value === undefined) return false
      const [from, to] = target as (string | number)[]
      return (
        (from as string | number) <= (value as string | number) &&
        (value as string | number) <= (to as string | number)
      )
    }
    case 'lt':
      return compare(value, target) < 0
    case 'lte':
      return compare(value, target) <= 0
    case 'gt':
      return compare(value, target) > 0
    case 'gte':
      return compare(value, target) >= 0
    case 'contains':
      return String(value ?? '')
        .toLowerCase()
        .includes(String(target).toLowerCase())
    // «Не …» у текста пропускают пустые значения, как на сервере (crm-filters/02).
    case 'not_contains':
      return (
        value !== null &&
        value !== undefined &&
        !String(value).toLowerCase().includes(String(target).toLowerCase())
      )
    case 'starts_with':
      return String(value ?? '')
        .toLowerCase()
        .startsWith(String(target).toLowerCase())
    case 'not_starts_with':
      return (
        value !== null &&
        value !== undefined &&
        !String(value).toLowerCase().startsWith(String(target).toLowerCase())
      )
    case 'in_team':
      return (teamMembers[String(target)] ?? []).includes(String(value))
    // Порядка и истории этапов, периодов «з — по» подставной клиент не знает.
    case 'includes':
    case 'first_in_pipeline':
    case 'was':
      return false
    case 'empty':
      return value === null || value === undefined
    case 'not_empty':
      return value !== null && value !== undefined
  }
}

export function fakeListsApi(
  initial: Partial<FakeListsApi['rows']> = {},
  permissions?: RolePermissions,
): FakeListsApi {
  const jobs = new Map<string, BulkJob & { ids: string[]; params: Record<string, unknown> }>()
  /** Дерево выдачи: `filter` и условия сохранённого фильтра `filterId` через «І», как у API. */
  const scoped = (entity: FilterEntity, { filter, filterId }: ListScope): FilterGroup => {
    if (filterId === undefined) return filter
    const saved = api.menu.saved.find((f) => f.id === filterId)
    if (!saved) throw new ListsApiError(404, 'FILTER_NOT_FOUND')
    if (saved.type !== entity) throw new ListsApiError(422, 'FILTER_TYPE_MISMATCH')
    return { and: [saved.conditions, filter] }
  }
  /** Отказ `failNext` — один раз, следующему вызову, меняющему данные. */
  const takeFailure = () => {
    if (!api.failNext) return
    const error = api.failNext
    api.failNext = null
    throw error
  }
  /** Действие с `Idempotency-Key` формы обязательных полей; без ключа — как есть. */
  const keyed = (key: string | undefined, body: unknown, run: () => void) => {
    const answer = async (): Promise<DealWarnings> => {
      run()
      return {}
    }
    return key === undefined ? answer() : api.idempotency.run(key, body, answer)
  }
  /** Сделка, которую роль может менять (как сервер: право «угоди: змінювати»), иначе отказ. */
  const editableDeal = (dealId: string): DealRow => {
    const deal = api.rows.deals.find((d) => d.id === dealId)
    if (!deal) throw new ListsApiError(404, 'DEAL_NOT_FOUND')
    if (!can(api.permissions, 'deals', 'edit')) throw new ListsApiError(403, 'PERMISSION_DENIED')
    return deal
  }
  const api: FakeListsApi = {
    rows: { deals: [], contacts: [], organizations: [], ...initial },
    menu: fakeFilterMenuApi([], {
      users: [LIST_ME, LIST_COLLEAGUE],
      teams: [{ id: LIST_TEAM, name: 'Франч' }],
    }),
    teamMembers: { [LIST_TEAM]: [LIST_COLLEAGUE.id] },
    customFields: [],
    trashItems: [],
    returnedDeals: {},
    rates: null,
    calls: [],
    savedColumns: {},
    columnSaves: [],
    failColumns: null,
    failColumnSaves: null,
    permissions: permissions ?? fullPermissions(),
    ownerList: [LIST_ME, LIST_COLLEAGUE],
    teams: [{ id: LIST_TEAM, name: 'Франч' }],
    isAdmin: permissions === undefined,
    pageSize: 50,
    bulkStep: 1000,
    failNext: null,
    phoneMatch: null,
    idempotency: fakeIdempotency(ListsApiError),
    stageRequirements: {},

    async access() {
      return {
        userId: LIST_ME.id,
        teamId: api.teams[0]?.id ?? null,
        teams: api.teams,
        isAdmin: api.isAdmin,
        permissions: api.permissions,
      }
    },
    async pipelines() {
      return PIPELINES
    },
    requiredByPipeline: {},
    async requiredFields(_projectId, pipelineId) {
      return api.requiredByPipeline[pipelineId] ?? { rules: [], custom: [], hiddenStages: [] }
    },
    async transferOwners() {
      return [LIST_ME, LIST_COLLEAGUE]
    },
    async lostReasons() {
      return []
    },
    async fields(_projectId, entity) {
      // Как сервер (apps/api/src/fields/fields.ts): без права смотреть записи сущности — отказ,
      // поля скрытых от роли групп не отдаются.
      const resource = (
        { deal: 'deals', contact: 'contacts', organization: 'organizations' } as const
      )[entity]
      if (!can(api.permissions, resource, 'view')) {
        throw new ListsApiError(403, 'PERMISSION_DENIED')
      }
      return api.customFields.filter(
        (f) =>
          f.entity === entity &&
          f.archivedAt === null &&
          fieldGroupAccess(api.permissions, { id: f.groupId, entity }) !== 'hidden',
      )
    },
    async page<E extends FilterEntity>(
      _projectId: string,
      entity: E,
      query: ListScope & {
        sort: string
        cursor?: string
        limit?: number
        columns?: readonly string[]
      },
    ) {
      api.calls.push({ method: 'page', entity, value: query })
      const tree = scoped(entity, query)
      const [column = '', direction] = query.sort.split(':')
      const custom = api.customFields.filter((f) => f.entity === FILTER_FIELD_ENTITY[entity])
      const sortValue = (row: Record<string, unknown>) => {
        if (parseCustomRef(column)) return fieldValue(entity, row, column, custom)
        // «Наступна задача» — по началу ближайшей задачи; без неё — в конце (как сервер).
        if (column === 'nextTask') {
          const next = row.nextTask as { startDate?: string; startTime?: string | null } | null
          const end = direction === 'desc' ? '' : '9999-12-31T99:99'
          return next?.startDate ? `${next.startDate}T${next.startTime ?? '24:00'}` : end
        }
        // Имя ответственного, контакта и организации сделки — по имени, как сервер.
        if (entity === 'deals' && (column === 'owner' || column === 'contact')) {
          return row[`${column}Name`]
        }
        // «Власник» контакта и организации — по имени владельца (тикеты 46, 19).
        if (column === 'owner') return row.ownerName
        if (entity === 'deals' && column === 'organization') return row.organizationName
        return row[column]
      }
      const empty = (value: unknown) => value === null || value === undefined || value === ''
      // Сделки — как сервер: без условия на архив архивные скрыты; без условия на статус и без
      // `closed` — только открытые (тикет crm-pipedrive-look/37).
      const defaults: FilterNode[] = []
      if (entity === 'deals' && !mentionsField(tree, 'archived')) {
        defaults.push({ field: 'archived', op: 'eq', value: false })
      }
      if (entity === 'deals' && !query.closed && !mentionsField(tree, 'status')) {
        defaults.push({ field: 'status', op: 'eq', value: 'open' })
      }
      const filter = defaults.length > 0 ? { and: [tree, ...defaults] } : tree
      const rows = (api.rows[entity] as unknown as Record<string, unknown>[])
        .filter((row) => matchesFilter(entity, row, filter, custom, api.teamMembers))
        .sort((a, b) => {
          const left = sortValue(a)
          const right = sortValue(b)
          // Сделки — как сервер (тикет crm-filters/24): пустые в конце при обоих направлениях.
          if (entity === 'deals' && empty(left) !== empty(right)) return empty(left) ? 1 : -1
          const order =
            typeof left === 'number' && typeof right === 'number'
              ? left - right
              : String(left ?? '').localeCompare(String(right ?? ''))
          // Равные сделки — по id в том же направлении, как сервер.
          const tie = order || (entity === 'deals' ? String(a.id).localeCompare(String(b.id)) : 0)
          return direction === 'desc' ? -tie : tie
        })
      const start = query.cursor === undefined ? 0 : Number(query.cursor)
      const next = start + (query.limit ?? api.pageSize)
      const items = rows.slice(start, next)
      return {
        items: (entity === 'deals'
          ? items.map((row) => withRequestedColumns(row, query.columns ?? [], api.customFields))
          : items) as unknown as ListRows[E][],
        nextCursor: next < rows.length ? String(next) : null,
      }
    },
    async count(projectId, entity, scope) {
      const size = api.pageSize
      api.pageSize = Number.MAX_SAFE_INTEGER
      const pending = api.page(projectId, entity, { ...scope, sort: 'id:asc' })
      api.pageSize = size
      api.calls.pop()
      const page = await pending
      return { count: page.items.length, approximate: false }
    },
    async dealTotals(projectId, scope) {
      // Размер страницы возвращается сразу, до await: тело page синхронно, а параллельный
      // запрос страницы списка не должен застать «бесконечную» страницу.
      const size = api.pageSize
      api.pageSize = Number.MAX_SAFE_INTEGER
      const pending = api.page(projectId, 'deals', { ...scope, sort: 'id:asc' })
      api.pageSize = size
      api.calls.pop()
      const page = await pending
      const sums: Partial<Record<CurrencyCode, number>> = {}
      for (const row of page.items) {
        const currency = row.currency
        sums[currency] = (sums[currency] ?? 0) + row.amount
      }
      const rates = api.rates
      return rates
        ? {
            count: page.items.length,
            sums,
            ...fakeUahTotal(sums, rates),
            rateDate: rates.date,
          }
        : { count: page.items.length, sums, rateDate: null }
    },
    async columns(_projectId, entity) {
      if (api.failColumns) throw api.failColumns
      return structuredClone(api.savedColumns[entity] ?? null)
    },
    async saveColumns(_projectId, entity, columns) {
      api.columnSaves.push({ entity, columns: columns === null ? null : [...columns] })
      // Ключи проверяются, как на сервере (apps/api/src/view-settings/routes.ts, parseColumns):
      // колонка списка или поле из каталога роли (не в архиве, не удалено, группа не скрыта),
      // без повторов, от 1 до 100; иначе — 400 с путём неверной части.
      if (columns !== null) {
        if (columns.length === 0 || columns.length > 100) {
          throw new ListsApiError(400, 'INVALID_VIEW_SETTING', { path: 'columns' })
        }
        const builtIn: readonly string[] = LIST_COLUMNS[entity]
        // У сделок — ещё свои поля основного контакта и организации (тикет
        // crm-pipedrive-look/16): `contact.custom.<id>`, `organization.custom.<id>`.
        const prefixes: Partial<Record<string, string>> = {
          [FILTER_FIELD_ENTITY[entity]]: CUSTOM_FIELD_PREFIX,
          ...(entity === 'deals'
            ? {
                contact: `contact.${CUSTOM_FIELD_PREFIX}`,
                organization: `organization.${CUSTOM_FIELD_PREFIX}`,
              }
            : {}),
        }
        const writable = (key: string) =>
          builtIn.includes(key) ||
          api.customFields.some(
            (f) =>
              prefixes[f.entity] !== undefined &&
              `${prefixes[f.entity]}${f.id}` === key &&
              f.archivedAt === null &&
              f.purgeRequestedAt === null &&
              fieldGroupAccess(api.permissions, { id: f.groupId, entity: f.entity }) !== 'hidden',
          )
        const bad = columns.findIndex((key, i) => !writable(key) || columns.indexOf(key) !== i)
        if (bad !== -1) {
          throw new ListsApiError(400, 'INVALID_VIEW_SETTING', { path: `columns.${bad}` })
        }
      }
      if (api.failColumnSaves) throw api.failColumnSaves
      if (columns === null) delete api.savedColumns[entity]
      else api.savedColumns[entity] = [...columns]
      return columns === null ? null : [...columns]
    },
    async exportCsv(_projectId, entity, query) {
      api.calls.push({ method: 'exportCsv', entity, value: query })
      return new Blob(['\uFEFF'])
    },
    startBulk: (projectId, input: BulkStart, key) =>
      api.idempotency.run(key, input, async () => {
        api.calls.push({ method: 'startBulk', value: input })
        if (api.failNext) {
          const error = api.failNext
          api.failNext = null
          throw error
        }
        let ids: string[]
        if ('ids' in input.selection) ids = input.selection.ids
        else {
          const size = api.pageSize
          api.pageSize = Number.MAX_SAFE_INTEGER
          // Массовая операция по фильтру берёт все статусы, как сервер (deals/bulk.ts).
          const all = await api.page(projectId, 'deals', {
            filter: input.selection.filter,
            closed: true,
            sort: 'id:asc',
          })
          api.pageSize = size
          api.calls.pop()
          ids = all.items.map((d) => d.id)
        }
        const job = {
          id: nextId('9a00'),
          action: input.action,
          status: 'queued' as const,
          total: ids.length,
          processed: 0,
          failed: 0,
          failure: null,
          errors: [],
          ids,
          params: input.params ?? {},
        }
        jobs.set(job.id, job)
        return job
      }),
    async bulkJob(_projectId, id) {
      const job = jobs.get(id)
      if (!job) throw new ListsApiError(404, 'BULK_JOB_NOT_FOUND')
      const portion = job.ids.slice(job.processed, job.processed + api.bulkStep)
      for (const dealId of portion) {
        const deal = api.rows.deals.find((d) => d.id === dealId)
        if (!deal) continue
        if (job.action === 'deals.archive') deal.archivedAt = new Date().toISOString()
        if (job.action === 'deals.unarchive') deal.archivedAt = null
      }
      job.processed += portion.length
      job.status = job.processed >= job.ids.length ? 'done' : 'running'
      return { ...job }
    },
    async updateDeal(_projectId, dealId, change) {
      api.calls.push({ method: 'updateDeal', entity: dealId, value: change })
      takeFailure()
      const deal = editableDeal(dealId)
      const { custom, ...fields } = change
      Object.assign(deal, fields, fields.amount === null ? { amount: 0 } : {})
      if (change.ownerId !== undefined) {
        deal.ownerName =
          [LIST_ME, LIST_COLLEAGUE].find((owner) => owner.id === change.ownerId)?.name ?? null
      }
      if (change.organizationId !== undefined) {
        deal.organizationName =
          api.rows.organizations.find((o) => o.id === change.organizationId)?.name ?? null
      }
      if (change.primaryContactId !== undefined) {
        const contact = api.rows.contacts.find((c) => c.id === change.primaryContactId)
        deal.contactName = contact
          ? [contact.firstName, contact.lastName].filter(Boolean).join(' ')
          : null
      }
      if (custom) deal.custom = withCustom(deal.custom, custom)
      return {}
    },
    changeDealStage: (_projectId, dealId, stageId, custom, fill, key) =>
      keyed(key, { stageId, custom, fill }, () => {
        api.calls.push({
          method: 'changeDealStage',
          entity: dealId,
          value: { stageId, custom, ...(fill ? { fill } : {}) },
        })
        takeFailure()
        const deal = editableDeal(dealId)
        const values = withCustom(deal.custom, custom ?? {})
        const missing = (api.stageRequirements[stageId] ?? []).filter(
          (code) => values[code] === undefined,
        )
        if (missing.length > 0) {
          throw new ListsApiError(422, 'STAGE_REQUIREMENTS_MISSING', {
            fields: missing,
            names: missing.map((code) => ({ code, nameUk: code, nameRu: null })),
            hiddenCount: 0,
          })
        }
        deal.stageId = stageId
        deal.custom = values
      }),
    async updateRelated(_projectId, record, id, change) {
      api.calls.push({ method: 'updateRelated', entity: `${record}:${id}`, value: change })
      takeFailure()
      if (!can(api.permissions, record === 'contact' ? 'contacts' : 'organizations', 'edit')) {
        throw new ListsApiError(403, 'PERMISSION_DENIED')
      }
      const value = (text: string | null | undefined) =>
        text === undefined ? undefined : text === null || text.trim() === '' ? null : text.trim()
      for (const deal of api.rows.deals) {
        if (record === 'contact' && deal.primaryContactId === id) {
          if (change.phone !== undefined) deal.contactPhone = value(change.phone) ?? null
          if (change.email !== undefined) deal.contactEmail = value(change.email) ?? null
          if (change.custom) deal.contactCustom = withCustom(deal.contactCustom, change.custom)
        }
        if (record === 'organization' && deal.organizationId === id) {
          if (change.address !== undefined) deal.organizationAddress = value(change.address) ?? null
          if (change.website !== undefined) deal.organizationWebsite = value(change.website) ?? null
          if (change.custom) {
            deal.organizationCustom = withCustom(deal.organizationCustom, change.custom)
          }
        }
      }
      const phone = value(change.phone)
      if (!phone) return null
      return { phone, phones: [phone], match: api.phoneMatch && { ...api.phoneMatch, phone } }
    },
    async trash(_projectId, type) {
      return { items: api.trashItems.filter((item) => item.type === type), nextCursor: null }
    },
    async restore(_projectId, { type, id }) {
      api.calls.push({ method: 'restore', entity: type, value: id })
      if (api.failNext) {
        const error = api.failNext
        api.failNext = null
        throw error
      }
      api.trashItems = api.trashItems.filter((item) => item.id !== id)
      return { returnedDeals: api.returnedDeals[id] ?? 0 }
    },
    async purge(_projectId, { type, id }) {
      api.calls.push({ method: 'purge', entity: type, value: id })
      api.trashItems = api.trashItems.filter((item) => item.id !== id)
    },
  }
  api.menu.dealOwners = async () => api.ownerList
  return api
}
