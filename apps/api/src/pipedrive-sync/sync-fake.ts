import {
  ACTIVITIES,
  ACTIVITY_TYPES,
  DEAL_FIELDS,
  DEAL_PRODUCTS,
  DEALS,
  type FakeRequest,
  NOTES,
  ORGANIZATIONS,
  PERSON_FIELDS,
  PERSONS,
  PIPELINES,
  PRODUCTS,
  participantItems,
  person,
  STAGES,
  TASK_FIELDS,
  USERS,
} from './load-fake.ts'
import { pdTime } from './pd-schema.ts'

// Поддельный Pipedrive опроса и сверки (тикет crm-pipedrive-sync/16): изменяемое состояние поверх
// данных первичной загрузки (load-fake.ts). Списки v2 и v1 понимают `updated_since` (записи с
// `update_time` не раньше него, как Pipedrive) и `deal_id`; удалённой записи нет ни в списках, ни
// по id (404); объединённая отдаётся по id с `merged_to_id`. Данные выдуманные.

type Raw = Record<string, unknown>

/** Списки фейка: путь v2/v1 → записи по id. */
export interface SyncFakeState {
  users: Raw[]
  organizations: Map<number, Raw>
  persons: Map<number, Raw>
  deals: Map<number, Raw>
  dealProducts: Map<number, Raw>
  /** Участники сделки по её id: персоны, с основным контактом; нет — один он. */
  participants: Map<number, number[]>
  activities: Map<number, Raw>
  notes: Map<number, Raw>
  /** Лиды (id — uuid): активные и архивные (`is_archived`). */
  leads: Map<string, Raw>
  /** Ответ по id сверх списков (объединённая запись с `merged_to_id`): `persons/903` → запись. */
  byId: Map<string, Raw>
  /** Товары каталога (`/api/v2/products`). */
  products: Raw[]
  /** Поля задач (`/api/v2/activityFields`). */
  activityFields: Raw[]
}

/** Лид фейка — у персоны 932 без сделок (её копия — в проекте по умолчанию, там же лиды). */
export const FAKE_LEAD_ID = '5f1d2c3b-0a1b-4c2d-8e3f-000000000001'
export const FAKE_LEAD_PERSON = 932

/** Лид Pipedrive (`/v1/leads`). */
export function lead(id: string, extra: Record<string, unknown> = {}): Raw {
  return {
    id,
    title: 'Лід фейка',
    owner_id: 601,
    creator_id: 603,
    person_id: FAKE_LEAD_PERSON,
    organization_id: null,
    value: null,
    expected_close_date: null,
    is_archived: false,
    was_seen: true,
    label_ids: [],
    source_name: 'Leadbooster',
    origin: 'API',
    channel: null,
    add_time: '2025-03-01T08:00:00Z',
    update_time: '2025-03-01T08:00:00Z',
    ...extra,
  }
}

const byIdMap = (items: readonly unknown[]) =>
  new Map((items as Raw[]).map((r) => [Number(r.id), { ...r }]))

/** Время Pipedrive (v2 — RFC 3339, v1 — «ГГГГ-ММ-ДД ЧЧ:ММ:СС» UTC), мс; нет — NaN. */
const ms = (value: unknown) => pdTime(typeof value === 'string' ? value : null)?.getTime() ?? NaN

export interface SyncFake {
  fetch: typeof globalThis.fetch
  requests: FakeRequest[]
  state: SyncFakeState
  /** Путь, на который Pipedrive отвечает `429`, а потом `403` (блокировка Cloudflare). */
  blockPath: string | null
  /** Путь, на который Pipedrive отвечает `failStatus` (отказ по одной записи). */
  failPath: string | null
  /** Код ответа на `failPath`; по умолчанию `500`. */
  failStatus: number
  /** Пути запросов с начала или с `mark()`. */
  paths(): string[]
  /** Отметка: `paths()` — только запросы после неё. */
  mark(): void
}

export function fakeSyncPipedrive(): SyncFake {
  const requests: FakeRequest[] = []
  const state: SyncFakeState = {
    users: USERS.map((u) => ({ ...u })),
    organizations: byIdMap(ORGANIZATIONS),
    persons: byIdMap([...PERSONS, person(FAKE_LEAD_PERSON)]),
    deals: byIdMap(DEALS),
    dealProducts: byIdMap(DEAL_PRODUCTS),
    participants: new Map(),
    activities: byIdMap(ACTIVITIES),
    notes: byIdMap(NOTES),
    leads: new Map([[FAKE_LEAD_ID, lead(FAKE_LEAD_ID)]]),
    byId: new Map(),
    products: PRODUCTS.map((p) => ({ ...p })),
    activityFields: TASK_FIELDS.map((f) => ({ ...f })),
  }
  let from = 0
  let limited = false
  const fake: SyncFake = {
    fetch: (async (input: string | URL | Request) => {
      const url = new URL(String(input))
      const path = url.pathname
      const query = url.searchParams
      requests.push({ path, query })
      const ok = (data: unknown, additional: unknown = null) =>
        new Response(JSON.stringify({ success: true, data, additional_data: additional }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      if (fake.blockPath !== null && path === fake.blockPath) {
        limited = !limited
        return limited
          ? new Response('{}', { status: 429, headers: { 'retry-after': '1' } })
          : new Response('{}', { status: 403 })
      }
      if (fake.failPath !== null && path === fake.failPath) {
        return new Response('{}', { status: fake.failStatus })
      }
      const since = query.get('updated_since')
      const changed = (items: Iterable<Raw>) =>
        [...items].filter((r) => since === null || ms(r.update_time) >= ms(since))
      const ofDeal = (items: Raw[]) => {
        const dealId = query.get('deal_id')
        return dealId === null ? items : items.filter((r) => r.deal_id === Number(dealId))
      }
      const cursorList = (items: unknown[]) => ok(items, { next_cursor: null })
      const v1List = (items: unknown[]) =>
        ok(items, { pagination: { more_items_in_collection: false } })
      // Число участников Pipedrive считает сам.
      const counted = (deal: Raw): Raw => {
        const own = state.participants.get(Number(deal.id))
        return own ? { ...deal, participants_count: own.length } : deal
      }
      const deals = [...state.deals.values()].map(counted)

      const participants = /^\/v1\/deals\/(\d+)\/participants$/.exec(path)
      if (participants) {
        const id = Number(participants[1])
        const deal = state.deals.get(id) ?? state.byId.get(`deals/${id}`)
        if (!deal) return new Response('{}', { status: 404 })
        const main = deal.person_id ? [Number(deal.person_id)] : []
        return v1List(participantItems(state.participants.get(id) ?? main))
      }
      const one = /^\/(?:api\/v2|v1)\/(persons|organizations|deals|activities|notes)\/(\d+)$/.exec(
        path,
      )
      if (one) {
        const kind = one[1] ?? ''
        const id = Number(one[2])
        const override = state.byId.get(`${kind}/${id}`)
        if (override) return ok(kind === 'deals' ? counted(override) : override)
        const lists: Record<string, Map<number, Raw>> = {
          persons: state.persons,
          organizations: state.organizations,
          deals: state.deals,
          activities: state.activities,
          notes: state.notes,
        }
        const found = lists[kind]?.get(id)
        return found
          ? ok(kind === 'deals' ? counted(found) : found)
          : new Response('{}', { status: 404 })
      }
      const leads = [...state.leads.values()]
      const lists: Record<string, () => Response> = {
        '/v1/leads': () => v1List(changed(leads.filter((l) => l.is_archived !== true))),
        '/v1/leads/archived': () => v1List(leads.filter((l) => l.is_archived === true)),
        '/v1/users': () => ok(state.users),
        '/v1/activityTypes': () => ok(ACTIVITY_TYPES),
        '/v1/notes': () => v1List(ofDeal(changed(state.notes.values()))),
        '/api/v2/pipelines': () => cursorList(PIPELINES),
        '/api/v2/stages': () => cursorList(STAGES),
        '/api/v2/products': () => cursorList(state.products),
        '/api/v2/dealFields': () => cursorList(DEAL_FIELDS),
        '/api/v2/personFields': () => cursorList(PERSON_FIELDS),
        '/api/v2/organizationFields': () => cursorList([]),
        '/api/v2/activityFields': () => cursorList(state.activityFields),
        '/api/v2/organizations': () => cursorList(changed(state.organizations.values())),
        '/api/v2/persons': () => cursorList(changed(state.persons.values())),
        '/api/v2/deals': () => cursorList(changed(deals.filter((d) => d.is_archived !== true))),
        '/api/v2/deals/archived': () =>
          cursorList(changed(deals.filter((d) => d.is_archived === true))),
        '/api/v2/deals/products': () => {
          const ids = (query.get('deal_ids') ?? '').split(',').map(Number)
          return cursorList(
            [...state.dealProducts.values()].filter((r) => ids.includes(Number(r.deal_id))),
          )
        },
        '/api/v2/activities': () => cursorList(ofDeal(changed(state.activities.values()))),
      }
      const list = lists[path]
      return list ? list() : new Response('{}', { status: 404 })
    }) as typeof globalThis.fetch,
    requests,
    state,
    blockPath: null,
    failPath: null,
    failStatus: 500,
    paths: () => requests.slice(from).map((r) => r.path),
    mark() {
      from = requests.length
    },
  }
  return fake
}
