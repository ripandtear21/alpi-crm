import {
  INTAKE_RATE_LIMIT,
  MAX_EVENT_ID_LENGTH,
  MAX_REGISTRATION_TEXT_LENGTH,
  MAX_VIEW_MINUTES,
  PROBLEM_CONTENT_TYPE,
  type REGISTRATION_TEXT_FIELDS,
} from '@alpi/shared'

// Раздел `/api/intake` описания API (тикет crm-intake/06): приём регистраций по ключу
// источника. Маршруты /intake живут вне приложения /v1 (app.ts, до проверки ключа API и
// сессии), поэтому описываются здесь вручную и подмешиваются в /api/v1/openapi.json, как раздел
// webhooks (openapi/events.ts). У пути — свой сервер `/api`: остальной документ — на `/api/v1`.

/** Схема безопасности ключа источника в components.securitySchemes. */
export const INTAKE_SECURITY = 'intakeSourceKey'

const PROBLEM_REF = { $ref: '#/components/schemas/Problem' }
const problemContent = { [PROBLEM_CONTENT_TYPE]: { schema: PROBLEM_REF } }

const TEXT = { type: 'string', maxLength: MAX_REGISTRATION_TEXT_LENGTH } as const

/** Описание полей тела, кроме event_id, phone, email, registered_at и owner_email. */
const TEXT_DESCRIPTIONS: Record<keyof typeof REGISTRATION_TEXT_FIELDS, string> = {
  name: 'Имя целиком — в имя контакта',
  dial_code: 'Код страны: номер без «+» получает его',
  form: 'Форма: идёт в название новой сделки «<имя> · <форма>»; без имени — «Без імені · <форма>», телефон и email в название не попадают',
  webinar: 'Вебинар',
  plan_name: 'Тариф (planName)',
  page_url: 'Адрес страницы',
  referrer: 'Referrer',
  utm_source: 'utm_source',
  utm_medium: 'utm_medium',
  utm_campaign: 'utm_campaign',
  utm_term: 'utm_term',
  utm_content: 'utm_content',
  ad_id: 'id объявления',
  gclid: 'gclid',
  gbraid: 'gbraid',
  wbraid: 'wbraid',
  fbclid: 'fbclid',
  fbp: 'fbp',
  fbc: 'fbc',
  user_agent: 'User-Agent посетителя',
}

const REGISTRATION_BODY = {
  type: 'object',
  description:
    'Регистрация. Любые другие ключи верхнего уровня сохраняются в `extra` регистрации как есть. Строки длиннее 2000 символов обрезаются. Деньги для полей сделки шлите с валютой («1500 UAH»): без неё берётся валюта, выбранная у источника, а если у своего поля её не выбрали или она в архиве, сумма не записывается (DEAL_FIELDS_SKIPPED), причина видна в журнале источника.',
  required: ['event_id'],
  properties: {
    event_id: {
      type: 'string',
      minLength: 1,
      maxLength: MAX_EVENT_ID_LENGTH,
      description:
        'id события у источника: уникален в пределах источника и хранится вечно. Повтор — 200 с теми же id, ничего не создаётся',
    },
    phone: {
      type: 'string',
      description:
        'Телефон в любой записи: контакту он пишется как прислан, страна не угадывается; с `dial_code` номер без «+» становится международным. Без цифр или длиннее 100 знаков — остаётся только в регистрации. Телефон (от 9 цифр) главнее email при поиске контакта. Можно не присылать ни телефона, ни email',
    },
    email: { type: 'string', description: 'Email' },
    ...Object.fromEntries(
      Object.entries(TEXT_DESCRIPTIONS).map(([key, description]) => [
        key,
        { ...TEXT, description },
      ]),
    ),
    registered_at: {
      type: 'string',
      format: 'date-time',
      description: 'Время регистрации у источника (ISO 8601)',
    },
    owner_email: {
      type: 'string',
      description:
        'Email пользователя CRM — ответственный новой сделки. Не участник проекта или отключён — сделка без ответственного и предупреждение OWNER_NOT_FOUND; существующей сделке ответственный не меняется',
    },
    language: {
      type: 'string',
      description:
        'Язык общения контакта: код или название из справочника проекта (`GET /v1/contact-languages`), регистр не важен. Ставится новому контакту и тому, у кого язык не указан. Нет в справочнике или в архиве — язык остаётся как был и предупреждение LANGUAGE_UNKNOWN; справочник от заявок не пополняется',
    },
  },
} as const

const ACCEPTED = {
  type: 'object',
  required: [
    'registration_id',
    'contact_id',
    'deal_id',
    'deal_created',
    'contact_created',
    'warnings',
  ],
  properties: {
    registration_id: { type: ['string', 'null'], format: 'uuid' },
    contact_id: { type: ['string', 'null'], format: 'uuid' },
    deal_id: { type: ['string', 'null'], format: 'uuid' },
    deal_created: {
      type: 'boolean',
      description:
        'true — сделка создана этим запросом; false — регистрация легла в открытую сделку или это повтор event_id',
    },
    contact_created: { type: 'boolean', description: 'Контакт создан этим запросом' },
    warnings: {
      type: 'array',
      items: {
        type: 'string',
        enum: [
          'PHONE_INVALID',
          'EMAIL_INVALID',
          'PHONE_SHARED',
          'CONTACT_KEYS_MISSING',
          'OWNER_NOT_FOUND',
          'LANGUAGE_UNKNOWN',
          'STAGE_DELETED',
          'DEAL_FIELDS_SKIPPED',
          'RECORDS_DELETED',
        ],
      },
      description:
        'PHONE_INVALID — номер неполный, без кода страны или с добавочным: контакту записан как прислан (без цифр или длиннее 100 знаков — только в регистрации); EMAIL_INVALID — email не разобран, исходный — в регистрации; PHONE_SHARED — номер есть у нескольких контактов, выбран один; CONTACT_KEYS_MISSING — ни номера, ни верного email: создан контакт без них; OWNER_NOT_FOUND — owner_email не участник проекта; LANGUAGE_UNKNOWN — языка из language нет в справочнике проекта или он в архиве, присланное — в регистрации; STAGE_DELETED — этап, выбранный у источника, удалён: новая сделка на первом этапе; DEAL_FIELDS_SKIPPED — часть значений не записана в поля сделки, какие и почему — в журнале входящих источника; RECORDS_DELETED — повтор события, чьи записи удалены окончательно (удалён контакт — все id null; удалена только сделка — deal_id null)',
    },
  },
} as const

const EXAMPLE_BODY = {
  event_id: 'form-2026-11-27-000123',
  name: 'Олена Вигадана',
  phone: '067 000 00 00',
  email: 'olena@example.com',
  form: 'Вебінар з продажів',
  webinar: 'Продажі 2027',
  utm_source: 'facebook',
  utm_campaign: 'autumn',
  registered_at: '2026-11-27T09:15:00Z',
  quiz_answer: 'так',
}

const EXAMPLE_ANSWER = {
  registration_id: '0b6f6c1e-6a52-4d8e-9a4e-3f1d2c5b7a90',
  contact_id: '7c1d0e2f-3a4b-4c5d-8e6f-7a8b9c0d1e2f',
  deal_id: '3e2d1c0b-9a8f-4e7d-8c6b-5a4f3e2d1c0b',
  deal_created: true,
  contact_created: true,
  warnings: [],
}

const DESCRIPTION = `Регистрация с формы или лендинга. Отправляйте с сервера или из n8n, не из браузера посетителя: ключ источника виден каждому, кто откроет страницу (CORS не открыт).

Обработка — в том же запросе: найти контакт (телефон главнее email) или создать его; найденный дополняется, но не перезаписывается; затем — сделка в воронке источника. У существующей сделки заполняются только пустые поля, остальное не меняется. Каждый запрос с телом лежит 30 дней в журнале входящих источника.

Регистрация принимается и с неполным номером, и без телефона и email — с предупреждением в \`warnings\`; обязателен только \`event_id\`. Каждая регистрация без телефона и email — новый контакт и новая сделка, поэтому пустые отправки ботов отсеивайте у себя: CRM ограничивает их только ключом источника, лимитом запросов и \`event_id\`.

Номер есть у нескольких контактов — берётся тот, у кого совпал и email, иначе изменённый последним; в \`warnings\` — \`PHONE_SHARED\`. Номер новый, а email знакомый, или совпали только последние 9 цифр номера — новый контакт с отметкой «возможный дубль».

В какую сделку ляжет регистрация, администратор выбирает у источника:

- «в открытую сделку» (по умолчанию) — в открытую неархивную сделку контакта, из нескольких — в последнюю изменённую; нет открытой — создаётся новая;
- «всегда новая сделка» — каждая регистрация создаёт свою сделку, даже если у контакта уже есть открытая.

Новая сделка встаёт на этап, выбранный у источника; не выбран — на первый этап воронки. Этап существующей сделки не меняется.

Какие значения регистрации записать в поля сделки, администратор настраивает у источника: «ключ → поле». Ключ — любой из полей ниже или свой, из \`extra\`. Вариант списка ищется по названию, новых вариантов не создаётся. Значение можно направить и в поля самой сделки: сумму, дату закрытия, метки (по названию, новых не создаётся) и организацию (по точному названию; такой нет — создаётся, несколько — не выбирается ни одна). Значение не подошло — поле остаётся пустым, регистрация принята, в \`warnings\` — \`DEAL_FIELDS_SKIPPED\`.

Создана она или дополнена — в \`deal_created\`. Повтор того же \`event_id\`, в том числе одновременный, вторую сделку не создаёт при любом выборе. Чтобы решать самому, создать сделку или дополнить, работайте ключом API: \`GET /v1/deals\`, \`POST /v1/deals\`.

Лимит — ${INTAKE_RATE_LIMIT} запросов в минуту на источник; сверх — 429 \`RATE_LIMITED\` с \`Retry-After\`.`

const VIEW_TIME = { type: 'string', format: 'date-time' } as const

const WEBINAR_VIEW_BODY = {
  type: 'object',
  description:
    'Просмотр вебинара. Любые другие ключи верхнего уровня (процент, нажатые кнопки и т. п.) сохраняются в `view_extra` регистрации и у самого просмотра как есть; неверные started_at, finished_at и minutes — тоже, как прислано.',
  required: ['event_id', 'webinar'],
  properties: {
    event_id: {
      type: 'string',
      minLength: 1,
      maxLength: MAX_EVENT_ID_LENGTH,
      description:
        'id события у источника: уникален в пределах источника и хранится вечно. Повтор — 200 с тем же ответом, ничего не меняется',
    },
    phone: {
      type: 'string',
      description:
        'Телефон (от 9 цифр) в любой записи, страна не угадывается. Как по нему ищется контакт — в описании запроса',
    },
    dial_code: {
      type: 'string',
      description:
        'Код страны: номер без «+» получает его, как у регистрации. Присылайте тот же, что с регистрацией',
    },
    email: { type: 'string', description: 'Email' },
    webinar: {
      ...TEXT,
      description:
        'Вебинар: то же название, что в поле webinar регистрации; регистр букв и лишние пробелы не важны',
    },
    started_at: { ...VIEW_TIME, description: 'Начал смотреть (ISO 8601)' },
    finished_at: { ...VIEW_TIME, description: 'Вышел (ISO 8601)' },
    minutes: {
      type: 'number',
      minimum: 0,
      maximum: MAX_VIEW_MINUTES,
      description: 'Минут просмотрено; дробное округляется',
    },
  },
} as const

const VIEW_ANSWER = {
  type: 'object',
  required: ['registration_id', 'matched'],
  properties: {
    registration_id: { type: ['string', 'null'], format: 'uuid' },
    matched: {
      type: 'boolean',
      description:
        'true — просмотр записан в регистрацию registration_id; false — контакт или его регистрация на этот вебинар не найдены: просмотр хранится без регистрации',
    },
  },
} as const

const VIEW_DESCRIPTION = `Просмотр вебинара: данные вебинарной платформы о том, как человек смотрел вебинар. Ничего не создаёт — ни контакта, ни регистрации, ни сделки.

Решает номер, а email — только между теми, у кого этот номер есть. Берётся контакт с таким же номером, а если таких нет — с таким же email. У него нет регистрации на этот вебинар или никого нет — берётся единственный с такой регистрацией, у кого совпали последние 9 цифр номера (названы разные страны — номера разные). Номер у нескольких контактов: если email просмотра есть у кого-то из них, остальные не подходят, иначе берётся тот, у кого есть регистрация на этот вебинар. Просмотр дописывается в его последнюю регистрацию с тем же \`webinar\` — без учёта регистра букв и лишних пробелов. «Начал смотреть», «вышел», «минут просмотрено» и остальные поля просмотра заменяются значениями запроса — последние значения заменяют прежние. Нет контакта или регистрации — 200 с \`matched: false\` и строка «без регистрации» в журнале входящих источника.

Каждый просмотр хранится. Регистрации нет — он у единственного клиента с этим номером, а если номер ни у кого — с этим email. Клиента нет, или их несколько, или номер похож на чей-то последними 9 цифрами, а email — у другого, — просмотр ждёт у источника с телефоном и email, как прислано, и привязывается сам, когда клиент появится; через год без клиента удаляется. О каждом просмотре — одно событие \`webinar.viewed\`, в момент приёма.

Лимит — ${INTAKE_RATE_LIMIT} запросов в минуту на источник, общий с регистрациями; сверх — 429 \`RATE_LIMITED\` с \`Retry-After\`.`

/** Путь `/api/intake/webinar-views` (тикет crm-intake/08). */
function webinarViewPath() {
  return {
    servers: [{ url: '/api' }],
    post: {
      summary: 'Принять просмотр вебинара',
      description: VIEW_DESCRIPTION,
      operationId: 'intake_webinar_view',
      tags: ['intake'],
      security: [{ [INTAKE_SECURITY]: [] }],
      requestBody: {
        required: true,
        content: {
          'application/json': {
            schema: WEBINAR_VIEW_BODY,
            example: {
              event_id: 'view-2026-11-27-000045',
              phone: '067 000 00 00',
              webinar: 'Продажі 2027',
              started_at: '2026-11-27T18:02:00Z',
              finished_at: '2026-11-27T19:31:00Z',
              minutes: 89,
              percent: 92,
            },
          },
        },
      },
      responses: {
        200: {
          description: 'Просмотр принят (или повтор event_id — тот же ответ)',
          content: {
            'application/json': {
              schema: VIEW_ANSWER,
              example: { registration_id: '0b6f6c1e-6a52-4d8e-9a4e-3f1d2c5b7a90', matched: true },
            },
          },
        },
        400: {
          description:
            'INVALID_WEBINAR_VIEW — тело не объект JSON; INVALID_EVENT_ID — нет event_id или он не 1–255 символов; CONTACT_KEYS_REQUIRED — нет ни телефона (от 9 цифр), ни верного email: просмотр не к кому привязать; WEBINAR_REQUIRED — нет webinar',
          content: problemContent,
        },
        401: { description: 'INTAKE_KEY_INVALID — ключ не действует', content: problemContent },
        413: { description: 'Тело больше 100 КБ', content: problemContent },
        429: {
          description: `Больше ${INTAKE_RATE_LIMIT} запросов в минуту на источник`,
          headers: {
            'Retry-After': {
              description: 'Секунд до конца окна',
              schema: { type: 'integer', example: 42 },
            },
          },
          content: problemContent,
        },
        500: {
          description:
            'INTERNAL — сбой обработки: ничего не записано, строка в журнале входящих есть; запрос можно повторить',
          content: problemContent,
        },
      },
    },
  }
}

/** Пути и схема безопасности раздела `/api/intake`. */
export function intakePaths() {
  return {
    securitySchemes: {
      [INTAKE_SECURITY]: {
        type: 'http',
        scheme: 'bearer',
        description:
          'Ключ источника регистраций (`alpi_src_…`): только приём, не ключ API. Неизвестный, отключённый и старый после смены ключ — одинаковый 401 INTAKE_KEY_INVALID',
      },
    },
    paths: {
      '/intake/registrations': {
        servers: [{ url: '/api' }],
        post: {
          summary: 'Принять регистрацию',
          description: DESCRIPTION,
          operationId: 'intake_registration',
          tags: ['intake'],
          security: [{ [INTAKE_SECURITY]: [] }],
          requestBody: {
            required: true,
            content: { 'application/json': { schema: REGISTRATION_BODY, example: EXAMPLE_BODY } },
          },
          responses: {
            201: {
              description: 'Регистрация принята',
              content: { 'application/json': { schema: ACCEPTED, example: EXAMPLE_ANSWER } },
            },
            200: {
              description: 'Повтор event_id: те же id, ничего не создано',
              content: {
                'application/json': {
                  schema: ACCEPTED,
                  example: { ...EXAMPLE_ANSWER, deal_created: false, contact_created: false },
                },
              },
            },
            400: {
              description:
                'INVALID_REGISTRATION — тело не объект JSON; INVALID_EVENT_ID — нет event_id или он не 1–255 символов',
              content: problemContent,
            },
            401: { description: 'INTAKE_KEY_INVALID — ключ не действует', content: problemContent },
            413: { description: 'Тело больше 100 КБ', content: problemContent },
            422: {
              description:
                'PIPELINE_ARCHIVED, PIPELINE_HAS_NO_STAGES — новую сделку некуда поставить: воронка источника в архиве или без этапов',
              content: problemContent,
            },
            429: {
              description: `Больше ${INTAKE_RATE_LIMIT} запросов в минуту на источник`,
              headers: {
                'Retry-After': {
                  description: 'Секунд до конца окна',
                  schema: { type: 'integer', example: 42 },
                },
              },
              content: problemContent,
            },
            500: {
              description:
                'INTERNAL — сбой обработки: ничего не записано, строка в журнале входящих есть; запрос можно повторить',
              content: problemContent,
            },
          },
        },
      },
      '/intake/webinar-views': webinarViewPath(),
    },
  }
}
