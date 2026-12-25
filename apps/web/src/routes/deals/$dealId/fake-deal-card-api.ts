import {
  type DealCopyPart,
  type LostReasonGroupSummary,
  lineTotal,
  type MemberSummary,
  type MissingSystemField,
  type PipelineSummary,
  type ProductSummary,
  type ProjectAccess,
  type RequirableSystemField,
  ROLE_TEMPLATES,
  type RoleTemplateKey,
} from '@alpi/shared'
import { findsContact } from '../../../components/contact-form/fake-contact-search.ts'
import type { ProjectOwner } from '../../../components/custom-fields/project-members.ts'
import type { DealFill } from '../../../components/custom-fields/system-fields-form.tsx'
import { catalogPrice } from '../../../components/deal-products/deal-products.tsx'
import { type FakeIdempotency, fakeIdempotency } from '../fake-idempotency.ts'
import {
  type ContactCard,
  type DealCard,
  type DealCardApi,
  DealCardApiError,
  type DealChange,
  type OrganizationCard,
  type StageDays,
} from './deal-card-api.ts'

// Подставной клиент карточки сделки для тестов: данные в памяти и правила API, которые
// проверяет экран — сделка вне охвата отвечает 404, проигрыш без причины или с двумя — 422, «Підставити»
// ставит сумму строк. `calls` — какие изменения ушли в API.

/** Строка без скидки, налога и примечания. */
const NO_TERMS = {
  discount: 0,
  discountType: 'percentage',
  tax: 0,
  taxMethod: 'none',
  comment: null,
} as const

/** Выигрыш и повторное открытие снимают причину и комментарий проигрыша, как API. */
const LOST_CLEARED = { lostReasonId: null, lostReasonText: null, lostComment: null } as const

export const DEAL_ID = '00000000-0000-4000-9200-000000000001'
export const USER_ID = 'user-1'
export const OTHER_USER_ID = 'user-2'
export const PIPELINE_ID = '00000000-0000-4000-9200-0000000000a1'
export const UPSELL_PIPELINE_ID = '00000000-0000-4000-9200-0000000000a2'
export const STAGES = {
  lead: '00000000-0000-4000-9200-0000000000b1',
  contact: '00000000-0000-4000-9200-0000000000b2',
  decision: '00000000-0000-4000-9200-0000000000b3',
  upsellFirst: '00000000-0000-4000-9200-0000000000b4',
}
export const CONTACT_ID = '00000000-0000-4000-9200-0000000000c1'
export const PARTICIPANT_ID = '00000000-0000-4000-9200-0000000000c2'
export const ORGANIZATION_ID = '00000000-0000-4000-9200-0000000000d1'
export const REASON_ID = '00000000-0000-4000-9200-0000000000e1'
export const COURSE_ID = '00000000-0000-4000-9200-0000000000f1'

export interface FakeDealCardApi extends DealCardApi {
  deals: DealCard[]
  contacts: ContactCard[]
  organizations: OrganizationCard[]
  pipelineList: PipelineSummary[]
  reasonGroups: LostReasonGroupSummary[]
  /** Настройка проекта «Вимагати причину програшу» (тикет crm-deals/25). */
  reasonRequired: boolean
  catalogue: ProductSummary[]
  /** null — список участников проекта отвечает 403 (нет права «пользователи и роли»). */
  memberList: MemberSummary[] | null
  /**
   * Кому можно передать сделку (`/v1/deals/owners`). undefined — сам пользователь и действующие
   * участники `memberList`; null — запрос отвечает 403.
   */
  ownerList?: ProjectOwner[] | null
  /** Кому передать свою сделку (`/v1/deals/owners?for=write`). undefined — те же, что `owners`. */
  transferList?: ProjectOwner[]
  /** Имена ответственных в строках списка сделок (`ownerName`): id → имя. */
  ownerNames: Record<string, string>
  me: ProjectAccess
  calls: string[]
  /** `Idempotency-Key` допродажи и копии: повторы и потерянный ответ. */
  idempotency: FakeIdempotency
  /** Чего «не попало» в следующие копии и допродажи (`notCopied` ответа, тикет crm-deals/32). */
  notCopied: DealCopyPart[]
  /**
   * Обязательные поля (тикет crm-fields/04): id этапа или 'win' → коды полей, без которых
   * смена этапа или выигрыш отвечают 422 STAGE_REQUIREMENTS_MISSING, как API.
   */
  required: Record<string, string[]>
  /**
   * Обязательные системные поля (тикет crm-fields/11): id этапа или 'win' → незаполненные поля, пока
   * их нет в `fill`.
   */
  requiredSystem: Record<string, MissingSystemField[]>
  /** Значения `fill`, ушедшие со сменой этапа, выигрышем и допродажей. */
  sentFill: DealFill[]
  /** Правки полей сделки, как ушли. */
  sentUpdates: DealChange[]
  /** Значения `custom`, ушедшие со сменой этапа, выигрышем и допродажей. */
  sentCustom: Record<string, unknown>[]
  /**
   * Слитые сделки (тикет crm-intake/02): id → подробности ответа 404 DEAL_MERGED
   * (`merged_into_id`, `merge_id`, `undo_until`), как API.
   */
  mergedInto: Record<string, Record<string, unknown>>
  /**
   * Дни на этапах (тикет crm-pipedrive-look/34): id сделки → ответ `stage-entries`; сделки нет
   * в списке — истории нет, пустой ответ. По умолчанию у DEAL_ID: «Новий лід» 5, «Контакт» 3.
   */
  stageDaysOf: Record<string, StageDays[]>
}

let counter = 0
function fakeId(): string {
  counter += 1
  return `00000000-0000-4000-9299-${String(counter).padStart(12, '0')}`
}

/** Права роли-шаблона: менеджер — без «передачи сделок» и без удаления. */
export function accessOf(template: RoleTemplateKey, userId = USER_ID): ProjectAccess {
  const role = ROLE_TEMPLATES.find((item) => item.key === template)
  if (!role) throw new Error(`нет шаблона ${template}`)
  return {
    userId,
    teamId: null,
    teams: [],
    isAdmin: template === 'admin',
    permissions: structuredClone(role.permissions),
  }
}

/** Открытая сделка: 100 EUR, две строки «Курс» по 100 (сумма по товарам 200), один участник. */
export function sampleDeal(overrides: Partial<DealCard> = {}): DealCard {
  return {
    id: DEAL_ID,
    title: 'Ірина Мельник — курс',
    pipelineId: PIPELINE_ID,
    stageId: STAGES.contact,
    status: 'open',
    lostReasonId: null,
    lostReasonText: null,
    lostComment: null,
    amount: 100,
    currency: 'EUR',
    ownerId: USER_ID,
    primaryContactId: CONTACT_ID,
    organizationId: ORGANIZATION_ID,
    wonAt: null,
    lostAt: null,
    stageChangedAt: new Date(Date.now() - 3 * 86_400_000).toISOString(),
    expectedCloseDate: null,
    archivedAt: null,
    deletedAt: null,
    createdBy: USER_ID,
    createdAt: '2026-11-01T10:00:00.000Z',
    updatedAt: '2026-11-01T10:00:00.000Z',
    participants: [{ contactId: PARTICIPANT_ID, role: 'Платник' }],
    products: [
      {
        id: '00000000-0000-4000-9200-000000000101',
        productId: COURSE_ID,
        name: 'Курс',
        quantity: 2,
        unitPrice: 100,
        ...NO_TERMS,
        total: 200,
      },
    ],
    productsTotal: 200,
    custom: {},
    labelIds: [],
    pipedriveId: null,
    ...overrides,
  }
}

export function fakeDealCardApi({
  role = 'admin',
  deals = [sampleDeal()],
}: {
  role?: RoleTemplateKey
  deals?: DealCard[]
} = {}): FakeDealCardApi {
  function deal(id: string): DealCard {
    const merged = api.mergedInto[id]
    if (merged) throw new DealCardApiError(404, 'DEAL_MERGED', structuredClone(merged))
    const found = api.deals.find((item) => item.id === id && item.deletedAt === null)
    // Чужая (вне охвата), удалённая и несуществующая — одинаковый 404 без данных.
    if (!found) throw new DealCardApiError(404, 'DEAL_NOT_FOUND')
    return found
  }
  /** Как API: незаполненные обязательные поля — 422; переданные значения пишутся в сделку. */
  function requireFilled(
    id: string,
    target: string,
    custom?: Record<string, unknown>,
    fill?: DealFill,
  ) {
    const found = deal(id)
    const values = { ...found.custom, ...custom }
    requireValues(target, values, custom, fill)
    found.custom = values
  }
  function requireValues(
    target: string,
    values: Record<string, unknown>,
    custom?: Record<string, unknown>,
    fill?: DealFill,
    /** Уже заполненное самим действием: перенесённые товары допродажи. */
    done: readonly RequirableSystemField[] = [],
  ) {
    if (custom) api.sentCustom.push(custom)
    if (fill) api.sentFill.push(fill)
    const missing = (api.required[target] ?? []).filter((code) => values[code] === undefined)
    const system = (api.requiredSystem[target] ?? []).filter(
      ({ code }) => fill?.[code] === undefined && !done.includes(code),
    )
    if (missing.length + system.length > 0) {
      throw new DealCardApiError(422, 'STAGE_REQUIREMENTS_MISSING', {
        fields: missing,
        names: missing.map((code) => ({ code, nameUk: code, nameRu: null })),
        hiddenCount: 0,
        ...(system.length > 0 ? { system } : {}),
      })
    }
  }
  function change(id: string, name: string, apply: (found: DealCard) => void): DealCard {
    const found = deal(id)
    api.calls.push(name)
    apply(found)
    found.updatedAt = new Date().toISOString()
    return structuredClone(found)
  }
  /** Действие с `Idempotency-Key` формы обязательных полей; без ключа — как есть. */
  const keyed = (key: string | undefined, body: unknown, run: () => DealCard): Promise<DealCard> =>
    key === undefined ? (async () => run())() : api.idempotency.run(key, body, async () => run())
  const total = (found: DealCard) =>
    Math.round(found.products.reduce((sum, line) => sum + line.total, 0) * 100) / 100

  const api: FakeDealCardApi = {
    deals: structuredClone(deals),
    mergedInto: {},
    idempotency: fakeIdempotency(DealCardApiError),
    contacts: [
      {
        id: CONTACT_ID,
        firstName: 'Ірина',
        lastName: 'Мельник',
        organizationId: ORGANIZATION_ID,
        possibleDuplicate: true,
        phones: ['+380501234567'],
        emails: ['iryna@example.test'],
        custom: {},
      },
      {
        id: PARTICIPANT_ID,
        firstName: 'Петро',
        lastName: 'Мельник',
        organizationId: null,
        possibleDuplicate: false,
        phones: [],
        emails: [],
        custom: {},
      },
    ],
    organizations: [
      { id: ORGANIZATION_ID, name: 'Студія Мельник', address: null, website: null, custom: {} },
    ],
    pipelineList: [
      {
        id: PIPELINE_ID,
        code: 'alpi',
        name: 'Воронка ALPI',
        position: 1,
        isUpsell: false,
        archivedAt: null,
        stages: [
          { id: STAGES.lead, pipelineId: PIPELINE_ID, name: 'Новий лід', position: 1 },
          { id: STAGES.contact, pipelineId: PIPELINE_ID, name: 'Контакт', position: 2 },
          { id: STAGES.decision, pipelineId: PIPELINE_ID, name: 'Рішення', position: 3 },
        ],
      },
      {
        id: UPSELL_PIPELINE_ID,
        code: 'upsell',
        name: 'Допродажі',
        position: 2,
        isUpsell: true,
        archivedAt: null,
        stages: [
          {
            id: STAGES.upsellFirst,
            pipelineId: UPSELL_PIPELINE_ID,
            name: 'Пропозиція',
            position: 1,
          },
        ],
      },
    ],
    reasonGroups: [
      {
        id: '00000000-0000-4000-9200-0000000000e0',
        name: 'Гроші',
        position: 1,
        archivedAt: null,
        reasons: [
          {
            id: REASON_ID,
            groupId: '00000000-0000-4000-9200-0000000000e0',
            name: 'Дорого',
            position: 1,
            archivedAt: null,
          },
        ],
      },
    ],
    catalogue: [
      {
        id: COURSE_ID,
        name: 'Курс',
        prices: { EUR: 100, UAH: 4000, USD: null },
        archivedAt: null,
        createdAt: '2026-11-01T10:00:00.000Z',
      },
    ],
    memberList: null,
    ownerNames: {},
    me: accessOf(role),
    calls: [],
    notCopied: [],
    required: {},
    requiredSystem: {},
    sentFill: [],
    sentUpdates: [],
    sentCustom: [],
    stageDaysOf: {
      [DEAL_ID]: [
        { stageId: STAGES.lead, days: 5 },
        { stageId: STAGES.contact, days: 3 },
      ],
    },

    async access() {
      return structuredClone(api.me)
    },
    async deal(_projectId, id) {
      return structuredClone(deal(id))
    },
    async stageDays(_projectId, id) {
      deal(id)
      return structuredClone(api.stageDaysOf[id] ?? [])
    },
    async update(_projectId, id, fields) {
      api.sentUpdates.push(fields)
      return change(id, 'update', (found) =>
        Object.assign(found, fields, fields.amount === null ? { amount: 0 } : {}),
      )
    },
    changeStage: (_projectId, id, stageId, custom, fill, key) =>
      keyed(key, { stageId, custom, fill }, () => {
        requireFilled(id, stageId, custom, fill)
        return change(id, 'stage', (found) => {
          found.stageId = stageId
          found.stageChangedAt = new Date().toISOString()
        })
      }),
    move: (_projectId, id, pipelineId, stageId, custom, fill, key) =>
      keyed(key, { pipelineId, stageId, custom, fill }, () => {
        const pipeline = api.pipelineList.find((item) => item.id === pipelineId)
        requireFilled(id, stageId ?? pipeline?.stages[0]?.id ?? '', custom, fill)
        return change(id, 'move', (found) => {
          found.pipelineId = pipelineId
          found.stageId = stageId ?? pipeline?.stages[0]?.id ?? found.stageId
        })
      }),
    win: (_projectId, id, custom, wonAt, fill, key) =>
      keyed(key, { custom, wonAt, fill }, () => {
        requireFilled(id, 'win', custom, fill)
        return change(id, 'win', (found) => {
          found.status = 'won'
          found.wonAt = wonAt ?? new Date().toISOString()
          found.lostAt = null
          Object.assign(found, LOST_CLEARED)
        })
      }),
    async lose(_projectId, id, input) {
      const reasonId = ('lostReasonId' in input && input.lostReasonId) || null
      const reasonText = ('lostReasonText' in input && input.lostReasonText) || null
      if (api.reasonRequired && !reasonId && !reasonText) {
        throw new DealCardApiError(422, 'LOST_REASON_REQUIRED')
      }
      if (reasonId && reasonText) throw new DealCardApiError(422, 'LOST_REASON_CONFLICT')
      return change(id, 'lose', (found) => {
        found.status = 'lost'
        found.lostAt = input.lostAt ?? new Date().toISOString()
        found.wonAt = null
        found.lostReasonId = reasonId
        found.lostReasonText = reasonText
        if (input.lostComment !== undefined) found.lostComment = input.lostComment || null
      })
    },
    async reopen(_projectId, id) {
      return change(id, 'reopen', (item) => {
        item.status = 'open'
        item.wonAt = null
        item.lostAt = null
        Object.assign(item, LOST_CLEARED)
      })
    },
    async archive(_projectId, id) {
      return change(id, 'archive', (found) => {
        found.archivedAt = new Date().toISOString()
      })
    },
    async unarchive(_projectId, id) {
      return change(id, 'unarchive', (found) => {
        found.archivedAt = null
      })
    },
    async take(_projectId, id) {
      return change(id, 'take', (found) => {
        found.ownerId = api.me.userId
      })
    },
    async remove(_projectId, id) {
      change(id, 'remove', (found) => {
        found.deletedAt = new Date().toISOString()
      })
    },
    upsell: (_projectId, id, input, key) =>
      api.idempotency.run(key, input, async () => {
        const source = deal(id)
        api.calls.push('upsell')
        const pipeline = api.pipelineList.find((item) => item.id === input.pipelineId)
        // Обязательные поля первого этапа новой сделки — как у API (тикет crm-fields/04).
        // Товары в архиве (`notCopied`) обязательных товаров не заполняют.
        const copied = input.withProducts === true && !api.notCopied.includes('products')
        requireValues(
          pipeline?.stages[0]?.id ?? '',
          input.custom ?? {},
          input.custom,
          input.fill,
          copied ? ['products'] : [],
        )
        const created = sampleDeal({
          id: fakeId(),
          title: input.title,
          pipelineId: input.pipelineId,
          stageId: pipeline?.stages[0]?.id ?? '',
          primaryContactId: source.primaryContactId,
          amount: 0,
          currency: input.withProducts ? source.currency : 'EUR',
          participants: [],
          products: input.withProducts ? structuredClone(source.products) : [],
          productsTotal: input.withProducts ? source.productsTotal : 0,
          custom: input.custom ?? {},
        })
        api.deals.push(created)
        return { ...structuredClone(created), notCopied: [...api.notCopied] }
      }),
    duplicate: (_projectId, id, key) =>
      api.idempotency.run(key, {}, async () => {
        const source = deal(id)
        api.calls.push('duplicate')
        const created: DealCard = {
          ...structuredClone(source),
          id: fakeId(),
          status: 'open',
          ...LOST_CLEARED,
          wonAt: null,
          lostAt: null,
          archivedAt: null,
          pipedriveId: null,
        }
        api.deals.push(created)
        return { ...structuredClone(created), notCopied: [...api.notCopied] }
      }),
    async addParticipant(_projectId, id, contactId, participantRole) {
      if (deal(id).participants.some((item) => item.contactId === contactId)) {
        throw new DealCardApiError(409, 'PARTICIPANT_EXISTS')
      }
      return change(id, 'addParticipant', (found) => {
        found.participants.push({ contactId, role: participantRole })
      })
    },
    async updateParticipant(_projectId, id, contactId, participantRole) {
      return change(id, 'updateParticipant', (found) => {
        const participant = found.participants.find((item) => item.contactId === contactId)
        if (participant) participant.role = participantRole
      })
    },
    async removeParticipant(_projectId, id, contactId) {
      change(id, 'removeParticipant', (found) => {
        found.participants = found.participants.filter((item) => item.contactId !== contactId)
      })
    },
    async addLine(_projectId, id, input) {
      return change(id, 'addLine', (found) => {
        const product = api.catalogue.find((item) => item.id === input.productId)
        const unitPrice = input.unitPrice ?? (product && catalogPrice(product, found.currency)) ?? 0
        found.products.push({
          id: fakeId(),
          productId: input.productId,
          name: product?.name ?? '?',
          quantity: input.quantity,
          unitPrice,
          ...NO_TERMS,
          total: lineTotal({ quantity: input.quantity, unitPrice }),
        })
        found.productsTotal = total(found)
      })
    },
    async updateLine(_projectId, id, lineId, lineChange) {
      return change(id, 'updateLine', (found) => {
        const line = found.products.find((item) => item.id === lineId)
        if (!line) return
        Object.assign(line, lineChange)
        line.total = lineTotal(line)
        found.productsTotal = total(found)
      })
    },
    async removeLine(_projectId, id, lineId) {
      change(id, 'removeLine', (found) => {
        found.products = found.products.filter((item) => item.id !== lineId)
        found.productsTotal = total(found)
      })
    },
    async applyProductsTotal(_projectId, id) {
      return change(id, 'applyProductsTotal', (found) => {
        found.amount = found.productsTotal
      })
    },
    async pipelines() {
      return structuredClone(api.pipelineList)
    },
    async lostReasons() {
      return structuredClone(api.reasonGroups)
    },
    reasonRequired: false,
    async lostReasonRequired() {
      return api.reasonRequired
    },
    async contact(_projectId, contactId) {
      const found = api.contacts.find((item) => item.id === contactId)
      if (!found) throw new DealCardApiError(404, 'CONTACT_NOT_FOUND')
      return structuredClone(found)
    },
    async searchContacts(_projectId, query) {
      return structuredClone(api.contacts.filter((item) => findsContact(item, query)))
    },
    createContact: (_projectId, input, key) =>
      api.idempotency.run(key, input, async () => {
        const created: ContactCard = {
          id: fakeId(),
          firstName: input.firstName,
          lastName: input.lastName ?? null,
          organizationId: null,
          possibleDuplicate: false,
          phones: input.phones ?? [],
          emails: input.emails ?? [],
          custom: {},
        }
        api.contacts.push(created)
        return structuredClone(created)
      }),
    async organization(_projectId, organizationId) {
      const found = api.organizations.find((item) => item.id === organizationId)
      if (!found) throw new DealCardApiError(404, 'ORGANIZATION_NOT_FOUND')
      return structuredClone(found)
    },
    async products() {
      return structuredClone(api.catalogue)
    },
    async openDeals(_projectId, contactId, pipelineId) {
      const items = api.deals.filter(
        (item) =>
          item.primaryContactId === contactId &&
          item.pipelineId === pipelineId &&
          item.status === 'open' &&
          item.archivedAt === null &&
          item.deletedAt === null,
      )
      return { items: items.slice(0, 5), nextCursor: items.length > 5 ? 'more' : null }
    },
    async members() {
      if (api.memberList === null) throw new DealCardApiError(403, 'PERMISSION_DENIED')
      return structuredClone(api.memberList)
    },
    async owners() {
      if (api.ownerList === null) throw new DealCardApiError(403, 'PERMISSION_DENIED')
      if (api.ownerList) return structuredClone(api.ownerList)
      const others = (api.memberList ?? []).filter((m) => !m.disabled && m.userId !== USER_ID)
      return [
        { id: USER_ID, name: 'Власник' },
        ...others.map((m) => ({ id: m.userId, name: m.name })),
      ]
    },
    async transferOwners(projectId) {
      return api.transferList ? structuredClone(api.transferList) : api.owners(projectId)
    },
    async ownerName(_projectId, ownerId) {
      return api.ownerNames[ownerId] ?? null
    },
  }
  return api
}
