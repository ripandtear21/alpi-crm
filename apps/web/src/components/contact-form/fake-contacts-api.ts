import {
  formatPhone,
  internationalPhone,
  normalizeEmail,
  type PipelineSummary,
  type ProjectAccess,
  phoneKey,
  phoneLinkKey,
  phoneText,
} from '@alpi/shared'
import { accessOf, USER_ID } from '../../routes/deals/$dealId/fake-deal-card-api.ts'
import { type FakeIdempotency, fakeIdempotency } from '../../routes/deals/fake-idempotency.ts'
import {
  type ContactInput,
  type ContactRecord,
  type ContactsApi,
  ContactsApiError,
  type DealsChoice,
  type OrganizationRecord,
  type PhoneMatch,
  type RecordDeal,
} from './contacts-api.ts'
import { findsContact } from './fake-contact-search.ts'

// Подставной клиент карточек контакта и организации для тестов: данные в памяти и правила API,
// которые проверяет экран. Контакт вне охвата или удалённый — 404; телефон хранится как введён, без
// цифр — 422 INVALID_PHONE с номером поля; такой же номер у других не мешает: ответ называет их в
// `phoneMatches`, а о клиенте вне охвата (`foreignPhones`) — только менеджера; удаление контакта, основного в сделках, без
// выбора или без подтверждения ровно их списка — 409 CONTACT_HAS_DEALS. `calls` — какие изменения ушли в API.

export const CONTACT_ID = '00000000-0000-4000-9400-0000000000c1'
export const OTHER_CONTACT_ID = '00000000-0000-4000-9400-0000000000c2'
export const ORGANIZATION_ID = '00000000-0000-4000-9400-0000000000d1'
export const PIPELINE_ID = '00000000-0000-4000-9400-0000000000a1'
export const STAGE_LEAD = '00000000-0000-4000-9400-0000000000b1'
export const STAGE_DECISION = '00000000-0000-4000-9400-0000000000b2'
export { USER_ID }

export interface FakeContactsApi extends ContactsApi {
  contacts: ContactRecord[]
  organizations: OrganizationRecord[]
  deals: RecordDeal[]
  /** Участники сделок: id сделки → id контактов. */
  participants: Record<string, string[]>
  /** Сделки организации без контакта: id сделки → id организации. */
  dealOrganizations: Record<string, string>
  /** Что роль вправе сделать со сделками удаляемого контакта; пусто — 403. */
  dealsChoices: DealsChoice[]
  /** Заявки контакта: id контакта → сколько. */
  registrations: Record<string, number>
  /** Контакты, у которых есть и заявки, закрытые от роли. */
  registrationsHidden: Set<string>
  /** Телефоны контактов вне охвата: ключ номера → имя менеджера (null — не в работе). */
  foreignPhones: Record<string, string | null>
  /** Подписи номеров: номер, как введён, → подпись. */
  phoneLabels: Record<string, string>
  pipelineList: PipelineSummary[]
  me: ProjectAccess
  calls: string[]
  /** `Idempotency-Key` создания контакта: повторы и потерянный ответ. */
  idempotency: FakeIdempotency
}

let counter = 0
const fakeId = () => `00000000-0000-4000-9499-${String(++counter).padStart(12, '0')}`

export function sampleContact(overrides: Partial<ContactRecord> = {}): ContactRecord {
  return {
    id: CONTACT_ID,
    firstName: 'Ірина',
    lastName: 'Мельник',
    jobTitle: null,
    birthday: null,
    language: 'uk',
    organizationId: ORGANIZATION_ID,
    possibleDuplicate: false,
    phones: [],
    emails: ['iryna@example.test'],
    ownerId: USER_ID,
    createdBy: USER_ID,
    createdAt: '2026-11-01T10:00:00.000Z',
    updatedAt: '2026-11-01T10:00:00.000Z',
    ...overrides,
  }
}

export function sampleDeal(overrides: Partial<RecordDeal> = {}): RecordDeal {
  return {
    id: fakeId(),
    title: 'Ірина Мельник — курс',
    pipelineId: PIPELINE_ID,
    stageId: STAGE_LEAD,
    status: 'open',
    amount: 100,
    currency: 'EUR',
    ownerId: USER_ID,
    ownerName: 'Власник',
    primaryContactId: CONTACT_ID,
    ...overrides,
  }
}

export function fakeContactsApi({
  contacts = [sampleContact()],
  deals = [],
  access = accessOf('admin'),
}: {
  contacts?: ContactRecord[]
  deals?: RecordDeal[]
  access?: ProjectAccess
} = {}): FakeContactsApi {
  function contact(id: string): ContactRecord {
    const found = api.contacts.find((item) => item.id === id)
    if (!found) throw new ContactsApiError(404, 'CONTACT_NOT_FOUND')
    return found
  }
  function organization(id: string): OrganizationRecord {
    const found = api.organizations.find((item) => item.id === id)
    if (!found) throw new ContactsApiError(404, 'ORGANIZATION_NOT_FOUND')
    return found
  }
  /** Ключи из ввода — как на сервере: телефон как введён, email в нижнем регистре. */
  function keys(input: ContactInput) {
    const phones: string[] = []
    for (const [index, raw] of (input.phones ?? []).entries()) {
      const phone = phoneText(raw)
      if (phone === null) {
        throw new ContactsApiError(422, 'INVALID_PHONE', { path: `phones.${index}` })
      }
      phones.push(phone)
    }
    const emails: string[] = []
    for (const [index, raw] of (input.emails ?? []).entries()) {
      const email = normalizeEmail(raw)
      if (email === null) {
        throw new ContactsApiError(422, 'INVALID_EMAIL', { path: `emails.${index}` })
      }
      emails.push(email)
    }
    return { phones, emails }
  }
  /** У кого ещё, кроме контакта `selfId`, есть номер. */
  function holders(phone: string, selfId: string | null): PhoneMatch {
    const key = phoneKey(phone) ?? ''
    return {
      phone,
      contacts: api.contacts
        .filter((c) => c.id !== selfId && c.phones.some((other) => phoneKey(other) === key))
        .map(({ id, firstName, lastName }) => ({ id, firstName, lastName })),
      hasMore: false,
      outOfScope: key in api.foreignPhones ? { managerName: api.foreignPhones[key] ?? null } : null,
    }
  }
  const matches = (record: ContactRecord) =>
    record.phones
      .filter((phone) => phoneLinkKey(phone) !== null)
      .map((phone) => holders(phone, record.id))
      .filter((match) => match.contacts.length > 0 || match.outOfScope !== null)
  /** Контакт в ответе API: с подробностями номеров. */
  const view = (record: ContactRecord): ContactRecord => {
    const shared = new Set(matches(record).map((match) => match.phone))
    return structuredClone({
      ...record,
      phoneDetails: record.phones.map((phone) => ({
        phone,
        international: internationalPhone(phone),
        label: api.phoneLabels[phone] ?? null,
        shared: shared.has(phone),
      })),
    })
  }
  /** Ответ на создание и правку. */
  const saved = (record: ContactRecord) => ({ ...view(record), phoneMatches: matches(record) })
  /** Сделки, где контакт основной, и что с ними вправе сделать роль. */
  function removal(id: string) {
    contact(id)
    const asked = api.deals
      .filter((deal) => deal.primaryContactId === id)
      .map(({ id: dealId, title }) => ({ id: dealId, title }))
    if (asked.length > 0 && api.dealsChoices.length === 0) {
      throw new ContactsApiError(403, 'PERMISSION_DENIED')
    }
    return { deals: asked, choices: [...api.dealsChoices] }
  }
  const dealsOf = (match: (deal: RecordDeal) => boolean) => ({
    items: structuredClone(api.deals.filter(match)),
    more: false,
  })

  const api: FakeContactsApi = {
    contacts: structuredClone(contacts),
    organizations: [
      { id: ORGANIZATION_ID, name: 'ТОВ Вигадана', address: null, website: null, ownerId: null },
    ],
    deals: structuredClone(deals),
    participants: {},
    dealOrganizations: {},
    dealsChoices: ['keep', 'trash'],
    registrations: {},
    registrationsHidden: new Set(),
    foreignPhones: {},
    phoneLabels: {},
    pipelineList: [
      {
        id: PIPELINE_ID,
        code: 'alpi',
        name: 'ALPI',
        position: 1,
        isUpsell: false,
        archivedAt: null,
        stages: [
          { id: STAGE_LEAD, pipelineId: PIPELINE_ID, name: 'Новий лід', position: 1 },
          { id: STAGE_DECISION, pipelineId: PIPELINE_ID, name: 'Рішення', position: 2 },
        ],
      },
    ],
    me: access,
    calls: [],
    idempotency: fakeIdempotency(ContactsApiError),

    async access() {
      return structuredClone(api.me)
    },
    async pipelines() {
      return structuredClone(api.pipelineList)
    },
    async contact(_projectId, id) {
      return view(contact(id))
    },
    async searchContacts(_projectId, query) {
      return api.contacts.filter((c) => findsContact(c, query)).map(view)
    },
    async phoneHolders(_projectId, phone) {
      const { contacts: found, outOfScope } = holders(phone, null)
      return { contacts: found, outOfScope }
    },
    createContact: (_projectId, input, key) =>
      api.idempotency.run(key, input, async () => {
        const { phones, emails } = keys(input)
        const created: ContactRecord = sampleContact({
          id: fakeId(),
          firstName: input.firstName ?? '',
          lastName: input.lastName ?? null,
          language: input.language ?? null,
          jobTitle: input.jobTitle ?? null,
          birthday: input.birthday ?? null,
          organizationId: input.organizationId ?? null,
          phones,
          emails,
        })
        api.contacts.push(created)
        api.calls.push('createContact')
        return saved(created)
      }),
    async updateContact(_projectId, id, input) {
      const found = contact(id)
      const { phones, emails } = keys(input)
      if (input.firstName !== undefined) found.firstName = input.firstName
      if (input.lastName !== undefined) found.lastName = input.lastName
      if (input.language !== undefined) found.language = input.language
      if (input.jobTitle !== undefined) found.jobTitle = input.jobTitle
      if (input.birthday !== undefined) found.birthday = input.birthday
      if (input.organizationId !== undefined) found.organizationId = input.organizationId
      // Форма прислала номер так, как его показала, — он остаётся как записан.
      if (input.phones !== undefined) {
        found.phones = phones.map(
          (phone) => found.phones.find((stored) => formatPhone(stored) === phone) ?? phone,
        )
      }
      if (input.emails !== undefined) found.emails = emails
      if (input.ownerId !== undefined) found.ownerId = input.ownerId
      api.calls.push(`updateContact:${id}`)
      return saved(found)
    },
    async contactRemoval(_projectId, id) {
      return {
        ...removal(id),
        registrations: api.registrations[id] ?? 0,
        registrationsHidden: api.registrationsHidden.has(id),
      }
    },
    async removeContact(_projectId, id, decision) {
      const { deals: asked, choices } = removal(id)
      const confirm = decision?.deals === 'trash' ? [...decision.confirm].sort() : []
      if (asked.length > 0) {
        if (decision && !choices.includes(decision.deals)) {
          throw new ContactsApiError(403, 'PERMISSION_DENIED')
        }
        const same =
          confirm.join() ===
          asked
            .map((deal) => deal.id)
            .sort()
            .join()
        if (!decision || (decision.deals === 'trash' && !same)) {
          throw new ContactsApiError(409, 'CONTACT_HAS_DEALS', { deals: asked, choices })
        }
      }
      api.calls.push(['removeContact', id, decision?.deals ?? 'none', ...confirm].join(' '))
      api.contacts = api.contacts.filter((item) => item.id !== id)
      if (decision?.deals === 'trash') {
        api.deals = api.deals.filter((deal) => deal.primaryContactId !== id)
      }
      for (const deal of api.deals) {
        if (deal.primaryContactId === id) deal.primaryContactId = null
      }
    },
    async contactDeals(_projectId, id) {
      return dealsOf(
        (deal) => deal.primaryContactId === id || (api.participants[deal.id] ?? []).includes(id),
      )
    },
    async organization(_projectId, id) {
      return structuredClone(organization(id))
    },
    async searchOrganizations(_projectId, query) {
      const text = query.toLocaleLowerCase()
      return structuredClone(
        api.organizations.filter((org) => org.name.toLocaleLowerCase().includes(text)),
      )
    },
    async createOrganization(_projectId, input) {
      const created = {
        id: fakeId(),
        name: input.name ?? '',
        address: input.address ?? null,
        website: input.website ?? null,
      }
      api.organizations.push(created)
      api.calls.push('createOrganization')
      return structuredClone(created)
    },
    async updateOrganization(_projectId, id, input) {
      const found = organization(id)
      Object.assign(found, input)
      api.calls.push(`updateOrganization:${id}`)
      return structuredClone(found)
    },
    async removeOrganization(_projectId, id) {
      organization(id)
      api.organizations = api.organizations.filter((org) => org.id !== id)
      api.calls.push(`removeOrganization:${id}`)
    },
    async organizationContacts(_projectId, id) {
      return structuredClone(api.contacts.filter((c) => c.organizationId === id))
    },
    async organizationDeals(_projectId, id) {
      // Сделки организации — сделки её контактов и названные в `dealOrganizations`.
      const members = new Set(api.contacts.filter((c) => c.organizationId === id).map((c) => c.id))
      return dealsOf(
        (deal) => members.has(deal.primaryContactId ?? '') || api.dealOrganizations[deal.id] === id,
      )
    },
  }
  return api
}
