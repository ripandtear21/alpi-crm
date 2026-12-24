import {
  type DealCopyPart,
  type DiscountType,
  IDEMPOTENCY_KEY_HEADER,
  IDEMPOTENT_REPLAYED_HEADER,
  type LostReasonGroupSummary,
  type Page,
  type PipelineSummary,
  type ProductSummary,
  type ProjectAccess,
  type ProjectSettings,
  readPage,
  type TaxMethod,
} from '@alpi/shared'
import type { PhoneDetails } from '../../../components/contact-form/contacts-api.ts'
import type {
  MembersSource,
  ProjectOwner,
} from '../../../components/custom-fields/project-members.ts'
import type { DealFill } from '../../../components/custom-fields/system-fields-form.tsx'
import type { LineValues } from '../../../components/deal-products/deal-products.tsx'
import { projectHeaders } from '../../../components/project-switcher/projects-api.ts'
import type { LoseInput } from '../deals-api.ts'
import { type OpenDeals, openDealsPath } from '../open-deals-hint.tsx'
import type { DealWarnings } from '../owner-warning.ts'

// Запросы карточки сделки к API (тикет crm-deals/13): сделка и её действия
// (apps/api/src/deals/deals.ts), воронки и причины проигрыша, контакты и организация сделки,
// каталог товаров, участники проекта и права пользователя в проекте (`GET /project/access`).
// Всё — в контексте текущего проекта. Отказ — DealCardApiError с кодом и подробностями ответа.

export type DealStatus = 'open' | 'won' | 'lost'
export type DealCurrency = 'EUR' | 'UAH' | 'USD'
export const DEAL_CURRENCIES: readonly DealCurrency[] = ['EUR', 'UAH', 'USD']

export interface DealParticipant {
  contactId: string
  role: string | null
}

/** Строка товара; цены — в валюте сделки. */
export interface DealProductLine {
  id: string
  productId: string
  name: string
  quantity: number
  unitPrice: number
  /** Процент или сумма в валюте сделки — по `discountType`; 0 — нет. */
  discount: number
  discountType: DiscountType
  /** Ставка в процентах; как действует — `taxMethod`. */
  tax: number
  taxMethod: TaxMethod
  comment: string | null
  /** Сумма строки со скидкой и налогом «сверху». */
  total: number
}

/** Правка строки: что не передано, остаётся. */
export type LineChange = Partial<LineValues>

/** Сделка, как её отдаёт API (DealView в apps/api/src/deals/store.ts). */
export interface DealCard {
  id: string
  title: string
  pipelineId: string
  stageId: string
  status: DealStatus
  lostReasonId: string | null
  /** Причина свободным вводом (тикет crm-pipedrive-look/23); у проигранной — она, lostReasonId или никакой. */
  lostReasonText: string | null
  /** Комментарий к проигрышу; у открытой и выигранной — null. */
  lostComment: string | null
  amount: number
  currency: DealCurrency
  ownerId: string | null
  /** null — сделка без контакта (тикет crm-deals/20). */
  primaryContactId: string | null
  organizationId: string | null
  wonAt: string | null
  lostAt: string | null
  stageChangedAt: string
  expectedCloseDate: string | null
  archivedAt: string | null
  deletedAt: string | null
  createdBy: string | null
  createdAt: string
  updatedAt: string
  participants: DealParticipant[]
  products: DealProductLine[]
  productsTotal: number
  /** Значения пользовательских полей по коду (тикет crm-fields/02), без скрытых от роли групп. */
  custom: Record<string, unknown>
  /**
   * id меток сделки в порядке справочника (тикет crm-pipedrive-look/42). Меняются по одной через
   * клиент меток (components/deal-labels/deal-labels-api.tsx) — «Підсумок», тикет 26.
   */
  labelIds: string[]
  /** id сделки в Pipedrive (тикет crm-pipedrive-sync/03); null — сделки нет в Pipedrive. */
  pipedriveId: number | null
}

/** Контакт (ContactView в apps/api/src/contacts/contacts.ts). */
export interface ContactCard {
  id: string
  firstName: string
  lastName: string | null
  organizationId: string | null
  possibleDuplicate: boolean
  /** Как введены, основной — первым. */
  phones: string[]
  /** Подписи и «есть у другого клиента»: их показывает блок «Контакт» (record-fields.tsx). */
  phoneDetails?: PhoneDetails[]
  emails: string[]
  /**
   * Значения пользовательских полей по коду, без скрытых от роли групп: по ним «Заповніть»
   * находит пустые важные поля контакта (тикет crm-pipedrive-look/29).
   */
  custom: Record<string, unknown>
}

/** Организация (OrganizationView в apps/api/src/organizations/organizations.ts). */
export interface OrganizationCard {
  id: string
  name: string
  address: string | null
  website: string | null
  /** Значения пользовательских полей по коду, без скрытых от роли групп (как у контакта). */
  custom: Record<string, unknown>
}

/**
 * Дни сделки на этапе текущей воронки (StageDays в apps/api/src/deals/stage-entries.ts): только
 * этапы с историей входов, в порядке этапов воронки (тикет crm-pipedrive-look/34).
 */
export interface StageDays {
  stageId: string
  days: number
}

/** Изменение полей сделки: только названные поля. */
export interface DealChange {
  title?: string
  /** null — сумма не указана (0 — указанный ноль, тикет crm-fields/11). */
  amount?: number | null
  currency?: DealCurrency
  expectedCloseDate?: string | null
  /** Даты сделки, моменты ISO (тикет crm-deals/28): выигрыша — у выигранной, проигрыша — у проигранной. */
  createdAt?: string
  wonAt?: string
  lostAt?: string
  /** null — в общую очередь. */
  ownerId?: string | null
  /** null — убрать контакт: сделка остаётся без него (тикет crm-deals/21). */
  primaryContactId?: string | null
  /** null — снять организацию; организация контакта не меняется (тикет crm-pipedrive-look/71). */
  organizationId?: string | null
}

export interface NewContactInput {
  firstName: string
  lastName?: string
  phones?: string[]
  emails?: string[]
}

export interface NewLineInput {
  productId: string
  quantity: number
  /** Не задано — цена товара в валюте сделки. */
  unitPrice?: number
}

/** Отказ API: код ответа, код ошибки и `details` тела, если есть. */
export class DealCardApiError extends Error {
  readonly status: number
  readonly code: string
  readonly details: Record<string, unknown> | null
  /** Сохранённый отказ прошлого запроса с тем же `Idempotency-Key` (../create-attempt.tsx). */
  readonly replayed: boolean

  constructor(
    status: number,
    code: string,
    details: Record<string, unknown> | null = null,
    replayed = false,
  ) {
    super(`API ответил ${status} ${code}`)
    this.status = status
    this.code = code
    this.details = details
    this.replayed = replayed
  }
}

/** Допродажа; `custom` — обязательные поля первого этапа воронки (тикет crm-fields/04). */
export interface UpsellInput {
  pipelineId: string
  title: string
  custom?: Record<string, unknown>
  /** Обязательные системные поля новой сделки (тикет crm-fields/11). */
  fill?: DealFill
  /** Перенести строки товаров; валюта новой сделки тогда — как у исходной (тикет crm-deals/32). */
  withProducts?: true
}

/** Новая сделка из этой — копия или допродажа; `notCopied` — чего в неё не попало, видом данных. */
export type CopiedDeal = DealCard & DealWarnings & { notCopied: DealCopyPart[] }

export interface DealCardApi extends MembersSource {
  /**
   * Кому ответственный может передать свою сделку: все действующие участники
   * (`GET /v1/deals/owners?for=write`, тикет crm-pipedrive-look/78).
   */
  transferOwners(projectId: string): Promise<ProjectOwner[]>
  /** Права пользователя в текущем проекте. */
  access(projectId: string): Promise<ProjectAccess>
  deal(projectId: string, dealId: string): Promise<DealCard>
  /** Дни на этапах текущей воронки; этапа без истории в ответе нет. */
  stageDays(projectId: string, dealId: string): Promise<StageDays[]>
  update(projectId: string, dealId: string, change: DealChange): Promise<DealCard & DealWarnings>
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
  ): Promise<DealCard & DealWarnings>
  /** Другая воронка; этап не задан — первый этап воронки. */
  move(
    projectId: string,
    dealId: string,
    pipelineId: string,
    stageId?: string,
    custom?: Record<string, unknown>,
    fill?: DealFill,
    idempotencyKey?: string,
  ): Promise<DealCard & DealWarnings>
  /** `wonAt` — дата выигрыша, момент ISO; нет — сейчас. */
  win(
    projectId: string,
    dealId: string,
    custom?: Record<string, unknown>,
    wonAt?: string,
    fill?: DealFill,
    idempotencyKey?: string,
  ): Promise<DealCard & DealWarnings>
  lose(projectId: string, dealId: string, input: LoseInput): Promise<DealCard>
  reopen(projectId: string, dealId: string): Promise<DealCard>
  archive(projectId: string, dealId: string): Promise<DealCard>
  unarchive(projectId: string, dealId: string): Promise<DealCard>
  take(projectId: string, dealId: string): Promise<DealCard>
  remove(projectId: string, dealId: string): Promise<void>
  upsell(
    projectId: string,
    dealId: string,
    input: UpsellInput,
    /** Один на попытку: повтор с ним второй сделки не создаёт (../create-attempt.tsx). */
    idempotencyKey: string,
  ): Promise<CopiedDeal>
  /** «Дублювати» (тикет crm-deals/32); ключ — как у допродажи. */
  duplicate(projectId: string, dealId: string, idempotencyKey: string): Promise<CopiedDeal>
  /** Открытые сделки контакта в воронке, видимые пользователю (open-deals-hint.tsx). */
  openDeals(projectId: string, contactId: string, pipelineId: string): Promise<OpenDeals>
  addParticipant(
    projectId: string,
    dealId: string,
    contactId: string,
    role: string | null,
  ): Promise<DealCard>
  updateParticipant(
    projectId: string,
    dealId: string,
    contactId: string,
    role: string | null,
  ): Promise<DealCard>
  removeParticipant(projectId: string, dealId: string, contactId: string): Promise<void>
  addLine(projectId: string, dealId: string, input: NewLineInput): Promise<DealCard>
  updateLine(
    projectId: string,
    dealId: string,
    lineId: string,
    change: LineChange,
  ): Promise<DealCard>
  removeLine(projectId: string, dealId: string, lineId: string): Promise<void>
  /** «Підставити»: сумма сделки := сумма строк товаров. */
  applyProductsTotal(projectId: string, dealId: string): Promise<DealCard>
  pipelines(projectId: string): Promise<PipelineSummary[]>
  lostReasons(projectId: string): Promise<LostReasonGroupSummary[]>
  /** Настройка проекта «Вимагати причину програшу» (`GET /project`). */
  lostReasonRequired(projectId: string): Promise<boolean>
  contact(projectId: string, contactId: string): Promise<ContactCard>
  searchContacts(projectId: string, query: string): Promise<ContactCard[]>
  /** `idempotencyKey` — один на попытку: повтор с ним второго контакта не создаёт. */
  createContact(
    projectId: string,
    input: NewContactInput,
    idempotencyKey: string,
  ): Promise<ContactCard>
  organization(projectId: string, organizationId: string): Promise<OrganizationCard>
  products(projectId: string): Promise<ProductSummary[]>
  /**
   * Имя ответственного из списка сделок: строка сделки, где он ответственный, в охвате
   * пользователя (любой статус, и в архиве). Такой сделки нет — null.
   */
  ownerName(projectId: string, ownerId: string): Promise<string | null>
}

export function createDealCardApi(
  fetchImpl: typeof fetch = (...args) => fetch(...args),
): DealCardApi {
  async function send<T>(
    projectId: string,
    method: string,
    path: string,
    body?: unknown,
    idempotencyKey?: string,
  ): Promise<T> {
    const headers = projectHeaders(projectId)
    if (idempotencyKey !== undefined) headers.set(IDEMPOTENCY_KEY_HEADER, idempotencyKey)
    if (body !== undefined) headers.set('content-type', 'application/json')
    const res = await fetchImpl(`/api${path}`, {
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
      const details =
        typeof payload?.details === 'object' && payload.details !== null
          ? (payload.details as Record<string, unknown>)
          : null
      throw new DealCardApiError(
        res.status,
        typeof payload?.code === 'string' ? payload.code : '',
        details,
        res.headers.get(IDEMPOTENT_REPLAYED_HEADER) === 'true',
      )
    }
    return (res.status === 204 ? undefined : await res.json()) as T
  }

  const deal = (id: string) => `/v1/deals/${encodeURIComponent(id)}`
  const action = (projectId: string, id: string, name: string, body: unknown = {}, key?: string) =>
    send<DealCard>(projectId, 'POST', `${deal(id)}/${name}`, body, key)

  return {
    access: (projectId) => send(projectId, 'GET', '/project/access'),
    deal: (projectId, id) => send(projectId, 'GET', deal(id)),
    stageDays: (projectId, id) => send(projectId, 'GET', `${deal(id)}/stage-entries`),
    update: (projectId, id, change) => send(projectId, 'PUT', deal(id), change),
    changeStage: (projectId, id, stageId, custom, fill, idempotencyKey) =>
      action(
        projectId,
        id,
        'stage',
        { stageId, ...(custom ? { custom } : {}), ...(fill ? { fill } : {}) },
        idempotencyKey,
      ),
    move: (projectId, id, pipelineId, stageId, custom, fill, idempotencyKey) =>
      action(
        projectId,
        id,
        'move',
        {
          pipelineId,
          ...(stageId === undefined ? {} : { stageId }),
          ...(custom ? { custom } : {}),
          ...(fill ? { fill } : {}),
        },
        idempotencyKey,
      ),
    win: (projectId, id, custom, wonAt, fill, idempotencyKey) =>
      action(
        projectId,
        id,
        'win',
        {
          ...(custom ? { custom } : {}),
          ...(fill ? { fill } : {}),
          ...(wonAt ? { wonAt } : {}),
        },
        idempotencyKey,
      ),
    lose: (projectId, id, input) => action(projectId, id, 'lose', input),
    reopen: (projectId, id) => action(projectId, id, 'reopen'),
    archive: (projectId, id) => action(projectId, id, 'archive'),
    unarchive: (projectId, id) => action(projectId, id, 'unarchive'),
    take: (projectId, id) => action(projectId, id, 'take'),
    remove: (projectId, id) => send(projectId, 'DELETE', deal(id)),
    upsell: (projectId, id, input, idempotencyKey) =>
      send(projectId, 'POST', `${deal(id)}/upsell`, input, idempotencyKey),
    duplicate: (projectId, id, idempotencyKey) =>
      send(projectId, 'POST', `${deal(id)}/duplicate`, {}, idempotencyKey),
    openDeals: async (projectId, contactId, pipelineId) =>
      readPage(
        await send<Page<{ id: string; title: string }>>(
          projectId,
          'GET',
          `/v1${openDealsPath(contactId, pipelineId)}`,
        ),
      ),
    addParticipant: (projectId, id, contactId, role) =>
      send(projectId, 'POST', `${deal(id)}/participants`, { contactId, role }),
    updateParticipant: (projectId, id, contactId, role) =>
      send(projectId, 'PUT', `${deal(id)}/participants/${contactId}`, { role }),
    removeParticipant: (projectId, id, contactId) =>
      send(projectId, 'DELETE', `${deal(id)}/participants/${contactId}`),
    addLine: (projectId, id, input) => send(projectId, 'POST', `${deal(id)}/products`, input),
    updateLine: (projectId, id, lineId, change) =>
      send(projectId, 'PUT', `${deal(id)}/products/${lineId}`, change),
    removeLine: (projectId, id, lineId) =>
      send(projectId, 'DELETE', `${deal(id)}/products/${lineId}`),
    applyProductsTotal: (projectId, id) => action(projectId, id, 'apply-products-total'),
    pipelines: (projectId) => send(projectId, 'GET', '/v1/pipelines'),
    lostReasons: (projectId) => send(projectId, 'GET', '/v1/lost-reasons'),
    lostReasonRequired: async (projectId) =>
      (await send<ProjectSettings>(projectId, 'GET', '/project')).lostReasonRequired,
    contact: (projectId, contactId) =>
      send(projectId, 'GET', `/v1/contacts/${encodeURIComponent(contactId)}`),
    searchContacts: (projectId, query) =>
      send(projectId, 'GET', `/v1/contacts?${new URLSearchParams({ q: query, limit: '10' })}`),
    createContact: (projectId, input, idempotencyKey) =>
      send(projectId, 'POST', '/v1/contacts', input, idempotencyKey),
    organization: (projectId, organizationId) =>
      send(projectId, 'GET', `/v1/organizations/${encodeURIComponent(organizationId)}`),
    products: (projectId) => send(projectId, 'GET', '/v1/products?includeArchived=true'),
    members: (projectId) => send(projectId, 'GET', '/members'),
    owners: (projectId) => send(projectId, 'GET', '/v1/deals/owners'),
    transferOwners: (projectId) => send(projectId, 'GET', '/v1/deals/owners?for=write'),
    ownerName: async (projectId, ownerId) => {
      const query = new URLSearchParams({
        owner: ownerId,
        status: 'any',
        archived: 'any',
        limit: '1',
      })
      const page = await send<Page<{ ownerName: string | null }>>(
        projectId,
        'GET',
        `/v1/deals?${query}`,
      )
      return page.data[0]?.ownerName ?? null
    },
  }
}
