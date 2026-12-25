import {
  IDEMPOTENCY_KEY_HEADER,
  IDEMPOTENT_REPLAYED_HEADER,
  type Page,
  type PipelineSummary,
  type ProjectAccess,
} from '@alpi/shared'
import { projectHeaders } from '../project-switcher/projects-api.ts'

// Запросы карточек контакта и организации (тикет crm-deals/14) к API: контакты
// (apps/api/src/contacts/contacts.ts), организации (apps/api/src/organizations/organizations.ts),
// сделки контакта и организации (`GET /v1/deals?contact=` и `?organization=`,
// apps/api/src/deals/board.ts), воронки — для названий воронки и этапа — и права пользователя
// в проекте (`GET /project/access`). Всё — в контексте текущего проекта. Отказ —
// ContactsApiError с кодом и подробностями ответа.

/** Номер контакта с подробностями (PhoneDetails в apps/api/src/contacts/phones.ts). */
export interface PhoneDetails {
  /** Как введён; тот же текст, что в `phones`. */
  phone: string
  /** E.164; null — страна не известна, номер неполный или с добавочным. */
  international: string | null
  /** Подпись номера («робочий»); null — нет. */
  label: string | null
  /** Такой же номер есть у другого клиента — в том числе у того, кого роль не видит. */
  shared: boolean
}

/** У кого ещё есть номер (PhoneMatch в apps/api/src/contacts/phones.ts). */
export interface PhoneMatch {
  phone: string
  /** Клиенты, которых роль видит; старые — первыми. */
  contacts: { id: string; firstName: string; lastName: string | null }[]
  /** Видимых клиентов больше, чем в `contacts`. */
  hasMore: boolean
  /** Номер есть и у клиента вне доступа; null — нет. */
  outOfScope: { managerName: string | null } | null
}

/** Контакт (ContactView в apps/api/src/contacts/contacts.ts). */
export interface ContactRecord {
  id: string
  firstName: string
  lastName: string | null
  /** Код из справочника проекта (components/value-lists). */
  language: string | null
  organizationId: string | null
  possibleDuplicate: boolean
  /** Как введены, основной — первым. */
  phones: string[]
  /** Те же номера в том же порядке. API отдаёт всегда; нет поля — записи старых фейков тестов. */
  phoneDetails?: PhoneDetails[]
  /** Только в ответе на создание и правку: номера этого контакта, которые есть у других. */
  phoneMatches?: PhoneMatch[]
  /** Основной — первым. */
  emails: string[]
  /**
   * Владелец контакта (тикет crm-pipedrive-look/46): id участника проекта; null — нет. API
   * отдаёт всегда; нет поля — как null (записи старых фейков тестов).
   */
  ownerId?: string | null
  /** Должность и день рождения ГГГГ-ММ-ДД (тикет crm-deals/23). */
  jobTitle: string | null
  birthday: string | null
  /** Метки и мессенджеры из Pipedrive — только для показа; null — нечего показать. */
  fromPipedrive?: {
    labels: string[]
    messengers: { label: string | null; value: string }[]
  } | null
  /** Есть сделки, задачи или заявки контакта, закрытые от пользователя (тикет crm-deals/30). */
  hasHiddenRecords?: boolean
  /** Значения своих полей; API отдаёт всегда, нет поля — записи старых фейков тестов. */
  custom?: Record<string, unknown>
  createdBy: string | null
  createdAt: string
  updatedAt: string
}

/** Записанный основной номер контакта и у кого он ещё есть; `match` null — ни у кого. */
export interface SavedPhone {
  phone: string
  /** Все номера контакта, основной — первым. */
  phones: string[]
  match: PhoneMatch | null
}

/** Основной номер — по ответу на создание или правку контакта; null — номеров нет. */
export function savedPrimaryPhone({
  phones,
  phoneMatches,
}: Pick<ContactRecord, 'phones' | 'phoneMatches'>): SavedPhone | null {
  const [phone] = phones
  if (phone === undefined) return null
  return { phone, phones, match: phoneMatches?.find((match) => match.phone === phone) ?? null }
}

/** Организация (OrganizationView в apps/api/src/organizations/organizations.ts). */
export interface OrganizationRecord {
  id: string
  name: string
  address: string | null
  website: string | null
  /** Владелец организации (тикет crm-pipedrive-look/46); нет поля — как null. */
  ownerId?: string | null
  /** Значения своих полей; нет поля — записи старых фейков тестов. */
  custom?: Record<string, unknown>
}

/** Создание или изменение контакта: только названные поля. Телефоны — как ввёл пользователь. */
export interface ContactInput {
  firstName?: string
  lastName?: string | null
  language?: string | null
  organizationId?: string | null
  phones?: string[]
  emails?: string[]
  /** Владелец — участник проекта; null — снять (тикет crm-pipedrive-look/46). */
  ownerId?: string | null
  jobTitle?: string | null
  /** ГГГГ-ММ-ДД, без времени и пояса. */
  birthday?: string | null
  /** Значения пользовательских полей: поля «всегда» при создании (тикет crm-fields/04). */
  custom?: Record<string, unknown>
}

export interface OrganizationInput {
  name?: string
  address?: string | null
  website?: string | null
  /** Владелец — участник проекта; null — снять (тикет crm-pipedrive-look/46). */
  ownerId?: string | null
}

export type DealStatus = 'open' | 'won' | 'lost'

/** Сделка в карточке контакта или организации (BoardDeal в apps/api/src/deals/board.ts). */
export interface RecordDeal {
  id: string
  title: string
  pipelineId: string
  stageId: string
  status: DealStatus
  amount: number
  currency: string
  ownerId: string | null
  ownerName: string | null
  /** null — сделка без контакта (тикет crm-deals/20). */
  primaryContactId: string | null
}

export interface RecordDeals {
  items: RecordDeal[]
  /** Есть ещё сделки сверх загруженных. */
  more: boolean
}

/** Сколько сделок и контактов загружает карточка за раз. */
export const RECORD_LIST_LIMIT = 200

/** Сделка, где удаляемый контакт основной. */
export interface DependentDeal {
  id: string
  title: string
}

/** Что станет со сделками удаляемого контакта: останутся без него или уйдут в корзину вместе с ним. */
export type DealsChoice = 'keep' | 'trash'

/** Что спросить до удаления контакта (ContactRemoval в apps/api/src/contacts/contacts.ts). */
export interface ContactRemoval {
  deals: DependentDeal[]
  /** Только то, на что у пользователя есть право. */
  choices: DealsChoice[]
  /** Сколько заявок сотрётся, когда контакт удалят из корзины окончательно, — из видимых роли. */
  registrations: number
  /** Сотрутся и закрытые от пользователя; сколько их, ответ не говорит. */
  registrationsHidden: boolean
}

/** Выбор пользователя; `confirm` — id ровно тех сделок, удаление которых он подтвердил. */
export type DealsDecision = { deals: 'keep' } | { deals: 'trash'; confirm: string[] }

/** Отказ API: код ответа, код ошибки и `details` тела, если есть. */
export class ContactsApiError extends Error {
  readonly status: number
  readonly code: string
  readonly details: Record<string, unknown>
  /** Сохранённый отказ прошлого запроса с тем же `Idempotency-Key` (../../create-attempt.ts). */
  readonly replayed: boolean

  constructor(
    status: number,
    code: string,
    details: Record<string, unknown> = {},
    replayed = false,
  ) {
    super(`API ответил ${status} ${code}`)
    this.name = 'ContactsApiError'
    this.status = status
    this.code = code
    this.details = details
    this.replayed = replayed
  }
}

export interface ContactsApi {
  access(projectId: string): Promise<ProjectAccess>
  pipelines(projectId: string): Promise<PipelineSummary[]>
  contact(projectId: string, contactId: string): Promise<ContactRecord>
  /** Контакты по имени, телефону или email (правила быстрого поиска). */
  searchContacts(projectId: string, query: string): Promise<ContactRecord[]>
  /** У кого уже есть номер в любой записи: клиенты в доступе и признак клиента вне доступа. */
  phoneHolders(
    projectId: string,
    phone: string,
  ): Promise<Pick<PhoneMatch, 'contacts' | 'outOfScope'>>
  /** `idempotencyKey` — один на попытку: повтор с ним второго контакта не создаёт. */
  createContact(
    projectId: string,
    input: ContactInput,
    idempotencyKey: string,
  ): Promise<ContactRecord>
  updateContact(projectId: string, contactId: string, input: ContactInput): Promise<ContactRecord>
  /** Что спросить до удаления; нет права или есть сделка вне доступа — 403, сделки не названы. */
  contactRemoval(projectId: string, contactId: string): Promise<ContactRemoval>
  /**
   * В корзину. `decision` null — сделок у контакта не было. Есть сделки без выбора или их список
   * сменился — 409 CONTACT_HAS_DEALS с новыми `details.deals` и `details.choices`.
   */
  removeContact(projectId: string, contactId: string, decision: DealsDecision | null): Promise<void>
  /** Сделки, где контакт основной или участник: все статусы, и архивные тоже. */
  contactDeals(projectId: string, contactId: string): Promise<RecordDeals>
  organization(projectId: string, organizationId: string): Promise<OrganizationRecord>
  searchOrganizations(projectId: string, query: string): Promise<OrganizationRecord[]>
  createOrganization(projectId: string, input: OrganizationInput): Promise<OrganizationRecord>
  updateOrganization(
    projectId: string,
    organizationId: string,
    input: OrganizationInput,
  ): Promise<OrganizationRecord>
  removeOrganization(projectId: string, organizationId: string): Promise<void>
  /** Контакты организации в охвате пользователя. */
  organizationContacts(projectId: string, organizationId: string): Promise<ContactRecord[]>
  organizationDeals(projectId: string, organizationId: string): Promise<RecordDeals>
}

export function createContactsApi(
  fetchImpl: typeof fetch = (...args) => fetch(...args),
): ContactsApi {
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
      throw new ContactsApiError(
        res.status,
        typeof payload?.code === 'string' ? payload.code : '',
        typeof payload?.details === 'object' && payload.details !== null
          ? (payload.details as Record<string, unknown>)
          : {},
        res.headers.get(IDEMPOTENT_REPLAYED_HEADER) === 'true',
      )
    }
    return (res.status === 204 ? undefined : await res.json()) as T
  }

  const contact = (id: string) => `/v1/contacts/${encodeURIComponent(id)}`
  const organization = (id: string) => `/v1/organizations/${encodeURIComponent(id)}`
  const query = (params: Record<string, string>) => new URLSearchParams(params).toString()
  // shortcut: одна страница из RECORD_LIST_LIMIT сделок, без «показать ещё»; добавить
  // подгрузку по next_cursor, когда у контакта или организации бывает больше 200 сделок.
  const deals = async (projectId: string, filter: Record<string, string>) => {
    const page = await send<Page<RecordDeal>>(
      projectId,
      'GET',
      `/v1/deals?${query({ ...filter, status: 'any', archived: 'any', limit: String(RECORD_LIST_LIMIT) })}`,
    )
    return { items: page.data, more: page.next_cursor !== null }
  }

  return {
    access: (projectId) => send(projectId, 'GET', '/project/access'),
    pipelines: (projectId) => send(projectId, 'GET', '/v1/pipelines'),
    contact: (projectId, id) => send(projectId, 'GET', contact(id)),
    searchContacts: (projectId, text) =>
      send(projectId, 'GET', `/v1/contacts?${query({ q: text, limit: '10' })}`),
    phoneHolders: async (projectId, phone) => {
      const page = await send<{
        data: ContactRecord[]
        outOfScope: PhoneMatch['outOfScope']
      }>(projectId, 'GET', `/v1/contacts?${query({ phone })}`)
      return { contacts: page.data, outOfScope: page.outOfScope }
    },
    createContact: (projectId, input, idempotencyKey) =>
      send(projectId, 'POST', '/v1/contacts', input, idempotencyKey),
    updateContact: (projectId, id, input) => send(projectId, 'PUT', contact(id), input),
    contactRemoval: (projectId, id) => send(projectId, 'GET', `${contact(id)}/removal`),
    removeContact: (projectId, id, decision) => {
      if (decision === null) return send(projectId, 'DELETE', contact(id))
      const params: Record<string, string> =
        decision.deals === 'keep'
          ? { deals: 'keep' }
          : { deals: 'trash', confirm: decision.confirm.join(',') }
      return send(projectId, 'DELETE', `${contact(id)}?${query(params)}`)
    },
    contactDeals: (projectId, id) => deals(projectId, { contact: id }),
    organization: (projectId, id) => send(projectId, 'GET', organization(id)),
    searchOrganizations: (projectId, text) =>
      send(projectId, 'GET', `/v1/organizations?${query({ q: text, limit: '10' })}`),
    createOrganization: (projectId, input) => send(projectId, 'POST', '/v1/organizations', input),
    updateOrganization: (projectId, id, input) => send(projectId, 'PUT', organization(id), input),
    removeOrganization: (projectId, id) => send(projectId, 'DELETE', organization(id)),
    organizationContacts: (projectId, id) =>
      send(
        projectId,
        'GET',
        `/v1/contacts?${query({ organizationId: id, limit: String(RECORD_LIST_LIMIT) })}`,
      ),
    organizationDeals: (projectId, id) => deals(projectId, { organization: id }),
  }
}
