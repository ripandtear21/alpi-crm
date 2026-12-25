import { createHash } from 'node:crypto'
import {
  API_KEY_RATE_LIMIT,
  IDEMPOTENCY_KEY_HEADER,
  IDEMPOTENCY_KEY_MAX_LENGTH,
  IDEMPOTENCY_RETENTION_HOURS,
  IDEMPOTENT_REPLAYED_HEADER,
  PAGE_LIMIT_DEFAULT,
  PAGE_LIMIT_MAX,
  PROBLEM_CONTENT_TYPE,
} from '@alpi/shared'
import type { Hook } from '@hono/zod-openapi'
import { createRoute, type OpenAPIHono, type RouteConfig, z } from '@hono/zod-openapi'
import type { MiddlewareHandler } from 'hono'
import { problem } from '../http/problem.ts'
import { READ_QUERY_TIMEOUT_MS } from '../http/query-limit.ts'
import { apiKeyRoute } from '../middleware/api-key.ts'
import { eventWebhooks } from './events.ts'
import { intakePaths } from './intake.ts'

// Описание API `/api/v1` в формате OpenAPI 3.1, построенное из кода (тикет crm-api/02).
//
// - Маршрут, открытый ключу API, объявляется через keyRoute и регистрируется методом
//   `openapi()` приложения OpenAPIHono (@hono/zod-openapi): одна схема zod и проверяет запрос,
//   и попадает в описание — описание не может разойтись с проверкой. Типы маршрута остаются
//   типами Hono RPC.
// - keyRoute ставит первым обработчиком отметку apiKeyRoute (middleware/api-key.ts): в описании
//   только маршруты, доступные ключу. Маршруты только для сессии регистрируются как раньше
//   (`.get()`, `.post()`) и в описание не попадают.
// - Ошибка проверки схемы — 400 INVALID_INPUT в формате RFC 9457 с `errors[].field` (путь в
//   теле, строке запроса или пути через точку).
// - Общие части описания: формат ошибки (Problem), курсорная выдача (`limit`, `cursor`,
//   `next_cursor`), `Idempotency-Key`, лимит запросов (429, заголовки RateLimit-*), схема
//   безопасности `bearer`. Маршруты добавляют тикеты crm-api/03 и 04.
// - События — раздел `webhooks`: тело каждого типа из каталога событий (openapi/events.ts).
// - Примеры в описании — только выдуманные данные.

/** Имя схемы безопасности: `Authorization: Bearer <секрет ключа API>`. */
const BEARER = 'bearer'

export const ProblemFieldErrorSchema = z
  .object({
    field: z.string().openapi({ example: 'custom.holovnyi_motyv' }),
    code: z.string().openapi({ example: 'REQUIRED' }),
    message: z.string().openapi({ example: 'Field is required' }),
  })
  .openapi('ProblemFieldError')

export const ProblemSchema = z
  .object({
    type: z.string().openapi({ example: 'about:blank' }),
    title: z.string().openapi({ example: 'Forbidden' }),
    status: z.number().int().openapi({ example: 403 }),
    detail: z.string().optional(),
    code: z.string().openapi({
      description: 'Машинный код ошибки',
      example: 'PERMISSION_DENIED',
    }),
    errors: z.array(ProblemFieldErrorSchema).optional().openapi({
      description: 'Ошибки полей: путь в теле запроса, код и текст',
    }),
    details: z.record(z.string(), z.unknown()).optional().openapi({
      description: 'Подробности отказа (зависят от кода)',
    }),
  })
  .openapi('Problem', { description: 'Ошибка в формате RFC 9457 (problem details)' })

const problemContent = { [PROBLEM_CONTENT_TYPE]: { schema: ProblemSchema } }

const RATE_LIMIT_HEADERS = {
  'RateLimit-Limit': {
    description: 'Запросов в минуту на ключ',
    schema: { type: 'integer' as const, example: API_KEY_RATE_LIMIT },
  },
  'RateLimit-Remaining': {
    description: 'Сколько запросов осталось в текущем окне',
    schema: { type: 'integer' as const, example: 599 },
  },
  'RateLimit-Reset': {
    description: 'Секунд до конца текущего окна',
    schema: { type: 'integer' as const, example: 42 },
  },
}

/** Ответы с ошибкой, общие для всех маршрутов ключа. */
export const ERROR_RESPONSES = {
  400: { description: 'Запрос не прошёл проверку', content: problemContent },
  401: { description: 'Ключ неизвестен, отозван или истёк', content: problemContent },
  403: {
    description:
      'Роли ключа не хватает прав (в том числе повтор с Idempotency-Key, если прав стало меньше, чем при первом запросе)',
    content: problemContent,
  },
  404: { description: 'Записи нет или она вне охвата роли', content: problemContent },
  409: {
    description:
      'Конфликт с текущим состоянием (в том числе запрос с тем же Idempotency-Key ещё выполняется)',
    content: problemContent,
  },
  422: { description: 'Запрос нарушает правила данных', content: problemContent },
  429: {
    description: `Больше ${API_KEY_RATE_LIMIT} запросов в минуту`,
    headers: {
      'Retry-After': {
        description: 'Секунд до конца окна',
        schema: { type: 'integer' as const, example: 42 },
      },
      ...RATE_LIMIT_HEADERS,
    },
    content: problemContent,
  },
  500: { description: 'Внутренняя ошибка (без подробностей)', content: problemContent },
  503: {
    description:
      'База не успела за предел времени — QUERY_TIMEOUT, данные не изменились: у чтения (GET) сузьте фильтр или повторите позже, у отката изменений ключа возьмите период короче. Смена ответственного сделки, создание сделки с участниками и действия с `fill` (этап, выигрыш, перенос, допродажа): сделку, её задачи или контакт всё время меняет кто-то ещё — RECORDS_BUSY, не изменилось ничего, повторите тот же запрос',
    content: problemContent,
  },
} as const

/** Параметры курсорной выдачи: `?limit=` и `?cursor=`. */
export const PageQuerySchema = z.object({
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(PAGE_LIMIT_MAX)
    .default(PAGE_LIMIT_DEFAULT)
    .openapi({ description: 'Размер страницы', example: PAGE_LIMIT_DEFAULT }),
  cursor: z.string().optional().openapi({
    description: '`next_cursor` предыдущей страницы, как есть',
    example:
      'eyJzIjoiY3JlYXRlZEF0OmRlc2MiLCJ2IjoiMjAyNi0wMS0wMVQwMDowMDowMC4wMDAwMDBaIiwiaWQiOiIwMDAwMDAwMC0wMDAwLTQwMDAtODAwMC0wMDAwMDAwMDAwMDEifQ',
  }),
})

/** id записи (UUID) и время (ISO 8601, UTC) в схемах ответов. */
export const IdSchema = z.guid().openapi({ format: 'uuid' })
export const IsoTimeSchema = z.string().openapi({ format: 'date-time' })

/** Содержимое `application/json` со схемой и выдуманным примером. */
export function jsonContent<T extends z.ZodType>(schema: T, example: unknown) {
  return { 'application/json': { schema, example } }
}

/** Тело запроса `application/json` для `request` маршрута. */
export function jsonBody<T extends z.ZodType>(schema: T, example: unknown, required = true) {
  return { body: { required, content: jsonContent(schema, example) } }
}

/**
 * Параметры пути `{name}` с примерами: строки, а не UUID — запись с id не в формате UUID
 * отвечает 404, как несуществующая.
 */
export function pathParams<const N extends string>(examples: Record<N, string>) {
  return z.object(
    Object.fromEntries(
      Object.entries<string>(examples).map(([name, example]) => [
        name,
        z.string().openapi({ param: { name, in: 'path' }, format: 'uuid', example }),
      ]),
    ) as Record<N, z.ZodString>,
  )
}

/** Страница выдачи `{ data, next_cursor }` со строками `item`. */
export function pageSchema<T extends z.ZodType>(item: T) {
  return z.object({
    data: z.array(item),
    next_cursor: z.string().nullable().openapi({
      description: 'Курсор следующей страницы; null — страниц больше нет',
    }),
  })
}

/**
 * Заголовок `Idempotency-Key` у `POST` и `PATCH`. Имя — строчными: так заголовки видит проверка
 * схемы Hono (имена заголовков HTTP регистр не различают).
 */
const IdempotencyHeadersSchema = z.object({
  [IDEMPOTENCY_KEY_HEADER.toLowerCase()]: z
    .string()
    .min(1)
    .max(IDEMPOTENCY_KEY_MAX_LENGTH)
    .optional()
    .openapi({
      description: `Повтор с тем же значением в течение ${IDEMPOTENCY_RETENTION_HOURS} часов возвращает сохранённый ответ с заголовком ${IDEMPOTENT_REPLAYED_HEADER}: true. Ответ 2xx — только если у роли сейчас не меньше прав, чем при первом запросе, иначе 403 PERMISSION_DENIED`,
      example: '6f1c2a4e-0b7d-4a51-9f3e-2c8d5b7a9e10',
    }),
})

/**
 * Маршрут, открытый ключу API: отметка apiKeyRoute первым обработчиком, схема безопасности
 * `bearer`, общие ответы с ошибкой; у `POST` и `PATCH` — заголовок `Idempotency-Key`.
 * Регистрируется методом `openapi()` приложения OpenAPIHono.
 */
export function keyRoute<R extends RouteConfig>(route: R): R & { getRoutingPath(): string } {
  const own: MiddlewareHandler[] =
    route.middleware === undefined
      ? []
      : Array.isArray(route.middleware)
        ? route.middleware
        : [route.middleware]
  const idempotent = route.method === 'post' || route.method === 'patch'
  const full = createRoute({
    ...route,
    middleware: [apiKeyRoute, ...own],
    security: [{ [BEARER]: [] }],
    request: {
      ...route.request,
      ...(idempotent && !route.request?.headers ? { headers: IdempotencyHeadersSchema } : {}),
    },
    responses: { ...ERROR_RESPONSES, ...route.responses },
  })
  // Типы обработчика и Hono RPC — те, что объявил сам маршрут: общие ответы с ошибкой и
  // заголовок Idempotency-Key добавляются в описание и проверку, а не в его типы.
  return full as unknown as R & { getRoutingPath(): string }
}

/** Ошибка проверки схемы запроса — 400 INVALID_INPUT с ошибками полей. */
// biome-ignore lint/suspicious/noExplicitAny: один обработчик для приложений с любым окружением
export const validationHook: Hook<any, any, any, any> = (result, c) => {
  if (result.success) return
  return problem(c, 400, 'INVALID_INPUT', {
    errors: result.error.issues.map((issue) => ({
      field: issue.path.map(String).join('.'),
      code: issue.code,
      message: issue.message,
    })),
  })
}

const DESCRIPTION = `API Alpi CRM для внешней автоматизации (n8n, Make, свой сервис).

- **Доступ** — ключ API проекта: \`Authorization: Bearer <секрет>\`. Ключ действует в своём проекте с правами своей роли. Роли открыты все воронки или только выбранные: закрытой воронки и её сделок в ответах нет, запрос по id — 404. Ключу открыты только маршруты этого описания со схемой \`bearer\`; маршруты со схемой \`session\` (только сессия входа) и любые другие отвечают ключу 403 \`API_KEY_NOT_ALLOWED\` при любой роли. Например, \`POST /v1/notes\` ключу закрыт: заметку ключом создают у записи — \`POST /v1/deals/{id}/notes\` (так же у контактов и организаций).
- **Формат** — JSON, \`application/json; charset=utf-8\`; время — ISO 8601 в UTC. В \`/api/v1\` изменения только добавляют поля и маршруты.
- **Ошибки** — RFC 9457 (\`application/problem+json\`): \`type\`, \`title\`, \`status\`, \`code\` (машинный код), \`errors\` (ошибки полей: \`field\` — путь в теле, \`code\`, \`message\`). Символ с кодом 0 (\`\\u0000\` в JSON, \`%00\` в адресе) запрос \`/api/v1\` не принимает: 400 с путём в \`details.path\`, обычно \`INVALID_INPUT\`. Ответ 500 подробностей не раскрывает: \`code: INTERNAL\`. Чтение (\`GET\`), которое база не успела выполнить за ${READ_QUERY_TIMEOUT_MS / 1000} с, — 503 \`QUERY_TIMEOUT\`: сузьте фильтр или повторите позже. Записи предела нет, кроме отката изменений ключа (только сессия администратора): ему тот же код советует период короче.
- **Списки** — курсорные: \`?limit=\` (1–${PAGE_LIMIT_MAX}, по умолчанию ${PAGE_LIMIT_DEFAULT}) и \`?cursor=\`; ответ \`{ "data": [...], "next_cursor": "…" | null }\`. Курсор непрозрачный; неверный курсор — 400.
- **Повтор без дублей** — заголовок \`${IDEMPOTENCY_KEY_HEADER}\` (1–${IDEMPOTENCY_KEY_MAX_LENGTH} символов) у \`POST\` и \`PATCH\`. Повтор с тем же значением и тем же запросом в течение ${IDEMPOTENCY_RETENTION_HOURS} часов возвращает сохранённый ответ с \`${IDEMPOTENT_REPLAYED_HEADER}: true\`; то же значение с другим запросом — 422 \`IDEMPOTENCY_KEY_REUSED\`; запрос ещё выполняется — 409 \`IDEMPOTENCY_IN_PROGRESS\`. Ответы 5xx не сохраняются, у загрузки файла — и 4xx. Сохранённый ответ 2xx отдаётся, только если у роли сейчас не меньше прав, чем при первом запросе; меньше — 403 \`PERMISSION_DENIED\` без \`${IDEMPOTENT_REPLAYED_HEADER}\` и без данных ответа, запрос заново не выполняется. Первый настоящий отказ тоже приходит без этого заголовка, поэтому на 403 \`PERMISSION_DENIED\` повторите запрос ещё раз с тем же значением. Снова 403 с \`${IDEMPOTENT_REPLAYED_HEADER}: true\` — сохранённый отказ, запрос не выполнялся: поправьте роль и возьмите новое значение. Снова 403 без заголовка — запрос уже выполнен: верните роли права и повторите с прежним значением, новое создаст запись второй раз.
- **Лимит** — ${API_KEY_RATE_LIMIT} запросов в минуту на ключ; сверх — 429 \`RATE_LIMITED\` с \`Retry-After\`. В каждом ответе — \`RateLimit-Limit\`, \`RateLimit-Remaining\`, \`RateLimit-Reset\`.
- **События** — CRM отправляет на адрес автоматизации события о сделках и контактах (раздел \`webhooks\`). В теле — тип, время и \`data\`: id события, проекта и записи, факты изменения и автор (\`actor\`: пользователь, ключ API или источник регистраций — \`intake_source\`, только тип и id). Событие от запроса вашего ключа называет автором этот ключ — по нему автоматизация пропускает свои же изменения.`

/**
 * Описание OpenAPI 3.1 маршрутов `app` (приложение `/v1`): только маршруты, объявленные через
 * keyRoute, и общие части. Сервер — `/api/v1` (так путь видит клиент за обратным прокси).
 */
// biome-ignore lint/suspicious/noExplicitAny: описание строится по приложению с любым окружением
export function v1Document(app: OpenAPIHono<any, any, any>) {
  app.openAPIRegistry.register('Problem', ProblemSchema)
  app.openAPIRegistry.registerComponent('securitySchemes', BEARER, {
    type: 'http',
    scheme: 'bearer',
    description: 'Секрет ключа API проекта (`alpi_…`)',
  })
  const document = app.getOpenAPI31Document({
    openapi: '3.1.0',
    info: { title: 'Alpi CRM API', version: '1', description: DESCRIPTION },
    servers: [{ url: '/api/v1' }],
  })
  const events = eventWebhooks()
  // Приём регистраций (/api/intake, тикет crm-intake/06) — вне приложения /v1: свой сервер и
  // своя схема безопасности (openapi/intake.ts).
  const intake = intakePaths()
  return {
    ...document,
    paths: { ...document.paths, ...intake.paths },
    webhooks: events.webhooks,
    components: {
      ...document.components,
      schemas: { ...document.components?.schemas, ...events.schemas },
      securitySchemes: { ...document.components?.securitySchemes, ...intake.securitySchemes },
    },
  }
}

/**
 * Скрипт Scalar API Reference для `/api/v1/docs`: точный файл точной версии с CDN и его хеш
 * SHA-384 для Subresource Integrity. Страница открыта на адресе приложения, где действует
 * сессионная cookie, поэтому подменённый на CDN файл браузер не выполнит. Хеш снят с файла
 * dist/browser/standalone.js пакета @scalar/api-reference@1.84.0 из реестра npm и совпал с
 * файлом на cdn.jsdelivr.net; новая версия — новый URL и новый хеш.
 */
export const DOCS_SCRIPT_URL =
  'https://cdn.jsdelivr.net/npm/@scalar/api-reference@1.84.0/dist/browser/standalone.js'
export const DOCS_SCRIPT_INTEGRITY =
  'sha384-oruqEryU2Y5luzd58OzTqLrk0iEMpecWInwhLhWldN4wDVPCcMasIYv15/2GiN16'

/** Содержимое встроенного элемента настроек Scalar: пустое, настройки — в атрибутах. */
const DOCS_CONFIG_SCRIPT = ''
const DOCS_CONFIG_HASH = `sha256-${createHash('sha256').update(DOCS_CONFIG_SCRIPT).digest('base64')}`

/**
 * Content-Security-Policy страницы `/api/v1/docs`: скрипты — только файл Scalar с CDN и пустой
 * встроенный элемент настроек (по хешу), запросы — только к своему адресу (`openapi.json` и
 * «попробовать запрос»), ни форм, ни фреймов, ни `<base>`. Стили встроенные: Scalar вставляет
 * их из своего скрипта. Шрифты Scalar с его сервера выключены настройкой `withDefaultFonts`.
 */
export const DOCS_CSP = [
  "default-src 'none'",
  `script-src '${DOCS_CONFIG_HASH}' ${DOCS_SCRIPT_URL}`,
  "style-src 'unsafe-inline'",
  "connect-src 'self'",
  "img-src 'self' data:",
  'font-src data:',
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ')

/**
 * Страница `/api/v1/docs`: описание для браузера (Scalar API Reference с CDN, версия и файл
 * закреплены хешем); данных в ней нет, только ссылка на `/api/v1/openapi.json`. Отдаётся с
 * заголовком DOCS_CSP.
 */
export const DOCS_HTML = `<!doctype html>
<html lang="uk">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Alpi CRM API</title>
  </head>
  <body>
    <script id="api-reference" data-url="/api/v1/openapi.json" data-configuration='{"withDefaultFonts":false}'>${DOCS_CONFIG_SCRIPT}</script>
    <script src="${DOCS_SCRIPT_URL}" integrity="${DOCS_SCRIPT_INTEGRITY}" crossorigin="anonymous"></script>
  </body>
</html>
`
