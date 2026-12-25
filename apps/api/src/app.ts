import type { Database } from '@alpi/db'
import { type HealthResponse, VALUE_LIST_PATHS } from '@alpi/shared'
import { OpenAPIHono } from '@hono/zod-openapi'
import { Hono } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { HTTPException } from 'hono/http-exception'
import type { Kysely } from 'kysely'
import { apiKeysRoutes, apiKeyUndoRoutes } from './api-keys/routes.ts'
import { auditRoutes, systemAuditRoutes } from './audit/routes.ts'
import { type AccessEnv, accessGuard } from './auth/access-guard.ts'
import { AUTH_BASE_PATH, type Auth } from './auth/auth.ts'
import {
  type BulkDeps,
  bulkRoutes,
  isBulkLaunch,
  MAX_BULK_BODY_BYTES,
  NO_BULK,
} from './bulk/routes.ts'
import { contactsRoutes } from './contacts/contacts.ts'
import type { ContactDependents } from './contacts/dependents.ts'
import { contactListRoutes } from './contacts/list.ts'
import { currenciesRoutes } from './currencies/currencies.ts'
import { currencyRateCheck, NO_RATES, type RateCheckDeps } from './currencies/rate-check.ts'
import { dealLabelsRoutes } from './deal-labels/deal-labels.ts'
import { dealsRoutes, pipelineAggregatesRoutes } from './deals/deals.ts'
import { DEAL_CONTACT_DEPENDENTS } from './deals/dependents.ts'
import { dealListRoutes } from './deals/list-routes.ts'
import { isDealCreate, MAX_NEW_DEAL_BODY_BYTES } from './deals/openapi.ts'
import { stageEntriesRoutes } from './deals/stage-entries.ts'
import { STAGE_FIELD_REQUIREMENTS, type StageRequirements } from './deals/stage-requirements.ts'
import { duplicatesRoutes } from './duplicates/routes.ts'
import type { WebhookDeliveryOptions } from './events/deliver.ts'
import { type FieldsDeps, NO_FIELD_JOBS } from './fields/common.ts'
import { fieldsRoutes } from './fields/fields.ts'
import { fieldGroupsRoutes } from './fields/groups.ts'
import { filesRoutes, isFileUpload } from './files/files.ts'
import { UNDO_REGISTRY } from './history/bulk-undo/registry.ts'
import { historyRoutes } from './history/routes.ts'
import type { UndoRegistry } from './history/undo/registry.ts'
import { idempotency } from './http/idempotency.ts'
import { rejectNul } from './http/nul-input.ts'
import { problem } from './http/problem.ts'
import { isQueryTimeout } from './http/query-limit.ts'
import { createRateLimiter, type RateLimitOptions } from './http/rate-limit.ts'
import { intakeRoutes } from './intake/auth.ts'
import { type InboundDeps, inboundRoutes, NO_INBOUND } from './intake/replay.ts'
import { intakeSourcesRoutes } from './intake/sources.ts'
import { lostReasonsRoutes } from './lost-reasons/lost-reasons.ts'
import { teamDirectoryRoutes, usersRoutes } from './members/directory.ts'
import { membersRoutes } from './members/members.ts'
import { memberTransferRoutes } from './members/transfer.ts'
import { contactMergeRoutes } from './merge/contacts.ts'
import { dealMergeRoutes, mergesRoutes } from './merge/deals.ts'
import { apiKeyAuth } from './middleware/api-key.ts'
import { mirrorMode } from './middleware/mirror-mode.ts'
import type { PermissionsEnv } from './middleware/permissions.ts'
import { projectContext, SAFE_METHODS } from './middleware/project-context.ts'
import { isNoteWrite, MAX_NOTE_BODY_BYTES } from './notes/openapi.ts'
import { notificationsRoutes } from './notifications/routes.ts'
import { DOCS_CSP, DOCS_HTML, v1Document, validationHook } from './openapi/openapi.ts'
import { organizationListRoutes } from './organizations/list.ts'
import { organizationsRoutes } from './organizations/organizations.ts'
import { pipedriveSyncStatusRoutes } from './pipedrive-sync/status-routes.ts'
import { pipelinesRoutes } from './pipelines/pipelines.ts'
import { OPEN_STAGE_DEALS, type StageDealsChecker } from './pipelines/stage-deals.ts'
import { preferencesRoutes } from './preferences/routes.ts'
import { productsRoutes } from './products/products.ts'
import { currentProjectRoutes, projectsRoutes } from './projects/projects.ts'
import { registrationsRoutes } from './registrations/registrations.ts'
import { rolesRoutes } from './roles/roles.ts'
import { filterFavoritesRoutes, filterPinsRoutes, filtersRoutes } from './saved-filters/routes.ts'
import { searchRoutes } from './search/search.ts'
import { type FileStorage, NO_FILE_STORAGE } from './storage/storage.ts'
import { taskTypesRoutes } from './task-types/task-types.ts'
import { isTaskWrite } from './tasks/openapi.ts'
import { tasksRoutes } from './tasks/tasks.ts'
import { teamsRoutes } from './teams/teams.ts'
import { entityRecordsRoutes } from './timeline/timeline.ts'
import { trashRoutes } from './trash/routes.ts'
import { valueListRoutes } from './value-lists/value-lists.ts'
import { viewSettingsRoutes } from './view-settings/routes.ts'
import { NO_WEBHOOKS, webhookEndpointsRoutes } from './webhook-endpoints/routes.ts'

/**
 * Наибольшее тело запроса. JSON API (роли, вход) — единицы килобайт; большие тела не должны
 * доходить до разбора JSON и до транзакции проекта. Загрузка файлов (files/files.ts) идёт мимо
 * этого предела: у неё свой, 25 МБ, на своём маршруте; у записи заметок и задач — тоже свой,
 * MAX_NOTE_BODY_BYTES (notes/openapi.ts), и у запуска массовой операции — MAX_BULK_BODY_BYTES
 * (bulk/routes.ts), и у создания сделки с товарами — MAX_NEW_DEAL_BODY_BYTES (deals/openapi.ts).
 * Приём регистраций /intake — только с этим.
 */
export const MAX_BODY_BYTES = 100 * 1024

/** Запросы, которые несут заметку до 100 000 знаков (тикет crm-deals/24). */
const hasLongText = (method: string, path: string) =>
  isNoteWrite(method, path) || isTaskWrite(method, path)

/** Ответ `GET /me`: кто вошёл. */
export interface MeResponse {
  id: string
  email: string
  name: string
  /** Роль вне проектов (плагин admin): 'admin' — владелец системы. */
  role: string | null
}

export interface AppDeps {
  auth: Auth
  /** Подключение ролью приложения (член alpi_app): под ней действует изоляция проектов. */
  db: Kysely<Database>
  /** Массовые действия и очередь pg-boss (apps/api/src/jobs/jobs.ts); без них действий нет. */
  bulk?: BulkDeps
  /** Открытые сделки на этапе — для удаления этапа; по умолчанию — по таблице deal. */
  stageDeals?: StageDealsChecker
  /** Что удаляется вместе с контактом; по умолчанию — сделки, где он основной. */
  contactDependents?: ContactDependents
  /** Хранилище содержимого файлов (storage/storage.ts); без него файлов нет. */
  storage?: FileStorage
  /**
   * Какие поля нужны, чтобы поставить сделку на этап или выиграть; по умолчанию — обязательные
   * пользовательские поля (тикет crm-fields/04).
   */
  stageRequirements?: StageRequirements
  /**
   * Конструктор полей: очередь окончательного удаления поля и часы (срок 30 дней после архива);
   * без очереди окончательное удаление поля с данными — ошибка 500.
   */
  fields?: FieldsDeps
  /**
   * Лимит запросов ключа API и, отдельным счётчиком, ключа источника регистраций
   * (http/rate-limit.ts): по умолчанию 600 в минуту, часы — Date.now.
   */
  rateLimit?: RateLimitOptions
  /**
   * Адреса событий (тикет crm-api/06): ключ шифрования секретов, разрешение http/localhost
   * (только тесты), разрешение имён; без ключа адреса не создаются (500).
   */
  webhooks?: WebhookDeliveryOptions
  /**
   * Журнал входящих (тикет crm-intake/06): очередь «провести заново»; без неё запуск — ошибка
   * 500.
   */
  inbound?: InboundDeps
  /**
   * Обработчики отката операций истории (тикет crm-history/03, history/undo/registry.ts) — тот же
   * реестр, что у действия `history.undo` в `bulk.actions`; по умолчанию — общий реестр
   * приложения UNDO_REGISTRY (history/bulk-undo/registry.ts, его же берёт index.ts). Запуск
   * отката ставит задачу очередью `bulk.enqueue`.
   */
  undo?: UndoRegistry
  /**
   * Предел операций отката ключа за период (тикет crm-history/05); по умолчанию
   * KEY_UNDO_MAX_OPERATIONS (history/key-undo/key-undo.ts). Меньше — только в тестах.
   */
  keyUndoMaxOperations?: number
  /**
   * Запрос курса у НБУ при добавлении валюты (currencies/rate-check.ts); без него валюта добавляется,
   * а курс — «неизвестно».
   */
  rates?: RateCheckDeps
  /** Проверка адреса клиента (auth/client-address.ts); без неё — никакой: тестам она не нужна. */
  watchAddress?: ((ip: string | null) => void) | undefined
  /** Предел команды SQL у чтения, мс (http/query-limit.ts); меньше — только в тестах. */
  readTimeoutMs?: number
}

/** Код ошибки ответа на HTTPException (её бросают промежуточные слои Hono и @hono/zod-openapi). */
const HTTP_EXCEPTION_CODES: Partial<Record<number, string>> = {
  400: 'INVALID_INPUT',
  401: 'UNAUTHORIZED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  413: 'PAYLOAD_TOO_LARGE',
  415: 'UNSUPPORTED_MEDIA_TYPE',
}

/**
 * Запросы `/api/v1/...` (снаружи префикс /api снимает обратный прокси, сюда доходит /v1/...):
 * разделы сделок, контактов и их справочников. Только по сессии пользователя и только в
 * контексте проекта — группа регистрируется после projectContext.
 */
function v1Routes({
  stageDeals,
  contactDependents,
  storage,
  stageRequirements,
  fields,
  db,
  webhooks,
}: {
  stageDeals: StageDealsChecker
  contactDependents: ContactDependents
  storage: FileStorage
  stageRequirements: StageRequirements
  fields: FieldsDeps
  /** Подключение ролью приложения: порции выгрузки CSV — в своих транзакциях проекта. */
  db: Kysely<Database>
  webhooks: WebhookDeliveryOptions
}) {
  return (
    // OpenAPIHono (@hono/zod-openapi): маршруты, объявленные через keyRoute (openapi/openapi.ts),
    // попадают в описание /api/v1/openapi.json; ошибка проверки их схемы — 400 INVALID_INPUT.
    new OpenAPIHono<PermissionsEnv>({ defaultHook: validationHook })
      // Списки (тикет 12): счётчики и выгрузка — до разделов, иначе `count`, `list` и
      // `export.csv` разобрались бы как id записи.
      .route('/deals', dealListRoutes(db))
      .route('/contacts', contactListRoutes(db))
      .route('/organizations', organizationListRoutes(db))
      // Сохранённые фильтры (тикет crm-filters/04): /v1/filters — сессией и ключом API;
      // «Обране» (/v1/filter-favorites) и закреплённые (/v1/filter-pins) — только сессией.
      // Старый путь /v1/saved-filters снят тикетом crm-filters/08: экраны перешли на /v1/filters.
      .route('/filters', filtersRoutes())
      .route('/filter-favorites', filterFavoritesRoutes())
      .route('/filter-pins', filterPinsRoutes())
      .route('/trash', trashRoutes())
      .route('/deals', dealsRoutes({ stageRequirements }))
      // Дни сделки на этапах текущей воронки (тикет crm-pipedrive-look/34): сессией и ключом API.
      .route('/deals', stageEntriesRoutes())
      // Слияние сделок с откатом (тикет crm-intake/02) и откат слияний: только по сессии.
      .route('/deals', dealMergeRoutes())
      .route('/merges', mergesRoutes())
      .route('/pipelines', pipelinesRoutes({ stageDeals }))
      // Агрегаты колонок канбана: /v1/pipelines/:id/aggregates (deals/board.ts).
      .route('/pipelines', pipelineAggregatesRoutes())
      .route('/lost-reasons', lostReasonsRoutes())
      // Метки сделок (тикет crm-pipedrive-look/41): список — сессией и ключом API; изменение —
      // только сессией с правом «воронки».
      .route('/deal-labels', dealLabelsRoutes())
      // Типы задач (тикет crm-tasks/02): ключу API — только список.
      .route('/task-types', taskTypesRoutes())
      // Результаты задач и языки контакта (тикет crm-tasks/19): чтение, создание и правка — сессией и
      // ключом API; порядок и удаление — только сессией.
      .route(`/${VALUE_LIST_PATHS.taskResults}`, valueListRoutes('taskResults'))
      .route(`/${VALUE_LIST_PATHS.contactLanguages}`, valueListRoutes('contactLanguages'))
      // Валюты проекта (тикет crm-build/38): список — сессией и ключом API; изменение — только сессией.
      .route('/currencies', currenciesRoutes())
      // Задачи (тикет crm-tasks/04): и сессией, и ключом API; восстановление и окончательное
      // удаление из корзины — только сессией.
      .route('/tasks', tasksRoutes())
      .route('/tasks', filesRoutes('task', storage))
      // Колокольчик (тикет crm-tasks/11): свои уведомления и минуты напоминания; только сессией.
      .route('/notifications', notificationsRoutes())
      // Настройки вида (тикет crm-filters/24): «Сортувати за» канбана за пользователем в
      // проекте; только сессией.
      .route('/view-settings', viewSettingsRoutes())
      .route('/contacts', contactsRoutes({ dependents: contactDependents }))
      // Слияние контактов с откатом (тикет crm-intake/01): только по сессии; откат — общий
      // маршрут /merges выше.
      .route('/contacts', contactMergeRoutes())
      // Экран «Дублі» (тикет crm-intake/05): группы похожих записей и «не дубль»; только сессия.
      .route('/duplicates', duplicatesRoutes())
      .route('/organizations', organizationsRoutes())
      .route('/products', productsRoutes())
      // Заметки, файлы и лента записи: /v1/deals/:id/notes, …/files, …/timeline.
      .route('/deals', entityRecordsRoutes('deal', storage))
      .route('/contacts', entityRecordsRoutes('contact', storage))
      .route('/organizations', entityRecordsRoutes('organization', storage))
      // Регистрации (тикет crm-intake/09): /v1/registrations/:id, /v1/deals/:id/registrations,
      // /v1/contacts/:id/registrations; пути полные, поэтому — от корня /v1.
      .route('/', registrationsRoutes())
      .route('/search', searchRoutes())
      // Справочники участников и команд для ключа API (тикет crm-api/04): только чтение.
      .route('/users', usersRoutes())
      .route('/teams', teamDirectoryRoutes())
      // Конструктор полей (эпик crm-fields): группы, описания и варианты.
      .route('/field-groups', fieldGroupsRoutes())
      .route('/fields', fieldsRoutes(fields))
      // Ключи API (тикет crm-api/01): только по сессии.
      .route('/api-keys', apiKeysRoutes())
      // Адреса событий и журнал доставок (тикет crm-api/06): только по сессии.
      .route('/webhook-endpoints', webhookEndpointsRoutes(webhooks))
      // Источники регистраций и их ключи (тикет crm-intake/03): только по сессии.
      .route('/intake-sources', intakeSourcesRoutes())
      // Состояние синхронизации с Pipedrive и её проблемы (тикет crm-pipedrive-sync/21): только
      // сессией администратора проекта; в описании OpenAPI — со схемой `session`.
      .route('/pipedrive-sync', pipedriveSyncStatusRoutes())
  )
}

/**
 * Приложение API. Открыт без входа только /health; /intake (приём регистраций) — только по
 * ключу источника регистраций (intake/auth.ts). Всё, что зарегистрировано после
 * accessGuard, требует сессию с включённой 2FA (исключения — в access-guard.ts) или ключ API
 * (`Authorization: Bearer`, middleware/api-key.ts) — и тогда только на маршрутах с отметкой
 * apiKeyRoute.
 * Всё, что зарегистрировано после projectContext, выполняется в контексте проекта из
 * заголовка X-Project-Id, и только для его участника; новые разделы (сделки, контакты…)
 * регистрируются там же — путь вне проекта нужно добавить выше осознанно.
 */
export function createApp({
  auth,
  db,
  bulk = NO_BULK,
  stageDeals = OPEN_STAGE_DEALS,
  contactDependents = DEAL_CONTACT_DEPENDENTS,
  storage = NO_FILE_STORAGE,
  stageRequirements = STAGE_FIELD_REQUIREMENTS,
  fields = NO_FIELD_JOBS,
  rateLimit,
  webhooks = NO_WEBHOOKS,
  inbound = NO_INBOUND,
  undo = UNDO_REGISTRY,
  keyUndoMaxOperations,
  rates = NO_RATES,
  watchAddress,
  readTimeoutMs,
}: AppDeps) {
  const jsonBodyLimit = (maxSize: number) =>
    bodyLimit({ maxSize, onError: (c) => problem(c, 413, 'PAYLOAD_TOO_LARGE') })
  const usualBody = jsonBodyLimit(MAX_BODY_BYTES)
  const longTextBody = jsonBodyLimit(MAX_NOTE_BODY_BYTES)
  const bulkBody = jsonBodyLimit(MAX_BULK_BODY_BYTES)
  const newDealBody = jsonBodyLimit(MAX_NEW_DEAL_BODY_BYTES)
  const sessionGuard = accessGuard(auth, watchAddress)
  const v1 = v1Routes({
    stageDeals,
    contactDependents,
    storage,
    stageRequirements,
    fields,
    db,
    webhooks,
  })
  // Описание строится один раз: маршруты приложения после создания не меняются.
  const openApiDocument = v1Document(v1)
  return (
    new Hono<AccessEnv>()
      .get('/health', (c) => c.json<HealthResponse>({ status: 'ok' }))
      // Описание API (тикет crm-api/02): открыто без входа и без ключа, данных не содержит.
      .get('/v1/openapi.json', (c) => c.json(openApiDocument))
      // Страница описания открыта на адресе приложения (там же сессионная cookie): скрипт с CDN
      // закреплён хешем, CSP не пускает другие скрипты и запросы на чужие адреса.
      .get('/v1/docs', (c) => c.html(DOCS_HTML, 200, { 'Content-Security-Policy': DOCS_CSP }))
      // До входа и до контекста проекта: большое тело отклоняется, не дойдя ни до Better Auth,
      // ни до базы.
      .use('*', (c, next) => {
        const { method, path } = c.req
        if (isFileUpload(method, path)) return next()
        // Увеличенный предел — только телу с объявленным размером: размер сверяется по заголовку, и
        // без входа такое тело не читается. Тело без размера предел читает целиком, до проверки
        // входа, поэтому ему — обычный (тикет crm-build/26).
        // `has`, как у самого bodyLimit: пустой заголовок — тоже заголовок.
        const { headers } = c.req.raw
        if (!headers.has('content-length') || headers.has('transfer-encoding')) {
          return usualBody(c, next)
        }
        if (isBulkLaunch(method, path)) return bulkBody(c, next)
        if (isDealCreate(method, path)) return newDealBody(c, next)
        return hasLongText(method, path) ? longTextBody(c, next) : usualBody(c, next)
      })
      // Приём регистраций (/api/intake, эпик crm-intake): только ключ источника — до проверки
      // ключа API и сессии; проект и воронку запросу даёт источник (intake/auth.ts).
      .route('/intake', intakeRoutes(db, rateLimit))
      // Запрос с ключом API: ключ и маршрут проверены здесь, сессия (cookie) не читается.
      .use('*', apiKeyAuth(db, auth, createRateLimiter(rateLimit)))
      .use('*', (c, next) => (c.get('apiKey') ? next() : sessionGuard(c, next)))
      // Символ с кодом 0 в адресе или теле — 400 до Better Auth и до базы (http/nul-input.ts);
      // после проверки входа: без неё ответ прежний, 401.
      .use('*', rejectNul())
      .on(['GET', 'POST'], `${AUTH_BASE_PATH}/*`, (c) => auth.handler(c.req.raw))
      .get('/me', (c) => {
        const { user } = c.get('session')
        return c.json<MeResponse>({
          id: user.id,
          email: user.email,
          name: user.name,
          role: user.role ?? null,
        })
      })
      // Личные настройки (тикет crm-pipedrive-look/03): язык, формат дат и времени — за
      // пользователем, вне контекста проекта; только сессией.
      .route('/me/preferences', preferencesRoutes(db))
      .route('/projects', projectsRoutes(db))
      .route('/system-audit', systemAuditRoutes(db))
      // Курс добавленной валюты у НБУ (тикет crm-build/40): до projectContext, чтобы спрашивать после его
      // фиксации, а не держать транзакцию проекта.
      .use('/v1/currencies', currencyRateCheck(db, rates))
      .use('*', projectContext(db, readTimeoutMs))
      // Режим зеркала Pipedrive (тикет crm-pipedrive-sync/04, ADR 0008): запись в разделы данных
      // проекта в зеркале — 409 PROJECT_MIRROR_READ_ONLY; до Idempotency-Key и всех разделов
      // проекта ниже, включая /v1/bulk-jobs, /v1/history, /v1/members и /v1/inbound.
      .use('*', mirrorMode())
      .route('/project', currentProjectRoutes())
      .route('/roles', rolesRoutes())
      .route('/members', membersRoutes({ auth }))
      .route('/teams', teamsRoutes())
      .route('/audit', auditRoutes())
      // Маршруты /api/v1 (прокси отдаёт API путь без /api): разделы эпика сделок.
      // Idempotency-Key у POST и PATCH (http/idempotency.ts) — в транзакции проекта.
      .use('/v1/*', idempotency())
      .route('/v1/bulk-jobs', bulkRoutes(bulk))
      // История операций и откат массовой операции (тикет crm-history/04): только по сессии.
      .route('/v1/history', historyRoutes({ undo, enqueue: bulk.enqueue }))
      // Откат изменений ключа API за период (тикет crm-history/05): только по сессии; остальные
      // маршруты ключей — в v1 ниже.
      .route(
        '/v1/api-keys',
        apiKeyUndoRoutes({ undo, enqueue: bulk.enqueue, maxOperations: keyUndoMaxOperations }),
      )
      .route('/v1/members', memberTransferRoutes(bulk))
      // «Провести заново входящие» (тикет crm-intake/06): только сессия администратора проекта.
      .route('/v1/inbound', inboundRoutes(inbound))
      .route('/v1', v1)
      // Ошибки в формате RFC 9457 (http/problem.ts): неизвестный путь — 404 NOT_FOUND,
      // необработанная ошибка — 500 INTERNAL без подробностей (они — только в журнал процесса).
      .notFound((c) => problem(c, 404, 'NOT_FOUND'))
      .onError((error, c) => {
        if (error instanceof HTTPException && error.status < 500) {
          return problem(c, error.status, HTTP_EXCEPTION_CODES[error.status] ?? 'HTTP_ERROR')
        }
        // Запрос дольше предела (http/query-limit.ts): без текста SQL — ни в ответ, ни в журнал.
        if (isQueryTimeout(error)) {
          console.warn(`API: запрос дольше предела времени: ${c.req.method} ${c.req.path}`)
          // У записи предел есть только у отката изменений ключа (history/key-undo): фильтра там
          // нет, короче нужен период.
          return problem(c, 503, 'QUERY_TIMEOUT', {
            detail: SAFE_METHODS.has(c.req.method)
              ? 'The query took too long. Narrow the filter and try again.'
              : 'The operation took too long; nothing was changed. Choose a shorter period and try again.',
          })
        }
        console.error('API: необработанная ошибка', error)
        return problem(c, 500, 'INTERNAL')
      })
  )
}

/** Тип приложения для Hono RPC: клиент (apps/web) получает из него типы маршрутов. */
export type AppType = ReturnType<typeof createApp>
