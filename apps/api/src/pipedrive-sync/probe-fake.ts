// Поддельный Pipedrive для тестов пробного прогона (тикет crm-pipedrive-sync/05): выдуманные
// пользователи, воронки, поля, сделки, контакты, заметки и файлы. Сеть не ходит: `fetch`
// подменён. В данных нарочно есть имена, телефоны, email, названия сделок и организаций — тесты
// проверяют, что ни одно из них не попало в отчёт и вывод.

export const FAKE_TOKEN = 'vygadanyi-probe-token-0123456789abcdef'

/** Персональные данные поддельного Pipedrive: в отчёте и выводе их быть не должно. */
export const FAKE_PERSONAL = [
  'Вигадана Менеджерка',
  'menedzherka@example.com',
  'Колишній Менеджер',
  'Угода Тараса Шевчука',
  'Друга угода Тараса',
  'Угода без контакту',
  'Угода Лесі',
  'Тарас Шевчук',
  'Тарасом',
  'taras@example.com',
  '+380501112233',
  'Леся Українка',
  'lesya@example.com',
  '+380671234567',
  'Іван Франко',
  'ТОВ Ромашка-Вигадка',
  'Дзвінок Тарасу',
  'Лід Ольги',
  'pasport-tarasa.pdf',
  'taras-shevchuk',
  'IMG_2024',
  'Дорого',
  'Київ',
]

const key = (letter: string) => letter.repeat(40)
export const FIELD_KEYS = {
  package: key('a'),
  services: key('b'),
  bookingDate: key('c'),
  afterBooking: key('d'),
  paymentPage: key('e'),
  wfp: key('f'),
  city: key('0'),
  personPhone: key('1'),
  orgType: key('2'),
  taskLanguage: key('3'),
} as const

const USERS = [
  { id: 1, name: 'Вигадана Менеджерка', email: 'menedzherka@example.com', active_flag: true },
  { id: 2, name: 'Колишній Менеджер', email: 'old@example.com', active_flag: false },
]

const PIPELINES = [
  { id: 1, name: 'ALPI продажі' },
  { id: 2, name: 'Франч воронка' },
]

const STAGES = [
  { id: 11, name: 'Новий', pipeline_id: 1 },
  { id: 12, name: 'Оплата', pipeline_id: 1 },
  { id: 21, name: 'Перший дзвінок', pipeline_id: 2 },
]

const DEAL_FIELDS = [
  { field_code: 'title', field_name: 'Назва', field_type: 'varchar', is_custom_field: false },
  {
    field_code: FIELD_KEYS.package,
    field_name: 'Пакет',
    field_type: 'enum',
    is_custom_field: true,
    options: [
      { id: 101, label: 'Базовий' },
      { id: 102, label: 'Преміум' },
      { id: 103, label: 'VIP' },
    ],
  },
  {
    field_code: FIELD_KEYS.services,
    field_name: 'Пакет послуг',
    field_type: 'set',
    is_custom_field: true,
    options: [{ id: 201, label: 'Супровід' }],
  },
  {
    field_code: FIELD_KEYS.bookingDate,
    field_name: 'Дата брони',
    field_type: 'date',
    is_custom_field: true,
  },
  {
    field_code: FIELD_KEYS.afterBooking,
    field_name: 'Після броні',
    field_type: 'enum',
    is_custom_field: true,
    options: [{ id: 301, label: 'Так' }],
  },
  {
    field_code: FIELD_KEYS.paymentPage,
    field_name: 'Страница оплаты',
    field_type: 'varchar',
    is_custom_field: true,
  },
  {
    field_code: FIELD_KEYS.wfp,
    field_name: 'Сделка WFP',
    field_type: 'varchar',
    is_custom_field: true,
  },
  {
    field_code: FIELD_KEYS.city,
    field_name: 'Місто клієнта',
    field_type: 'varchar',
    is_custom_field: true,
  },
]

const PERSON_FIELDS = [
  { field_code: 'name', field_name: 'Імʼя', field_type: 'varchar', is_custom_field: false },
  {
    field_code: FIELD_KEYS.personPhone,
    field_name: 'Другий телефон',
    field_type: 'phone',
    is_custom_field: true,
  },
]

const ORG_FIELDS = [
  {
    field_code: FIELD_KEYS.orgType,
    field_name: 'Тип франшизи',
    field_type: 'enum',
    is_custom_field: true,
    options: [{ id: 401, label: 'Місто' }],
  },
]

const TASK_FIELDS = [
  { field_code: 'subject', field_name: 'Тема розмови', field_type: 'varchar', options: null },
  {
    field_code: 'outcome',
    field_name: 'Результат',
    field_type: 'enum',
    is_custom_field: false,
    options: [
      { id: 101, label: 'Відповів' },
      { id: 102, label: 'Не відповів' },
    ],
  },
  {
    field_code: 'priority',
    field_name: 'Пріоритет',
    field_type: 'enum',
    is_custom_field: false,
    options: [
      { id: 262, label: 'Середній' },
      { id: 263, label: 'Високий' },
      { id: 264, label: 'Терміново' },
    ],
  },
  {
    field_code: FIELD_KEYS.taskLanguage,
    field_name: 'Мова розмови',
    field_type: 'enum',
    is_custom_field: true,
    options: [
      { id: 501, label: 'Українська' },
      { id: 502, label: 'Польська' },
    ],
  },
]

const PRODUCTS = [
  { id: 501, name: 'Базовий' },
  { id: 502, name: 'Преміум' },
  { id: 503, name: 'Бронь' },
]

const deal = (fields: Record<string, unknown>) => ({
  lost_reason: null,
  is_deleted: false,
  is_archived: false,
  owner_id: 1,
  org_id: null,
  products_count: 0,
  participants_count: 1,
  followers_count: 1,
  label_ids: [],
  custom_fields: {},
  ...fields,
})

/** Метки 1…`count` и ещё раз первая: повтор — не метка. */
const labels = (count: number) => [...Array.from({ length: count }, (_, i) => i + 1), 1]

/** Первая страница списка сделок (дальше — курсор `page-2`). */
const DEALS_PAGE_1 = [
  deal({
    id: 1001,
    title: 'Угода Тараса Шевчука',
    person_id: 9001,
    org_id: 8001,
    pipeline_id: 1,
    stage_id: 11,
    status: 'open',
    currency: 'UAH',
    add_time: '2019-03-01T10:00:00Z',
    products_count: 1,
    participants_count: 2,
    followers_count: 2,
    label_ids: labels(101),
    custom_fields: {
      [FIELD_KEYS.package]: 101,
      [FIELD_KEYS.bookingDate]: '2026-11-01',
      [FIELD_KEYS.city]: 'Київ',
    },
  }),
  deal({
    id: 1002,
    title: 'Друга угода Тараса',
    person_id: 9001,
    pipeline_id: 1,
    stage_id: 12,
    status: 'open',
    currency: 'EUR',
    add_time: '2021-06-01T10:00:00Z',
    products_count: 1,
    label_ids: labels(100),
    custom_fields: { [FIELD_KEYS.package]: 102, [FIELD_KEYS.city]: '' },
  }),
  deal({
    id: 1003,
    title: 'Угода без контакту',
    person_id: null,
    pipeline_id: 2,
    stage_id: 21,
    status: 'open',
    currency: 'USD',
    owner_id: 777,
    products_count: 5,
    add_time: '2023-01-15T10:00:00Z',
  }),
]

const DEALS_PAGE_2 = [
  deal({
    id: 1004,
    title: 'Угода Лесі',
    person_id: 9002,
    pipeline_id: 1,
    stage_id: 12,
    status: 'lost',
    lost_reason: '',
    currency: 'PLN',
    owner_id: 2,
    add_time: '2024-02-01T10:00:00Z',
    custom_fields: { [FIELD_KEYS.services]: [201] },
  }),
  deal({
    id: 1005,
    title: 'Угода Лесі',
    person_id: 9002,
    pipeline_id: 2,
    stage_id: 21,
    status: 'won',
    currency: 'UAH',
    products_count: 1,
    add_time: '2025-05-01T10:00:00Z',
    custom_fields: { [FIELD_KEYS.wfp]: 'WFP-1' },
  }),
  deal({
    id: 1006,
    title: 'Угода Лесі',
    person_id: 9002,
    pipeline_id: 1,
    stage_id: 11,
    status: 'deleted',
    is_deleted: true,
    currency: 'EUR',
    products_count: 1,
    label_ids: labels(30),
    add_time: '2026-01-01T10:00:00Z',
  }),
]

const ARCHIVED_DEALS = [
  deal({
    id: 1007,
    title: 'Угода Лесі',
    person_id: 9003,
    pipeline_id: 2,
    stage_id: 21,
    status: 'lost',
    lost_reason: 'Дорого',
    currency: 'UAH',
    is_archived: true,
    add_time: '2020-07-01T10:00:00Z',
  }),
  // Единственная открытая сделка контакта в воронке — не пара.
  deal({
    id: 1008,
    title: 'Угода Лесі',
    person_id: 9002,
    pipeline_id: 2,
    stage_id: 21,
    status: 'open',
    currency: 'UAH',
    is_archived: true,
    add_time: '2020-08-01T10:00:00Z',
  }),
]

const line = (id: number, dealId: number, fields: Record<string, unknown>) => ({
  id,
  deal_id: dealId,
  product_id: 501,
  name: 'Базовий',
  quantity: 1,
  tax: 0,
  tax_method: 'none',
  discount: 0,
  discount_type: 'amount',
  ...fields,
})

const DEAL_PRODUCTS = [
  // Скидка на всю строку и на единицу: 3 × 100 и скидка 10.
  line(1, 1001, { quantity: 3, item_price: 100, discount: 10, sum: 290 }),
  line(2, 1002, { quantity: 3, item_price: 100, discount: 10, sum: 270 }),
  // Количество 1 — сходится с обоими; ни с одним; без `sum`; процентом; отрицательная цена.
  line(3, 1003, { item_price: 50, discount: 5, sum: 45 }),
  line(4, 1003, { quantity: 2, item_price: 50, discount: 5, sum: 77, tax: 20 }),
  line(5, 1003, { quantity: 2, item_price: 50, discount: 5 }),
  line(6, 1003, { item_price: 50, discount: 10, discount_type: 'percentage', sum: 45 }),
  line(7, 1003, { item_price: -20, sum: -20 }),
  // Налог 20 % сверх цены вошёл в `sum`: (2 × 100 − 10) × 1,2.
  line(8, 1005, {
    quantity: 2,
    item_price: 100,
    discount: 10,
    sum: 228,
    tax: 20,
    tax_method: 'exclusive',
  }),
  // Товар удалённой сделки: загрузка её не переносит.
  line(9, 1006, { quantity: 2, item_price: -100, discount: 10, sum: 190 }),
]

const PERSONS = [
  {
    id: 9001,
    name: 'Тарас Шевчук',
    owner_id: 1,
    emails: [{ value: 'taras@example.com' }],
    phones: [{ value: '+380501112233' }],
    custom_fields: { [FIELD_KEYS.personPhone]: '+380501112233' },
  },
  {
    id: 9002,
    name: 'Леся Українка',
    owner_id: 2,
    emails: [{ value: 'lesya@example.com' }],
    phones: [{ value: '+380671234567' }],
    custom_fields: {},
  },
  { id: 9003, name: 'Іван Франко', owner_id: 555, is_deleted: true, custom_fields: {} },
]

const ORGANIZATIONS = [
  {
    id: 8001,
    name: 'ТОВ Ромашка-Вигадка',
    owner_id: 1,
    custom_fields: { [FIELD_KEYS.orgType]: 401 },
  },
]

const activity = (
  id: number,
  done: boolean,
  outcome: unknown,
  priority: unknown,
  language: unknown,
) => ({
  id,
  subject: 'Дзвінок Тарасу',
  done,
  outcome,
  priority,
  custom_fields: { [FIELD_KEYS.taskLanguage]: language },
})

const ACTIVITIES = [
  // Важность «Терміново» CRM не знает.
  activity(1, true, 101, 264, 501),
  // Варианта 999 в справочнике нет, а вместо важности и языка — свободный текст с именем.
  activity(2, true, 999, 'Тарас Шевчук', 'Тарас Шевчук'),
  // Важность словом загрузка понимает.
  activity(3, false, null, 'High', null),
  { ...activity(4, true, 102, 264, 502), is_deleted: true },
]

const LEADS = [
  { id: 'a1', title: 'Лід Ольги' },
  { id: 'a2', title: 'Лід Ольги' },
]
const ARCHIVED_LEADS = [{ id: 'a3', title: 'Лід Ольги' }]

const FILES = [
  { id: 7001, file_name: 'pasport-tarasa.pdf', file_size: 1000, note_id: 6001, inline_flag: true },
  { id: 7002, file_name: 'pasport-tarasa.pdf', file_size: 2048, deal_id: 1001 },
]

const NOTES = [
  {
    id: 6001,
    content:
      '<p>Розмова з Тарасом</p><img src="https://alpicompany.pipedrive.com/api/v1/files/7001/download">',
  },
  {
    id: 6002,
    content: '<img alt="x" src="https://cdn.example.org/photos/taras-shevchuk/IMG_2024.png?sig=1">',
  },
  { id: 6003, content: 'Просто текст, тел. +380671234567, taras@example.com' },
  { id: 6004, content: "<IMG SRC='data:image/png;base64,AAAA'>" },
]

/** Записи changelog сделки: смена этапа, статуса и пользовательского поля — со значениями. */
function changelog(id: number) {
  const year = 2018 + (id % 10)
  return [
    {
      field_key: 'stage_id',
      old_value: '11',
      new_value: '12',
      time: `${year}-03-02 10:00:00`,
      actor_user_id: 1,
    },
    { field_key: 'status', old_value: 'open', new_value: 'won', time: `${year}-04-01 10:00:00` },
    {
      field_key: FIELD_KEYS.city,
      old_value: 'Київ',
      new_value: 'Тарас Шевчук',
      time: `${year}-05-01 10:00:00`,
    },
  ]
}

export interface FakeRequest {
  method: string | undefined
  url: URL
}

/**
 * Поддельный Pipedrive: v2 — списки курсором, v1 — `start`/`limit`. На каждый ответ — заголовки
 * лимита; дневной остаток уменьшается на 10 за запрос.
 */
export function fakePipedrive() {
  const requests: FakeRequest[] = []
  let dailyLeft = 270_000
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    requests.push({ method: init?.method, url })
    dailyLeft -= 10
    const headers = {
      'content-type': 'application/json',
      'x-ratelimit-limit': '80',
      'x-ratelimit-remaining': '79',
      'x-ratelimit-reset': '2',
      'x-daily-requests-left': String(dailyLeft),
      'x-request-id': 'zzz',
    }
    const ok = (data: unknown, additional: unknown = null) =>
      new Response(JSON.stringify({ success: true, data, additional_data: additional }), {
        status: 200,
        headers,
      })
    const path = url.pathname
    const routes: Record<string, unknown[]> = {
      '/v1/users': USERS,
      '/api/v2/pipelines': PIPELINES,
      '/api/v2/stages': STAGES,
      '/api/v2/dealFields': DEAL_FIELDS,
      '/api/v2/personFields': PERSON_FIELDS,
      '/api/v2/organizationFields': ORG_FIELDS,
      '/api/v2/activityFields': TASK_FIELDS,
      '/api/v2/products': PRODUCTS,
      '/api/v2/deals/archived': ARCHIVED_DEALS,
      '/api/v2/persons': PERSONS,
      '/api/v2/organizations': ORGANIZATIONS,
      '/api/v2/activities': ACTIVITIES,
      '/v1/leads': LEADS,
      '/v1/leads/archived': ARCHIVED_LEADS,
      '/v1/files': FILES,
      '/v1/notes': NOTES,
    }
    if (path === '/api/v2/deals') {
      return url.searchParams.get('cursor') === 'page-2'
        ? ok(DEALS_PAGE_2, { next_cursor: null })
        : ok(DEALS_PAGE_1, { next_cursor: 'page-2' })
    }
    if (path === '/api/v2/deals/products') {
      const ids = (url.searchParams.get('deal_ids') ?? '').split(',').map(Number)
      return ok(DEAL_PRODUCTS.filter((item) => ids.includes(item.deal_id)))
    }
    const changes = /^\/v1\/deals\/(\d+)\/changelog$/.exec(path)
    if (changes) return ok(changelog(Number(changes[1])), { next_cursor: null })
    const list = routes[path]
    if (list) return ok(list, { pagination: { more_items_in_collection: false } })
    return new Response(JSON.stringify({ success: false }), { status: 404, headers })
  }) as typeof globalThis.fetch
  return { fetch, requests }
}
