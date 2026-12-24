import { REGISTRATION_MARKS } from '@alpi/shared'
import { z } from '@hono/zod-openapi'
import { encodePageCursor } from '../filters/page.ts'
import { requirePermission } from '../middleware/permissions.ts'
import {
  IdSchema,
  IsoTimeSchema,
  jsonContent,
  keyRoute,
  PageQuerySchema,
  pageSchema,
  pathParams,
} from '../openapi/openapi.ts'

// Регистрации, открытые ключу API (тикет crm-intake/09), в описании OpenAPI: одна регистрация и
// регистрации сделки и контакта, новые сверху. Те же маршруты обслуживают карточки apps/web.
// Схема ответа — та же, по которой тест сверяет настоящий ответ (registrations.test.ts).
// Примеры — только выдуманные данные.

const EXAMPLE_IDS = {
  registration: '7a2c9e4b-1d6f-4b8a-9c3e-5f0d2a7b8c14',
  source: '4e1b8c7a-9d3f-4a2e-8b6c-1f7d0e9a3b52',
  contact: '2e7c9a4b-5f1d-4c8e-a3b6-8d0f1e2c7a95',
  deal: '3f6b2c1e-8a4d-4e7f-9b21-5c0d7e9a1b42',
} as const

/** Сортировка выдачи за период (часть курсора): в порядке прихода. */
export const PERIOD_SORT = 'createdAt:asc'

/** Предел периода выдачи с охватом чтения сделок уже «все», сутки по 24 часа. */
export const SCOPED_PERIOD_DAYS = 31

const text = (description: string) => z.string().nullable().openapi({ description })

/** Просмотр вебинара (тикет crm-intake/08): последние присланные значения. */
export const RegistrationViewSchema = z
  .strictObject({
    startedAt: IsoTimeSchema.nullable().openapi({ description: 'Начал смотреть' }),
    finishedAt: IsoTimeSchema.nullable().openapi({ description: 'Вышел' }),
    minutes: z.number().int().nullable().openapi({ description: 'Минут просмотрено' }),
    extra: z.record(z.string(), z.unknown()).nullable().openapi({
      description:
        'Остальные ключи просмотра, как прислала платформа; null и у контакта в корзине или вне охвата чтения контактов',
    }),
    updatedAt: IsoTimeSchema.openapi({ description: 'Когда просмотр обновлён последний раз' }),
  })
  .openapi('RegistrationView')

export const RegistrationSchema = z
  .strictObject({
    id: IdSchema,
    sourceId: IdSchema.openapi({ description: 'Источник регистраций' }),
    sourceName: z.string().openapi({ description: 'Название источника' }),
    contactId: IdSchema,
    dealId: IdSchema.nullable().openapi({
      description: 'null — сделку удалили окончательно, регистрация осталась у контакта',
    }),
    dealTitle: z.string().nullable().openapi({ description: 'Название сделки' }),
    eventId: z.string().openapi({ description: 'id события у источника' }),
    createdAt: IsoTimeSchema.openapi({ description: 'Когда регистрация пришла в CRM' }),
    registeredAt: IsoTimeSchema.nullable().openapi({
      description: 'Время регистрации, как прислал источник',
    }),
    name: text('Имя из формы; null и у контакта в корзине или вне охвата чтения контактов роли'),
    phone: text(
      'Телефон в E.164; null — не прислан, международного вида у него нет (как прислан — в `phoneRaw`), контакт в корзине или вне охвата',
    ),
    phoneRaw: text(
      'Телефон, как прислал источник (до 2000 символов, без пробелов по краям); заполнен и тогда, когда номер разобран в `phone`. null — не прислан, пустой, прислан объектом или списком (тогда он в `extra`), контакт в корзине или вне охвата, у роли нет права «контакты: смотреть»',
    ),
    dialCode: text('Код страны из формы'),
    email: text('Email из формы; null и у контакта в корзине или вне охвата'),
    form: text('Форма'),
    webinar: text('Вебинар'),
    planName: text('Тариф'),
    pageUrl: text('Адрес страницы формы; null и у контакта в корзине или вне охвата'),
    referrer: text('referrer; null и у контакта в корзине или вне охвата'),
    utmSource: text('utm_source'),
    utmMedium: text('utm_medium'),
    utmCampaign: text('utm_campaign'),
    utmTerm: text('utm_term'),
    utmContent: text('utm_content'),
    adId: text('ad_id'),
    gclid: text('gclid'),
    gbraid: text('gbraid'),
    wbraid: text('wbraid'),
    fbclid: text('fbclid'),
    fbp: text('fbp'),
    fbc: text('fbc'),
    userAgent: text('user_agent'),
    extra: z.record(z.string(), z.unknown()).openapi({
      description:
        'Остальные ключи тела, как прислал источник; пустой объект у контакта в корзине или вне охвата чтения контактов',
    }),
    warnings: z.array(z.enum(REGISTRATION_MARKS)).openapi({
      description:
        'Что проверить: PHONE_INVALID — номер неполный, без кода страны, с добавочным или без цифр (как прислан — в `phoneRaw`); PHONE_SHARED — такой номер сейчас есть у нескольких контактов; CONTACT_KEYS_MISSING — в регистрации нет ни номера, ни верного email. Пустой список — проверять нечего, контакт в корзине или вне охвата',
    }),
    view: RegistrationViewSchema.nullable().openapi({
      description: 'Просмотр вебинара; null — данных о просмотре нет',
    }),
  })
  .openapi('Registration')

const REGISTRATION_EXAMPLE = {
  id: EXAMPLE_IDS.registration,
  sourceId: EXAMPLE_IDS.source,
  sourceName: 'Лендінг курсу',
  contactId: EXAMPLE_IDS.contact,
  dealId: EXAMPLE_IDS.deal,
  dealTitle: 'Курс «Англійська B1» — Тестова Олена',
  eventId: 'evt-1029',
  createdAt: '2026-11-04T10:20:00.000Z',
  registeredAt: '2026-11-04T10:19:58.000Z',
  name: 'Олена Тестова',
  phone: '+380670000001',
  phoneRaw: '067 000 00 01',
  dialCode: '+380',
  email: 'olena.testova@example.test',
  form: 'Форма на головній',
  webinar: 'Вебінар 12 листопада',
  planName: 'Базовий',
  pageUrl: 'https://example.test/course',
  referrer: 'https://www.google.com/',
  utmSource: 'facebook',
  utmMedium: 'cpc',
  utmCampaign: 'autumn',
  utmTerm: null,
  utmContent: null,
  adId: null,
  gclid: null,
  gbraid: null,
  wbraid: null,
  fbclid: null,
  fbp: null,
  fbc: null,
  userAgent: 'Mozilla/5.0',
  extra: { city: 'Київ' },
  warnings: [],
  view: null,
}

const view = requirePermission('deals', 'view')

/** Когда персональные данные регистрации пусты (registrations.ts, visibleContacts). */
const PERSONAL_DATA_RULE =
  'Имя, телефон (и `phoneRaw`, `dialCode`), email, адрес страницы, referrer и `view.extra` — null, а `extra` и `warnings` — пустые, если контакт в корзине (при любом охвате, пока его не восстановят), вне охвата чтения контактов или у роли нет права «контакты: смотреть».'

const pageResponse = {
  200: {
    description: 'Страница регистраций, новые сверху',
    content: jsonContent(pageSchema(RegistrationSchema), {
      data: [REGISTRATION_EXAMPLE],
      next_cursor: null,
    }),
  },
}

/**
 * Момент ISO 8601 с поясом (`Z` или `±HH:MM`). Год по UTC — 1–9999: другой `timestamptz` не
 * примет, и запрос упал бы с 500. Пояса дальше ±15:59 он тоже не примет, поэтому в запрос идёт
 * момент, приведённый к UTC (selectPeriod).
 */
const MomentSchema = z.iso.datetime({ offset: true }).refine((value) => {
  const year = new Date(value).getUTCFullYear()
  return year >= 1 && year <= 9999
})

/** Курсор из описания: порядок выдачи — часть курсора, пример списков «новые сверху» дал бы 400. */
const PERIOD_CURSOR_EXAMPLE = encodePageCursor(PERIOD_SORT, {
  v: '2026-11-04T10:20:00.000000Z',
  id: EXAMPLE_IDS.registration,
})

/** Параметры списка за период: `[from, to)` по времени прихода, источник, курсор. */
const RegistrationListQuerySchema = PageQuerySchema.extend({
  from: MomentSchema.optional().openapi({
    description:
      'Начало периода (включительно) по времени прихода в CRM (`createdAt`), до миллисекунд; обязательно с охватом чтения сделок уже «все»',
    example: '2026-11-04T00:00:00Z',
  }),
  to: MomentSchema.optional().openapi({
    description: 'Конец периода (не включается); позже `from`; без него — текущий момент',
    example: '2026-11-05T00:00:00Z',
  }),
  source: IdSchema.optional().openapi({
    description: 'Источник регистраций (`sourceId`)',
    example: EXAMPLE_IDS.source,
  }),
  cursor: PageQuerySchema.shape.cursor.openapi({ example: PERIOD_CURSOR_EXAMPLE }),
}).refine(
  ({ from, to }) => from === undefined || to === undefined || !(Date.parse(from) >= Date.parse(to)),
  { path: ['from'] },
)

export type RegistrationListQuery = z.infer<typeof RegistrationListQuerySchema>

export const listRegistrationsRoute = keyRoute({
  method: 'get',
  path: '/registrations',
  tags: ['Регистрации'],
  summary: 'Регистрации за период',
  description: `Регистрации, пришедшие в CRM в промежутке \`[from, to)\`, в порядке прихода (\`createdAt\`, затем \`id\`); курсорная выдача, новые обычно встают в конец. Видны регистрации сделок в охвате чтения роли, без сделки — только с охватом «все». ${PERSONAL_DATA_RULE}\n\nПредел периода: с охватом чтения сделок «свои» или «команда» \`from\` обязателен, а от \`from\` до \`to\` — не больше ${SCOPED_PERIOD_DAYS} × 24 часов, на следующих страницах тоже; иначе \`400 INVALID_INPUT\` с \`details.path: "from"\`. Без \`to\` период считается до текущего момента и растёт, пока вы листаете: на длинной выгрузке у предела следующая страница ответит \`400\`, поэтому задавайте \`to\`. Более долгий срок выгружайте кусками: \`from\` следующего равен \`to\` предыдущего. С охватом «все» период любой.\n\nНа последней странице \`next_cursor\` — null. Чтобы снизить риск пропуска, следующую выгрузку начинайте с \`from\` на 10 минут раньше последнего полученного \`createdAt\` и отбрасывайте повторы по \`id\`: регистрация видна после конца приёма и может встать раньше уже полученных.`,
  middleware: [view],
  request: { query: RegistrationListQuerySchema },
  responses: {
    200: { ...pageResponse[200], description: 'Страница регистраций в порядке прихода' },
  },
})

export const getRegistrationRoute = keyRoute({
  method: 'get',
  path: '/registrations/{id}',
  tags: ['Регистрации'],
  summary: 'Регистрация',
  description: `Регистрация видна тому, кто видит её сделку (право «сделки: смотреть» и охват чтения); иначе 404, как несуществующая. Регистрация без сделки (сделку удалили окончательно) видна только с охватом «все». ${PERSONAL_DATA_RULE}`,
  middleware: [view],
  request: { params: pathParams({ id: EXAMPLE_IDS.registration }) },
  responses: {
    200: {
      description: 'Регистрация',
      content: jsonContent(RegistrationSchema, REGISTRATION_EXAMPLE),
    },
  },
})

export const dealRegistrationsRoute = keyRoute({
  method: 'get',
  path: '/deals/{id}/registrations',
  tags: ['Регистрации'],
  summary: 'Регистрации сделки',
  description: `Новые сверху; курсорная выдача. Сделка вне охвата чтения или слитая с другой — 404: регистрации слитой сделки — у оставшейся. ${PERSONAL_DATA_RULE}`,
  middleware: [view],
  request: { params: pathParams({ id: EXAMPLE_IDS.deal }), query: PageQuerySchema },
  responses: pageResponse,
})

export const contactRegistrationsRoute = keyRoute({
  method: 'get',
  path: '/contacts/{id}/registrations',
  tags: ['Регистрации'],
  summary: 'Регистрации контакта',
  description:
    'Регистрации по всем сделкам контакта, видимым роли; новые сверху; курсорная выдача. Нужны права «контакты: смотреть» и «сделки: смотреть»; контакт в корзине или вне охвата чтения — 404.',
  middleware: [requirePermission('contacts', 'view'), view],
  request: { params: pathParams({ id: EXAMPLE_IDS.contact }), query: PageQuerySchema },
  responses: pageResponse,
})
