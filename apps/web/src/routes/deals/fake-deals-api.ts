import {
  DEFAULT_KANBAN_SORT,
  type FieldDefinitionSummary,
  type FilterGroup,
  fullPermissions,
  type LostReasonGroupSummary,
  mentionsField,
  type PipelineSummary,
  type ProductSummary,
  type ProjectAccess,
} from '@alpi/shared'
import { findsContact } from '../../components/contact-form/fake-contact-search.ts'
import type { DealFill } from '../../components/custom-fields/system-fields-form.tsx'
import {
  type FakeFilterMenuApi,
  fakeFilterMenuApi,
} from '../../components/filter-menu/fake-filter-menu-api.ts'
import {
  type BoardDeal,
  type BoardScope,
  type ContactOption,
  type DealCurrency,
  type DealOwner,
  type DealsApi,
  DealsApiError,
  type NewDealInput,
  type OrganizationOption,
  type PipelineAggregates,
  type ViewSettings,
} from './deals-api.ts'
import { type FakeIdempotency, fakeIdempotency } from './fake-idempotency.ts'
import { type FakeRates, fakeUahTotal, matchesFilter } from './list/fake-lists-api.ts'
import type { DealWarnings } from './owner-warning.ts'

// Подставной клиент канбана для тестов: данные в памяти, как их отдаёт API (новые на этапе
// сверху, страницы по `pageSize` с курсором), и журнал вызовов. `failNext` — следующее действие
// (смена этапа, выигрыш, проигрыш, «взять», создание) отклоняется этим отказом.
// Выбор канбана (тикет crm-filters/19) — как у API: `filterId` и `filter` через «І», статус по
// умолчанию open, а с условием по статусу или «закрытыми» — любой; `sort` — пустые в конце при
// обоих направлениях, равные — по id; без `sort` — порядок массива (новые на этапе сверху).
// Организации окна «Нова угода» (тикет crm-pipedrive-look/22) — `organizations`: поиск по части
// названия, создание добавляет в список; созданная сделка получает метки и название организации.

/** Текущий пользователь подставного входа (routes/auth/fake-auth-api.ts). */
export const FAKE_ME: DealOwner = { id: 'user-1', name: 'Власник' }
export const FAKE_COLLEAGUE: DealOwner = { id: 'user-2', name: 'Остап Тестовий' }

export const PIPELINE_ID = '00000000-0000-4000-9200-000000000001'
export const STAGE_NEW = '00000000-0000-4000-9200-000000000011'
export const STAGE_CONTACT = '00000000-0000-4000-9200-000000000012'
export const STAGE_PAYMENT = '00000000-0000-4000-9200-000000000013'
export const REASON_EXPENSIVE = '00000000-0000-4000-9200-000000000031'
/** Организация контакта «Марко Вигаданий» из `contacts` по умолчанию. */
export const ORGANIZATION_ID = '00000000-0000-4000-9200-000000000041'

export interface FakeDealsCall {
  action: 'changeStage' | 'win' | 'lose' | 'take' | 'create' | 'createOrganization' | 'stagePage'
  dealId?: string
  value?: unknown
  /** Значения обязательных полей, ушедшие вместе с действием (тикет crm-fields/04). */
  custom?: Record<string, unknown>
  /** И значения обязательных системных полей (тикет crm-fields/11). */
  fill?: DealFill
}

export interface FakeDealsApi extends DealsApi {
  deals: BoardDeal[]
  menu: FakeFilterMenuApi
  /** Настройки вида пользователя «на сервере»; null — строки нет (умолчание). */
  settings: ViewSettings | null
  /** Следующий `saveViewSettings` отклоняется этим отказом. */
  failSettings: DealsApiError | null
  /** Пользовательские поля сделки (тикет crm-fields/07). */
  customFields: FieldDefinitionSummary[]
  /** Пользовательские поля контакта: «всегда» нового контакта формы «+ Угода» (тикет crm-fields/04). */
  contactCustomFields: FieldDefinitionSummary[]
  /** Права пользователя в проекте; по умолчанию — администратор (все группы «изменять»). */
  me: ProjectAccess
  /** Настройка проекта «Вимагати причину програшу» (тикет crm-deals/25). */
  reasonRequired: boolean
  /** Поля карточки канбана по воронкам. */
  cardFieldIds: Record<string, string[]>
  calls: FakeDealsCall[]
  failNext: DealsApiError | null
  /** `Idempotency-Key` создания: повторы и потерянный ответ. */
  idempotency: FakeIdempotency
  pageSize: number
  contacts: ContactOption[]
  /** Каталог товаров проекта. */
  catalogue: ProductSummary[]
  /** Организации проекта: поиск и создание из окна «Нова угода». */
  organizations: OrganizationOption[]
  /** Курсы НБУ для итогов колонок (тикет crm-rates/02); null — курсов нет. */
  rates: FakeRates | null
}

let counter = 0
export function fakeDealId(): string {
  counter += 1
  return `00000000-0000-4000-9300-${String(counter).padStart(12, '0')}`
}

export function fakeDeal(fields: Partial<BoardDeal> = {}): BoardDeal {
  const id = fields.id ?? fakeDealId()
  return {
    id,
    title: `Угода ${id.slice(-4)}`,
    pipelineId: PIPELINE_ID,
    stageId: STAGE_NEW,
    amount: 100,
    currency: 'EUR',
    ownerId: FAKE_ME.id,
    ownerName: FAKE_ME.name,
    status: 'open',
    primaryContactId: '00000000-0000-4000-9400-000000000001',
    contactName: 'Ірина Вигадана',
    stageChangedAt: '2026-11-20T10:00:00.000000Z',
    organizationId: null,
    organizationName: null,
    createdAt: '2026-11-20T10:00:00.000Z',
    nextTask: { state: 'none' },
    updatedAt: '2026-11-20T10:00:00.000Z',
    rottenSince: null,
    labelIds: [],
    ...fields,
  }
}

const PIPELINES: PipelineSummary[] = [
  {
    id: PIPELINE_ID,
    code: 'alpi',
    name: 'ALPI',
    position: 1,
    isUpsell: false,
    archivedAt: null,
    stages: [
      { id: STAGE_NEW, pipelineId: PIPELINE_ID, name: 'Новий лід', position: 1 },
      { id: STAGE_CONTACT, pipelineId: PIPELINE_ID, name: 'Контакт', position: 2 },
      { id: STAGE_PAYMENT, pipelineId: PIPELINE_ID, name: 'Оплата', position: 3 },
    ],
  },
]

const LOST_REASONS: LostReasonGroupSummary[] = [
  {
    id: '00000000-0000-4000-9200-000000000021',
    name: 'Якість ліда',
    position: 1,
    archivedAt: null,
    reasons: [
      {
        id: REASON_EXPENSIVE,
        groupId: '00000000-0000-4000-9200-000000000021',
        name: 'Дорого',
        position: 1,
        archivedAt: null,
      },
      {
        id: '00000000-0000-4000-9200-000000000032',
        groupId: '00000000-0000-4000-9200-000000000021',
        name: 'Застаріла',
        position: 2,
        archivedAt: '2026-11-01T10:00:00.000Z',
      },
    ],
  },
  {
    id: '00000000-0000-4000-9200-000000000022',
    name: 'Архівна група',
    position: 2,
    archivedAt: '2026-11-01T10:00:00.000Z',
    reasons: [],
  },
]

export function fakeDealsApi(deals: BoardDeal[] = []): FakeDealsApi {
  function failIfAsked() {
    const failure = api.failNext
    if (failure) {
      api.failNext = null
      throw failure
    }
  }

  /** Действие с `Idempotency-Key` формы обязательных полей; без ключа — как есть. */
  const keyed = (key: string | undefined, body: unknown, run: () => void) => {
    const answer = async (): Promise<DealWarnings> => {
      run()
      return {}
    }
    return key === undefined ? answer() : api.idempotency.run(key, body, answer)
  }

  function find(id: string): BoardDeal {
    const deal = api.deals.find((d) => d.id === id)
    if (!deal) throw new DealsApiError(404, 'DEAL_NOT_FOUND')
    return deal
  }

  /** Дерево выбора: условия сохранённого фильтра и `filter` через «І», как у API. */
  function scopeTree({ filterId, filter }: BoardScope): FilterGroup {
    const parts: FilterGroup[] = filter ? [filter] : []
    if (filterId !== undefined) {
      const saved = api.menu.saved.find((f) => f.id === filterId)
      if (!saved) throw new DealsApiError(404, 'FILTER_NOT_FOUND')
      if (saved.type !== 'deals') throw new DealsApiError(422, 'FILTER_TYPE_MISMATCH')
      parts.unshift(saved.conditions)
    }
    return { and: parts }
  }

  function matcher(scope: BoardScope): (deal: BoardDeal) => boolean {
    const tree = scopeTree(scope)
    const anyStatus = scope.closed === true || mentionsField(tree, 'status')
    return (deal) =>
      (anyStatus || deal.status === 'open') &&
      matchesFilter('deals', { archivedAt: null, ...deal }, tree, api.customFields)
  }

  /** Значение сделки для «Сортувати за»; чего подставной клиент не знает — пусто. */
  function sortValue(deal: BoardDeal, column: string): unknown {
    if (column === 'owner') return deal.ownerName
    if (column === 'contact') return deal.contactName
    if (column === 'organization') return deal.organizationName
    if (column === 'nextTask') {
      const next = deal.nextTask as { startDate?: string; startTime?: string | null } | null
      return next?.startDate ? `${next.startDate}T${next.startTime ?? '24:00'}` : null
    }
    return (deal as unknown as Record<string, unknown>)[column]
  }

  function sorted(deals: BoardDeal[], sort: string | undefined): BoardDeal[] {
    if (sort === undefined) return deals
    const [column = '', direction] = sort.split(':')
    const empty = (value: unknown) => value === null || value === undefined || value === ''
    return [...deals].sort((a, b) => {
      const left = sortValue(a, column)
      const right = sortValue(b, column)
      if (empty(left) !== empty(right)) return empty(left) ? 1 : -1
      const order =
        typeof left === 'number' && typeof right === 'number'
          ? left - right
          : String(left ?? '').localeCompare(String(right ?? ''))
      const tie = order || a.id.localeCompare(b.id)
      return direction === 'desc' ? -tie : tie
    })
  }

  /** Как выдача канбана API: в `custom` только поля карточки воронки. */
  function onCard(deal: BoardDeal): BoardDeal {
    const ids = api.cardFieldIds[deal.pipelineId] ?? []
    const codes = new Set(api.customFields.filter((f) => ids.includes(f.id)).map((f) => f.code))
    const custom = Object.fromEntries(
      Object.entries(deal.custom ?? {}).filter(([code]) => codes.has(code)),
    )
    return { ...deal, custom }
  }

  const api: FakeDealsApi = {
    deals,
    menu: fakeFilterMenuApi(),
    settings: null,
    failSettings: null,
    customFields: [],
    contactCustomFields: [],
    me: {
      userId: FAKE_ME.id,
      teamId: null,
      teams: [],
      isAdmin: true,
      permissions: fullPermissions(),
    },
    cardFieldIds: {},
    calls: [],
    failNext: null,
    idempotency: fakeIdempotency(DealsApiError),
    pageSize: 50,
    rates: null,
    contacts: [
      {
        id: '00000000-0000-4000-9400-000000000002',
        firstName: 'Марко',
        lastName: 'Вигаданий',
        phones: ['+380671112233'],
        organizationId: ORGANIZATION_ID,
      },
    ],
    catalogue: [
      {
        id: '00000000-0000-4000-9200-000000000051',
        name: 'Курс',
        prices: { EUR: 100, UAH: 4000, USD: null },
        archivedAt: null,
        createdAt: '2026-11-01T10:00:00.000Z',
      },
    ],
    organizations: [{ id: ORGANIZATION_ID, name: 'ТОВ «Вигадана школа»' }],
    async pipelines() {
      return structuredClone(PIPELINES)
    },
    async lostReasons() {
      return structuredClone(LOST_REASONS)
    },
    reasonRequired: false,
    async lostReasonRequired() {
      return api.reasonRequired
    },
    async owners() {
      return [FAKE_ME, FAKE_COLLEAGUE]
    },
    async fields() {
      return api.customFields.filter((f) => f.archivedAt === null)
    },
    async contactFields() {
      return api.contactCustomFields.filter((f) => f.archivedAt === null)
    },
    async access() {
      return structuredClone(api.me)
    },
    async cardFields(_projectId, pipelineId) {
      return { fieldIds: api.cardFieldIds[pipelineId] ?? [] }
    },
    async stagePage(_projectId, { pipelineId, stageId, sort, cursor, ...scope }) {
      if (scope.filter) api.calls.push({ action: 'stagePage', value: scope.filter })
      const matches = matcher(scope)
      const column = sorted(
        api.deals.filter((d) => d.pipelineId === pipelineId && d.stageId === stageId && matches(d)),
        sort,
      )
      const start = cursor === undefined ? 0 : Number(cursor)
      const items = column.slice(start, start + api.pageSize)
      const next = start + api.pageSize
      return {
        items: structuredClone(items.map(onCard)),
        nextCursor: next < column.length ? String(next) : null,
      }
    },
    async aggregates(_projectId, pipelineId, scope) {
      const rates = api.rates
      const result: PipelineAggregates = { stages: [], rateDate: rates?.date ?? null }
      const matches = matcher(scope)
      for (const deal of api.deals) {
        if (deal.pipelineId !== pipelineId || !matches(deal)) continue
        let stage = result.stages.find((s) => s.stageId === deal.stageId)
        if (!stage) {
          stage = { stageId: deal.stageId, count: 0, sums: {} }
          result.stages.push(stage)
        }
        stage.count += 1
        const currency: DealCurrency = deal.currency
        stage.sums[currency] = (stage.sums[currency] ?? 0) + deal.amount
      }
      if (rates) {
        for (const stage of result.stages) stage.totalUah = fakeUahTotal(stage.sums, rates)
      }
      return result
    },
    async viewSettings() {
      return structuredClone(api.settings ?? { dealKanbanSort: DEFAULT_KANBAN_SORT })
    },
    async saveViewSettings(_projectId, settings) {
      const failure = api.failSettings
      if (failure) {
        api.failSettings = null
        throw failure
      }
      api.settings = structuredClone(settings)
      return structuredClone(settings)
    },
    changeStage: (_projectId, dealId, stageId, custom, fill, key) =>
      keyed(key, { stageId, custom, fill }, () => {
        api.calls.push({
          action: 'changeStage',
          dealId,
          value: stageId,
          ...(custom ? { custom } : {}),
          ...(fill ? { fill } : {}),
        })
        failIfAsked()
        const deal = find(dealId)
        deal.stageId = stageId
        // Пришедшая на этап — сверху колонки, как у API.
        api.deals = [deal, ...api.deals.filter((d) => d !== deal)]
      }),
    win: (_projectId, dealId, custom, fill, key) =>
      keyed(key, { custom, fill }, () => {
        api.calls.push({
          action: 'win',
          dealId,
          ...(custom ? { custom } : {}),
          ...(fill ? { fill } : {}),
        })
        failIfAsked()
        find(dealId).status = 'won'
      }),
    async lose(_projectId, dealId, input) {
      api.calls.push({ action: 'lose', dealId, value: input })
      failIfAsked()
      find(dealId).status = 'lost'
    },
    async take(_projectId, dealId) {
      api.calls.push({ action: 'take', dealId })
      failIfAsked()
      const deal = find(dealId)
      deal.ownerId = FAKE_ME.id
      deal.ownerName = FAKE_ME.name
    },
    create: (_projectId, input: NewDealInput, key) =>
      api.idempotency.run(key, input, async () => {
        api.calls.push({ action: 'create', value: input })
        failIfAsked()
        const contact = input.contact
        const deal = fakeDeal({
          title: input.title,
          pipelineId: input.pipelineId,
          stageId: input.stageId,
          amount: input.amount ?? 0,
          currency: input.currency,
          ownerId: input.ownerId,
          ownerName: input.ownerId === FAKE_ME.id ? FAKE_ME.name : FAKE_COLLEAGUE.name,
          // Ни выбранного, ни нового контакта — сделка без него.
          ...(contact ? {} : { primaryContactId: input.contactId ?? null }),
          contactName: contact ? `${contact.firstName} ${contact.lastName ?? ''}`.trim() : null,
          organizationName:
            api.organizations.find((org) => org.id === input.organizationId)?.name ?? null,
          labelIds: input.labelIds ?? [],
        })
        api.deals = [deal, ...api.deals]
        return { id: deal.id }
      }),
    async products() {
      return structuredClone(api.catalogue)
    },
    async searchContacts(_projectId, text) {
      return api.contacts.filter((c) => findsContact(c, text))
    },
    async openDeals(_projectId, contactId, pipelineId) {
      const items = api.deals.filter(
        (deal) =>
          deal.primaryContactId === contactId &&
          deal.pipelineId === pipelineId &&
          deal.status === 'open',
      )
      return { items: items.slice(0, 5), nextCursor: items.length > 5 ? 'more' : null }
    },
    async organization(_projectId, organizationId) {
      const found = api.organizations.find((org) => org.id === organizationId)
      if (!found) throw new DealsApiError(404, 'ORGANIZATION_NOT_FOUND')
      return structuredClone(found)
    },
    async searchOrganizations(_projectId, text) {
      const needle = text.trim().toLocaleLowerCase()
      return structuredClone(
        api.organizations.filter((org) => org.name.toLocaleLowerCase().includes(needle)),
      )
    },
    async createOrganization(_projectId, name) {
      api.calls.push({ action: 'createOrganization', value: name })
      failIfAsked()
      const created = { id: fakeDealId().replace('-9300-', '-9600-'), name: name.trim() }
      api.organizations.push(created)
      return structuredClone(created)
    },
  }
  return api
}
