// Только для тестов первичной загрузки (тикет crm-pipedrive-sync/15): поддельный Pipedrive с
// двумя воронками, пользователями, полями, организациями, персонами, 50 сделками, товарами
// сделок, задачами и заметками. Данные выдуманные; сеть не ходит.

export const LOAD_TOKEN = 'vygadanyi-load-token-0123456789abcdef'

export const PIPELINE_ALPI = 1
export const PIPELINE_FRANCH = 2

const PD_OWNER = 601
const PD_DISABLED = 602
const PD_CREATOR = 603

const T1 = '2025-03-01T08:00:00Z'
const T2 = '2025-04-02T09:30:00Z'
const T3 = '2025-05-03T10:45:00Z'

export const CITY_KEY = `c${'1'.padStart(39, '0')}`
export const SOURCE_KEY = `s${'2'.padStart(39, '0')}`

/** Персональные данные фейка: их не должно быть в итоге и выводе. */
export const LOAD_PERSONAL = [
  'Вигадана',
  'Особа-Тест',
  'vlasnyk@example.test',
  'vymknenyi@example.test',
  'tvorets@example.test',
  'ТОВ Вигадка',
  'Угода клієнта',
  '+380501112233',
  'osoba@example.test',
  'Таємна нотатка',
  'Київ-Тест',
]

export const USERS = [
  { id: PD_OWNER, name: 'Власник Вигадана', email: 'vlasnyk@example.test', active_flag: true },
  { id: PD_DISABLED, name: 'Вимкнений', email: 'vymknenyi@example.test', active_flag: false },
  { id: PD_CREATOR, name: 'Творець', email: 'tvorets@example.test', active_flag: true },
]

export const PIPELINES = [
  { id: PIPELINE_ALPI, name: 'Школа', order_nr: 1, is_deleted: false },
  { id: PIPELINE_FRANCH, name: 'Франч', order_nr: 2, is_deleted: false },
]

export const STAGES = [
  { id: 11, pipeline_id: PIPELINE_ALPI, name: 'Новий', order_nr: 1 },
  { id: 12, pipeline_id: PIPELINE_ALPI, name: 'Зустріч', order_nr: 2 },
  { id: 21, pipeline_id: PIPELINE_FRANCH, name: 'Новий', order_nr: 1 },
  { id: 22, pipeline_id: PIPELINE_FRANCH, name: 'Договір', order_nr: 2 },
]

export const ACTIVITY_TYPES = [
  { id: 1, key_string: 'call', name: 'Дзвінок', icon_key: 'call', active_flag: true, order_nr: 1 },
  {
    id: 2,
    key_string: 'meeting',
    name: 'Зустріч',
    icon_key: 'meeting',
    active_flag: true,
    order_nr: 2,
  },
]

export const PRODUCTS = [
  {
    id: 501,
    name: 'Курс',
    is_deleted: false,
    prices: [{ currency: 'UAH', price: 1000 }],
  },
]

/** Поля задач: важность — номером варианта, названия украинские; «Терміново» CRM не знает. */
export const TASK_FIELDS = [
  { field_code: 'subject', field_name: 'Тема', field_type: 'varchar', options: null },
  {
    field_code: 'priority',
    field_name: 'Пріоритет',
    field_type: 'enum',
    is_custom_field: false,
    options: [
      { id: 261, label: 'Низький' },
      { id: 262, label: 'Середній' },
      { id: 263, label: 'Високий' },
      { id: 264, label: 'Терміново' },
    ],
  },
]

export const DEAL_FIELDS = [
  {
    field_name: 'Місто',
    field_code: CITY_KEY,
    field_type: 'varchar',
    options: null,
    is_custom_field: true,
    ui_visibility: {},
    important_fields: { enabled: false },
  },
]

export const PERSON_FIELDS = [
  {
    field_name: 'Джерело',
    field_code: SOURCE_KEY,
    field_type: 'varchar',
    options: null,
    is_custom_field: true,
    ui_visibility: {},
    important_fields: { enabled: false },
  },
]

export const ORGANIZATIONS = Array.from({ length: 5 }, (_, i) => ({
  id: 801 + i,
  name: i === 0 ? 'ТОВ Вигадка' : `Організація ${801 + i}`,
  owner_id: PD_OWNER,
  address: null,
  add_time: T1,
  update_time: T2,
  is_deleted: false,
  custom_fields: {},
}))

/** Персона Pipedrive v2. */
export function person(id: number, extra: Record<string, unknown> = {}) {
  return {
    id,
    name: `Особа-Тест ${id}`,
    first_name: 'Особа-Тест',
    last_name: String(id),
    owner_id: PD_OWNER,
    org_id: id <= 905 ? 801 + (id - 901) : null,
    phones: id === 901 ? [{ value: '+380501112233', primary: true, label: 'work' }] : [],
    emails: id === 901 ? [{ value: 'osoba@example.test', primary: true, label: 'work' }] : [],
    add_time: T1,
    update_time: T2,
    is_deleted: false,
    custom_fields: id === 901 ? { [SOURCE_KEY]: 'Київ-Тест' } : {},
    ...extra,
  }
}

/** Персоны 901–930 (с 1 по 30 сделке — своя). */
export const PERSONS = Array.from({ length: 30 }, (_, i) => person(901 + i))

/** Сделка Pipedrive v2 №`n` (1…50): нечётные — ALPI, чётные — «Франч». */
export function deal(n: number, extra: Record<string, unknown> = {}) {
  const pipeline = n % 2 === 1 ? PIPELINE_ALPI : PIPELINE_FRANCH
  const status = n <= 30 ? 'open' : n <= 40 ? 'won' : 'lost'
  return {
    id: 1000 + n,
    title: n === 1 ? 'Угода клієнта' : `Угода ${n}`,
    owner_id: PD_OWNER,
    creator_user_id: PD_CREATOR,
    // Открытые 1…30 — у персон 901…930 по одной; закрытые — у тех же персон.
    person_id: 900 + (((n - 1) % 30) + 1),
    org_id: null,
    pipeline_id: pipeline,
    stage_id: pipeline === PIPELINE_ALPI ? (n % 4 === 1 ? 11 : 12) : n % 4 === 2 ? 21 : 22,
    value: n * 10,
    currency: n % 3 === 0 ? 'EUR' : 'UAH',
    status,
    is_deleted: false,
    is_archived: false,
    archive_time: null,
    add_time: T1,
    update_time: T2,
    stage_change_time: T1,
    won_time: status === 'won' ? T2 : null,
    lost_time: status === 'lost' ? T2 : null,
    close_time: status === 'open' ? null : T2,
    expected_close_date: null,
    lost_reason: status === 'lost' ? 'Дорого' : null,
    products_count: n <= 5 ? 1 : 0,
    // Участник один — основной контакт.
    participants_count: extra.person_id === null ? 0 : 1,
    custom_fields: n === 1 ? { [CITY_KEY]: 'Київ-Тест' } : {},
    ...extra,
  }
}

/** Ответ `/v1/deals/{id}/participants`: персоны — вложенными, как их отдаёт v1; удалённые — с признаком. */
export const participantItems = (persons: readonly number[], deleted: readonly number[] = []) =>
  persons.map((value, i) => ({
    id: 8001 + i,
    person_id: { value, name: `Особа ${value}`, active_flag: !deleted.includes(value) },
    active_flag: true,
    add_time: '2025-03-01 08:00:00',
  }))

export const DEALS = Array.from({ length: 50 }, (_, i) => deal(i + 1))

/** Строки товаров сделок 1…5. */
export const DEAL_PRODUCTS = Array.from({ length: 5 }, (_, i) => ({
  id: 7001 + i,
  deal_id: 1001 + i,
  product_id: 501,
  item_price: 1000,
  quantity: 1,
  discount: 0,
  discount_type: 'percentage',
  tax: 0,
  tax_method: 'none',
  comments: null,
  product_variation_id: null,
  is_enabled: true,
  add_time: T1,
  update_time: T2,
}))

/** Задачи 1…20 — по сделкам 1…20. */
export const ACTIVITIES = Array.from({ length: 20 }, (_, i) => ({
  id: 3001 + i,
  subject: `Задача ${i + 1}`,
  type: i % 2 === 0 ? 'call' : 'meeting',
  owner_id: PD_OWNER,
  creator_user_id: PD_CREATOR,
  deal_id: 1001 + i,
  lead_id: null,
  person_id: null,
  org_id: null,
  participants: [],
  due_date: '2025-03-10',
  due_time: null,
  duration: null,
  busy: true,
  done: false,
  marked_as_done_time: null,
  priority: null,
  note: null,
  is_deleted: false,
  add_time: T1,
  update_time: T3,
}))

/** Заметки: 1…10 — к сделкам, 11…15 — к персонам; одна несёт токен (проверка архива). */
export const NOTES = Array.from({ length: 15 }, (_, i) => ({
  id: 4001 + i,
  user_id: PD_OWNER,
  deal_id: i < 10 ? 1001 + i : null,
  person_id: i < 10 ? null : 901 + i,
  org_id: null,
  lead_id: null,
  content: i === 0 ? `<p>Таємна нотатка ${LOAD_TOKEN}</p>` : `<p>Нотатка ${i + 1}</p>`,
  add_time: '2025-03-01 08:00:00',
  update_time: '2025-05-03 10:45:00',
  active_flag: true,
  pinned_to_deal_flag: false,
}))

export interface FakeLoadOptions {
  /** Персоны, которых нет в списке, но которые отдаются по id (созданы во время выгрузки). */
  latePersons?: unknown[]
  /** Сделки сверх 50. */
  extraDeals?: unknown[]
  /** Сделки, которых нет в списке, но которые отдаются по id (созданы во время выгрузки). */
  lateDeals?: unknown[]
  /** Задачи и заметки сверх ACTIVITIES и NOTES. */
  extraActivities?: unknown[]
  extraNotes?: unknown[]
  /**
   * Участники сделки по её id; `participants_count` в сделке ставит тест. Нет здесь — один основной
   * контакт.
   */
  participants?: Record<number, readonly unknown[]>
  /** Путь, на который Pipedrive отвечает 500 (обрыв). */
  failPath?: string
  /**
   * Заметки — столько страниц `start`/`limit` по одной заметке, ни к чему не привязанной (вместо
   * NOTES): список длиннее предела страниц клиента по умолчанию.
   */
  notePages?: number
}

export interface FakeRequest {
  path: string
  query: URLSearchParams
}

/**
 * Поддельный Pipedrive: v2 — списки курсором (сделки — двумя страницами), v1 — `start`/`limit`
 * одной страницей; одна запись v2 — по id.
 */
export function fakeLoadPipedrive(options: FakeLoadOptions = {}) {
  const requests: FakeRequest[] = []
  const deals = [...DEALS, ...(options.extraDeals ?? [])]
  const persons = PERSONS
  const byId: Record<string, unknown[]> = {
    persons: [...persons, ...(options.latePersons ?? [])],
    organizations: ORGANIZATIONS,
    deals: [...deals, ...(options.lateDeals ?? [])],
  }
  const activities = [...ACTIVITIES, ...(options.extraActivities ?? [])]
  const notes = [...NOTES, ...(options.extraNotes ?? [])]
  const fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input))
    const path = url.pathname
    requests.push({ path, query: url.searchParams })
    const ok = (data: unknown, additional: unknown = null) =>
      new Response(JSON.stringify({ success: true, data, additional_data: additional }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    if (options.failPath && path === options.failPath) {
      return new Response('{}', { status: 500 })
    }
    const cursorList = (items: unknown[]) => ok(items, { next_cursor: null })
    const v1List = (items: unknown[]) =>
      ok(items, { pagination: { more_items_in_collection: false } })
    if (path === '/api/v2/deals') {
      const half = Math.ceil(deals.length / 2)
      return url.searchParams.get('cursor') === 'deals-2'
        ? ok(deals.slice(half), { next_cursor: null })
        : ok(deals.slice(0, half), { next_cursor: 'deals-2' })
    }
    if (path === '/api/v2/deals/products') {
      const ids = (url.searchParams.get('deal_ids') ?? '').split(',').map(Number)
      return cursorList(DEAL_PRODUCTS.filter((item) => ids.includes(item.deal_id)))
    }
    const participants = /^\/v1\/deals\/(\d+)\/participants$/.exec(path)
    if (participants) {
      const id = Number(participants[1])
      const found = byId.deals?.find((r) => (r as { id: number }).id === id) as
        | { person_id: number | null }
        | undefined
      if (!found) return new Response('{}', { status: 404 })
      const main = found.person_id === null ? [] : [found.person_id]
      return v1List([...(options.participants?.[id] ?? participantItems(main))])
    }
    const one = /^\/api\/v2\/(persons|organizations|deals)\/(\d+)$/.exec(path)
    if (one) {
      const found = byId[one[1] ?? '']?.find((r) => (r as { id: number }).id === Number(one[2]))
      return found ? ok(found) : new Response('{}', { status: 404 })
    }
    const notePage = (pages: number) => {
      const start = Number(url.searchParams.get('start') ?? 0)
      const note = { ...NOTES[1], id: 6001 + start, deal_id: null, person_id: null }
      return ok([note], {
        pagination: { more_items_in_collection: start + 1 < pages, next_start: start + 1 },
      })
    }
    const lists: Record<string, () => Response> = {
      '/v1/users': () => ok(USERS),
      '/v1/activityTypes': () => ok(ACTIVITY_TYPES),
      '/v1/notes': () => {
        // Изменённые с начала загрузки (withReturned, entities.ts): все заметки давние.
        if (url.searchParams.has('updated_since')) return v1List([])
        return options.notePages ? notePage(options.notePages) : v1List(notes)
      },
      '/v1/leads': () => v1List([]),
      '/v1/leads/archived': () => v1List([]),
      '/api/v2/pipelines': () => cursorList(PIPELINES),
      '/api/v2/stages': () => cursorList(STAGES),
      '/api/v2/products': () => cursorList(PRODUCTS),
      '/api/v2/dealFields': () => cursorList(DEAL_FIELDS),
      '/api/v2/personFields': () => cursorList(PERSON_FIELDS),
      '/api/v2/organizationFields': () => cursorList([]),
      '/api/v2/activityFields': () => cursorList(TASK_FIELDS),
      '/api/v2/organizations': () => cursorList(ORGANIZATIONS),
      '/api/v2/persons': () => cursorList(persons),
      '/api/v2/deals/archived': () => cursorList([]),
      '/api/v2/activities': () => cursorList(activities),
    }
    const list = lists[path]
    return list ? list() : new Response('{}', { status: 404 })
  }) as typeof globalThis.fetch
  return { fetch, requests }
}
