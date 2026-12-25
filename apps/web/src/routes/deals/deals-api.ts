import type {
  CurrencyCode,
  FieldDefinitionSummary,
  FilterGroup,
  KanbanCardFields,
  KanbanSort,
  LostReasonGroupSummary,
  Page,
  PipelineSummary,
  ProductSummary,
  ProjectAccess,
  ProjectSettings,
} from '@alpi/shared'
import { IDEMPOTENCY_KEY_HEADER, IDEMPOTENT_REPLAYED_HEADER, readPage } from '@alpi/shared'
import type { DealFill } from '../../components/custom-fields/system-fields-form.tsx'
import type { NewLineInput } from '../../components/deal-products/new-deal-products.tsx'
import {
  createFilterMenuApi,
  type FilterMenuApi,
} from '../../components/filter-menu/filter-menu-api.ts'
import type { NextTaskLabel } from '../../components/next-task/next-task-badge.tsx'
import { projectHeaders } from '../../components/project-switcher/projects-api.ts'
import { type OpenDeals, openDealsPath } from './open-deals-hint.tsx'
import type { DealWarnings } from './owner-warning.ts'

// Запросы канбана к API (apps/api/src/deals): `/api/v1/...` в контексте проекта. Отказ —
// DealsApiError с кодом и подробностями ответа (список полей этапа, «клиент уже в работе у …»).
// Меню «Фільтр» канбана (тикет crm-filters/19) — `/v1/filters` через клиент меню (`menu`),
// «Сортувати за» — настройка вида пользователя `/v1/view-settings` (тикет crm-filters/24).
// Окно «Нова угода» (тикет crm-pipedrive-look/22): поиск и создание организации —
// `/v1/organizations`, как форма контакта (components/contact-form/contacts-api.ts).

/** Сумма, как её вводят и принимает API: до 12 цифр и две после запятой. */
export const DEAL_AMOUNT_INPUT = /^\d{1,12}([.,]\d{1,2})?$/
export type DealStatus = 'open' | 'won' | 'lost'

/**
 * Тело проигрыша (тикет crm-pipedrive-look/23): причина — из справочника (`lostReasonId`),
 * свободным вводом (`lostReasonText`) или никакой, если проект её не требует (тикет
 * crm-deals/25); комментарий необязателен.
 */
export type LoseInput = (
  | { lostReasonId: string }
  | { lostReasonText: string }
  | { lostReasonId?: never; lostReasonText?: never }
) & {
  lostComment?: string
  /** Дата проигрыша, момент ISO (тикет crm-deals/28); нет поля — сейчас. */
  lostAt?: string
}

/** Карточка сделки на канбане (apps/api/src/deals/board.ts, BoardDeal). */
export interface BoardDeal {
  id: string
  title: string
  pipelineId: string
  stageId: string
  amount: number
  currency: CurrencyCode
  /** null — общая очередь. */
  ownerId: string | null
  ownerName: string | null
  /** Выигранные и проигранные — на канбане только с «Показати закриті угоди» или условием. */
  status: DealStatus
  /** null — сделка без контакта (тикет crm-deals/20). */
  primaryContactId: string | null
  /** null — контакта нет или он вне охвата контактов пользователя. */
  contactName: string | null
  stageChangedAt: string
  organizationId: string | null
  /** Организация сделки; null — организации нет или она вне охвата пользователя. */
  organizationName: string | null
  createdAt: string
  /**
   * Значения полей карточки канбана воронки (до 3, тикет crm-fields/07): выдача канбана
   * отдаёт только их и только видимые пользователю; пустое поле не приходит.
   */
  custom?: Readonly<Record<string, unknown>>
  /** Метка следующей задачи (тикет crm-tasks/07); на канбане сделки открытые — не null. */
  nextTask: NextTaskLabel | null
  /** «Час оновлення» — последняя активность по сделке (тикет crm-filters/21). */
  updatedAt: string
  /**
   * С какого момента сделка застоялась (тикет crm-filters/14): канбан ставит красную отметку;
   * null — у этапа нет срока неактивности или сделка ещё не застоялась.
   */
  rottenSince: string | null
  /**
   * Метки сделки (тикет crm-pipedrive-look/42): id в порядке справочника; полоску на карточке
   * рисует components/deal-labels/label-stripe.tsx по справочнику проекта.
   */
  labelIds: string[]
}

export interface DealsPage {
  items: BoardDeal[]
  /** Курсор следующей страницы; null — страниц больше нет. */
  nextCursor: string | null
}

export interface StageAggregate {
  stageId: string
  count: number
  sums: Partial<Record<CurrencyCode, number>>
  /**
   * Итог в гривнах по курсу НБУ на `rateDate` (тикет crm-rates/02); нет — курсов нет или вся сумма —
   * в `unrated`.
   */
  totalUah?: number
  /** Суммы в валютах без курса: в `totalUah` не входят (тикет crm-build/40). */
  unrated?: Partial<Record<CurrencyCode, number>>
}

export interface PipelineAggregates {
  stages: StageAggregate[]
  /** Дата курса НБУ (ГГГГ-ММ-ДД), по которому посчитан `totalUah`; null — курсов нет. */
  rateDate: string | null
}

export interface DealOwner {
  id: string
  name: string
}

/**
 * Выбор канбана для выдачи колонок и агрегатов (тикет crm-filters/19): сохранённый фильтр
 * `filter_id`, дерево `filter=` (владелец или команда меню, быстрые условия, незбережений
 * фильтр — формат списка сделок) и «Показати закриті угоди» (`status=any`).
 */
export interface BoardScope {
  filterId?: string
  filter?: FilterGroup
  /** «Показати закриті угоди»: и открытые, и выигранные, и проигранные. */
  closed?: boolean
}

export interface StagePageQuery extends BoardScope {
  pipelineId: string
  stageId: string
  /** `<поле>:<asc|desc>` — «Сортувати за» (KANBAN_SORT_COLUMNS). */
  sort?: string
  cursor?: string
}

/** Настройки вида пользователя в проекте (`/v1/view-settings`, тикет crm-filters/24). */
export interface ViewSettings {
  dealKanbanSort: KanbanSort
}

/** Контакт в подсказках формы создания сделки. */
export interface ContactOption {
  id: string
  firstName: string
  lastName: string | null
  phones: string[]
  emails?: string[]
  /**
   * Организация контакта (ContactView API): окно «Нова угода» подставляет её в сделку. Нет
   * поля — организация неизвестна (контакт передан без неё), как null.
   */
  organizationId?: string | null
}

/** Организация в поиске окна «Нова угода» (OrganizationView API, без адреса и сайта). */
export interface OrganizationOption {
  id: string
  name: string
}

export interface NewContactInput {
  firstName: string
  lastName: string | null
  phones: string[]
  /** Нет поля — без email (тикет crm-deals/31). */
  emails?: string[]
  /** Должность, день рождения ГГГГ-ММ-ДД и код языка (тикет crm-deals/34); нет поля — не указано. */
  jobTitle?: string
  birthday?: string
  language?: string
  /** Значения пользовательских полей нового контакта; его поля «всегда» обязательны (тикет crm-fields/04). */
  custom?: Record<string, unknown>
}

/** Новая сделка: существующий контакт (`contactId`) или новый (`contact`). */
export interface NewDealInput {
  title: string
  pipelineId: string
  stageId: string
  /** Нет поля — сумму не указали; 0 — указали ноль (тикет crm-fields/11). */
  amount?: number
  /** Нет поля — валюта проекта по умолчанию (тикет crm-build/38). */
  currency?: CurrencyCode
  ownerId: string
  contactId?: string
  contact?: NewContactInput
  /** Значения пользовательских полей; обязательные на выбранном этапе — всегда (тикет crm-fields/04). */
  custom?: Record<string, unknown>
  /** Строки товаров по порядку, до MAX_NEW_DEAL_LINES (тикет crm-deals/31); нет поля — без товаров. */
  products?: NewLineInput[]
  /** Участники по порядку, до MAX_NEW_DEAL_PARTICIPANTS (тикет crm-deals/34); нет поля — без них. */
  participants?: { contactId: string; role?: string }[]
  /** Организация сделки (тикет crm-pipedrive-look/22); нет поля — без организации. */
  organizationId?: string | null
  /** Ожидаемая дата закрытия, ГГГГ-ММ-ДД; нет поля — без даты. */
  expectedCloseDate?: string | null
  /** Метки сделки — id справочника `/v1/deal-labels`, до 100; нет поля — без меток. */
  labelIds?: string[]
  /** Дата создания, момент ISO (тикет crm-deals/28); нет поля — сейчас. */
  createdAt?: string
  /** Сделка создаётся сразу закрытой; нет поля — открытая. */
  status?: 'won' | 'lost'
  /** Дата выигрыша, момент ISO; нет поля — сейчас. */
  wonAt?: string
  /** Проигрыш — как у LoseInput. */
  lostAt?: string
  lostReasonId?: string
  lostReasonText?: string
  lostComment?: string
}

export class DealsApiError extends Error {
  readonly status: number
  readonly code: string
  /** Подробности отказа: `fields`, `dealId`, `managerName`, `path`… */
  readonly details: Record<string, unknown>
  /** Сохранённый отказ прошлого запроса с тем же `Idempotency-Key` (create-attempt.tsx). */
  readonly replayed: boolean

  constructor(
    status: number,
    code: string,
    details: Record<string, unknown> = {},
    replayed = false,
  ) {
    super(`API ответил ${status} ${code}`)
    this.name = 'DealsApiError'
    this.status = status
    this.code = code
    this.details = details
    this.replayed = replayed
  }
}

export interface DealsApi {
  pipelines(projectId: string): Promise<PipelineSummary[]>
  lostReasons(projectId: string): Promise<LostReasonGroupSummary[]>
  /** Настройка проекта «Вимагати причину програшу» (`GET /project`). */
  lostReasonRequired(projectId: string): Promise<boolean>
  owners(projectId: string): Promise<DealOwner[]>
  /** Пользовательские поля сделки, видимые пользователю, без архивных. */
  fields(projectId: string): Promise<FieldDefinitionSummary[]>
  /** Пользовательские поля контакта, видимые пользователю, без архивных: новый контакт «+ Угоди». */
  contactFields(projectId: string): Promise<FieldDefinitionSummary[]>
  /** Права пользователя в проекте (`GET /api/project/access`): доступ к группам полей. */
  access(projectId: string): Promise<ProjectAccess>
  /** Поля карточки канбана воронки, видимые пользователю, по порядку. */
  cardFields(projectId: string, pipelineId: string): Promise<KanbanCardFields>
  stagePage(projectId: string, query: StagePageQuery): Promise<DealsPage>
  aggregates(projectId: string, pipelineId: string, scope: BoardScope): Promise<PipelineAggregates>
  /** Свои настройки вида; строки нет — сортировка канбана «Створено», новые сверху. */
  viewSettings(projectId: string): Promise<ViewSettings>
  saveViewSettings(projectId: string, settings: ViewSettings): Promise<ViewSettings>
  /** Меню «Фільтр», закреплённые и «Додати умову» канбана: `/v1/filters`. */
  menu: FilterMenuApi
  /**
   * Смена этапа; `custom` и `fill` — значения обязательных полей из формы заполнения (тикеты
   * crm-fields/04 и 11), уходят тем же запросом.
   */
  changeStage(
    projectId: string,
    dealId: string,
    stageId: string,
    custom?: Record<string, unknown>,
    fill?: DealFill,
    /** Один на открытую форму обязательных полей (components/custom-fields/fill-attempt.ts). */
    idempotencyKey?: string,
  ): Promise<DealWarnings>
  win(
    projectId: string,
    dealId: string,
    custom?: Record<string, unknown>,
    fill?: DealFill,
    idempotencyKey?: string,
  ): Promise<DealWarnings>
  lose(projectId: string, dealId: string, input: LoseInput): Promise<void>
  take(projectId: string, dealId: string): Promise<void>
  /** `idempotencyKey` — один на попытку: повтор с ним второй сделки не создаёт (create-attempt.tsx). */
  create(
    projectId: string,
    input: NewDealInput,
    idempotencyKey: string,
  ): Promise<{ id: string } & DealWarnings>
  /** Каталог товаров вместе с архивными, как у карточки сделки: выбор в окне «Нова угода». */
  products(projectId: string): Promise<ProductSummary[]>
  searchContacts(projectId: string, text: string): Promise<ContactOption[]>
  /** Открытые сделки контакта в воронке, видимые пользователю (open-deals-hint.tsx). */
  openDeals(projectId: string, contactId: string, pipelineId: string): Promise<OpenDeals>
  /** Организация по id: название организации выбранного контакта. */
  organization(projectId: string, organizationId: string): Promise<OrganizationOption>
  searchOrganizations(projectId: string, text: string): Promise<OrganizationOption[]>
  /** Новая организация из поиска «Нова угода»: только название. */
  createOrganization(projectId: string, name: string): Promise<OrganizationOption>
}

export function createDealsApi(fetchImpl: typeof fetch = (...args) => fetch(...args)): DealsApi {
  async function send<T>(
    projectId: string,
    method: string,
    path: string,
    body?: unknown,
    base = '/api/v1',
    idempotencyKey?: string,
  ): Promise<T> {
    const headers = projectHeaders(projectId)
    if (idempotencyKey !== undefined) headers.set(IDEMPOTENCY_KEY_HEADER, idempotencyKey)
    if (body !== undefined) headers.set('content-type', 'application/json')
    const res = await fetchImpl(`${base}${path}`, {
      method,
      headers,
      credentials: 'same-origin',
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    if (!res.ok) {
      const payload = (await res.json().catch(() => null)) as {
        code?: unknown
        details?: unknown
      } | null
      throw new DealsApiError(
        res.status,
        typeof payload?.code === 'string' ? payload.code : '',
        typeof payload?.details === 'object' && payload.details !== null
          ? (payload.details as Record<string, unknown>)
          : {},
        res.headers.get(IDEMPOTENT_REPLAYED_HEADER) === 'true',
      )
    }
    return (await res.json()) as T
  }

  const query = (params: Record<string, string | undefined>) => {
    const search = new URLSearchParams()
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined) search.set(key, value)
    }
    return search.toString()
  }
  /** Пустой фильтр не отправляется: адрес запроса канбана без фильтра остаётся прежним. */
  const filterParam = (filter: FilterGroup | undefined) =>
    filter && ('and' in filter ? filter.and : filter.or).length > 0
      ? JSON.stringify(filter)
      : undefined
  /** Параметры выбора канбана; без «закрытых» `status` не шлётся — умолчание решает API. */
  const scopeParams = ({ filterId, filter, closed }: BoardScope) => ({
    filter_id: filterId,
    filter: filterParam(filter),
    status: closed ? 'any' : undefined,
  })
  const action = (
    projectId: string,
    dealId: string,
    name: string,
    body: unknown = {},
    idempotencyKey?: string,
  ) =>
    send<DealWarnings>(
      projectId,
      'POST',
      `/deals/${dealId}/${name}`,
      body,
      undefined,
      idempotencyKey,
    )

  return {
    pipelines: (projectId) => send(projectId, 'GET', '/pipelines'),
    lostReasons: (projectId) => send(projectId, 'GET', '/lost-reasons'),
    lostReasonRequired: async (projectId) =>
      (await send<ProjectSettings>(projectId, 'GET', '/project', undefined, '/api'))
        .lostReasonRequired,
    owners: (projectId) => send(projectId, 'GET', '/deals/owners'),
    fields: (projectId) => send(projectId, 'GET', '/fields?entity=deal'),
    contactFields: (projectId) => send(projectId, 'GET', '/fields?entity=contact'),
    access: (projectId) => send(projectId, 'GET', '/project/access', undefined, '/api'),
    cardFields: (projectId, pipelineId) =>
      send(projectId, 'GET', `/pipelines/${pipelineId}/card-fields`),
    // Страница `/api/v1` — `{ data, next_cursor }` (тикет crm-api/02).
    stagePage: async (projectId, { pipelineId, stageId, sort, cursor, ...scope }) =>
      readPage(
        await send<Page<BoardDeal>>(
          projectId,
          'GET',
          `/deals?${query({ view: 'kanban', pipeline: pipelineId, stage: stageId, ...scopeParams(scope), sort, cursor })}`,
        ),
      ),
    aggregates: (projectId, pipelineId, scope) =>
      send(projectId, 'GET', `/pipelines/${pipelineId}/aggregates?${query(scopeParams(scope))}`),
    viewSettings: (projectId) => send(projectId, 'GET', '/view-settings'),
    saveViewSettings: (projectId, settings) => send(projectId, 'PUT', '/view-settings', settings),
    menu: createFilterMenuApi(fetchImpl),
    changeStage: (projectId, dealId, stageId, custom, fill, idempotencyKey) =>
      action(
        projectId,
        dealId,
        'stage',
        { stageId, ...(custom ? { custom } : {}), ...(fill ? { fill } : {}) },
        idempotencyKey,
      ),
    win: (projectId, dealId, custom, fill, idempotencyKey) =>
      action(
        projectId,
        dealId,
        'win',
        { ...(custom ? { custom } : {}), ...(fill ? { fill } : {}) },
        idempotencyKey,
      ),
    lose: async (projectId, dealId, input) => {
      await action(projectId, dealId, 'lose', input)
    },
    take: async (projectId, dealId) => {
      await action(projectId, dealId, 'take')
    },
    create: (projectId, input, idempotencyKey) =>
      send(projectId, 'POST', '/deals', input, undefined, idempotencyKey),
    products: (projectId) => send(projectId, 'GET', '/products?includeArchived=true'),
    searchContacts: (projectId, text) =>
      send(projectId, 'GET', `/contacts?${query({ q: text, limit: '10' })}`),
    openDeals: async (projectId, contactId, pipelineId) =>
      readPage(await send<Page<BoardDeal>>(projectId, 'GET', openDealsPath(contactId, pipelineId))),
    organization: (projectId, id) =>
      send(projectId, 'GET', `/organizations/${encodeURIComponent(id)}`),
    searchOrganizations: (projectId, text) =>
      send(projectId, 'GET', `/organizations?${query({ q: text, limit: '10' })}`),
    createOrganization: (projectId, name) => send(projectId, 'POST', '/organizations', { name }),
  }
}
