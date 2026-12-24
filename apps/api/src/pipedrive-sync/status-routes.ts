import { PROBLEM_CONTENT_TYPE } from '@alpi/shared'
import { createRoute, OpenAPIHono, z } from '@hono/zod-openapi'
import { createMiddleware } from 'hono/factory'
import { recordInRequest } from '../audit/record.ts'
import { pipedriveIds } from '../contacts/contacts.ts'
import { typed, UUID } from '../contacts/http.ts'
import { problem } from '../http/problem.ts'
import { type PermissionsEnv, requestAccess } from '../middleware/permissions.ts'
import {
  IdSchema,
  IsoTimeSchema,
  jsonContent,
  PageQuerySchema,
  ProblemSchema,
  pageSchema,
  pathParams,
  validationHook,
} from '../openapi/openapi.ts'
import { isSystemOwner } from '../projects/projects.ts'
import { closeLeft, leftRecords } from './left-records.ts'
import { decodeIssueCursor, ISSUE_CODE, listIssues, readSyncStatus } from './status.ts'

// Состояние синхронизации с Pipedrive и её проблемы (тикет crm-pipedrive-sync/21; spec.md,
// «API»), монтируется на `/v1/pipedrive-sync`:
// - `GET /status` — зеркало, времена опроса, сверки и вебхука, предупреждения, проблемы по кодам,
//   отчёт сверки по воронкам и этапам проекта, ход загрузки истории и файлов (status.ts);
// - `GET /issues?code=&cursor=&limit=` — открытые проблемы проекта, страницы курсором;
// - `POST /issues/:id/close` — человек закрывает проблему CRM_RECORDS_LEFT (тикет 42, left-records.ts).
//   Остальные закрывает сама синхронизация. Работает и в зеркале: сделку закрытие не меняет.
// Только администратору проекта (`is_admin` роли) и только сессией: маршруты без отметки
// apiKeyRoute, ключ API получает 403 API_KEY_NOT_ALLOWED (middleware/api-key.ts) при любой роли.
// Проблемы и строки аккаунта (без проекта) — только администратору системы. В описании OpenAPI —
// со схемой безопасности `session` (cookie входа), а не `bearer`.

/** Имя схемы безопасности «сессия входа» в описании OpenAPI. */
const SESSION = 'session'

/** Только администратор проекта; иначе 403 PERMISSION_DENIED. */
const requireProjectAdmin = createMiddleware<PermissionsEnv>(async (c, next) => {
  const access = await requestAccess(c)
  if (!access?.isAdmin) return problem(c, 403, 'PERMISSION_DENIED')
  await next()
})

const problemContent = { [PROBLEM_CONTENT_TYPE]: { schema: ProblemSchema } }
const SESSION_RESPONSES = {
  400: { description: 'Неверный запрос', content: problemContent },
  401: { description: 'Нет входа', content: problemContent },
  403: {
    description:
      'Не администратор проекта (PERMISSION_DENIED) или запрос ключом API (API_KEY_NOT_ALLOWED)',
    content: problemContent,
  },
} as const

const ACCESS_NOTE =
  'Только администратор проекта и только сессией входа; ключу API — 403 `API_KEY_NOT_ALLOWED` при любой роли. Только id, коды, числа и время — без имён, названий, телефонов и email.'

const TotalsSchema = z.object({
  count: z.number().int(),
  cents: z.number().int().openapi({ description: 'Сумма в копейках/центах' }),
})

const IssueSummarySchema = z
  .object({
    open: z.number().int(),
    blocking: z.number().int(),
    codes: z.array(
      z.object({ code: z.string(), open: z.number().int(), blocking: z.number().int() }),
    ),
  })
  .openapi('PipedriveSyncIssueSummary')

const ReportRowSchema = z
  .object({
    pipelineId: z.number().int().nullable().openapi({ description: 'id воронки Pipedrive' }),
    stageId: z.number().int().openapi({ description: 'id этапа Pipedrive' }),
    crmPipelineId: IdSchema.nullable(),
    crmStageId: IdSchema.nullable(),
    currency: z.string(),
    pipedrive: TotalsSchema,
    crm: TotalsSchema,
    diff: TotalsSchema.nullable().openapi({
      description: 'CRM минус Pipedrive; null — числа и суммы совпадают',
    }),
  })
  .openapi('PipedriveSyncReportRow')

const ProgressSchema = z.object({ done: z.number().int(), total: z.number().int() }).nullable()

export const SyncStatusSchema = z
  .object({
    mirror: z.boolean(),
    lastPollAt: IsoTimeSchema.nullable(),
    lastReconcileAt: IsoTimeSchema.nullable(),
    lastWebhookAt: IsoTimeSchema.nullable(),
    warnings: z.array(z.enum(['POLL_STALE', 'WEBHOOK_SILENT'])).openapi({
      description:
        'POLL_STALE — проект в зеркале, а опроса не было больше часа; WEBHOOK_SILENT — вебхук молчит больше суток',
    }),
    issues: IssueSummarySchema,
    report: z
      .object({
        at: IsoTimeSchema,
        rows: z.array(ReportRowSchema),
        differences: z.number().int(),
      })
      .nullable()
      .openapi({
        description: 'Отчёт последней сверки по воронкам проекта; null — сверки не было',
      }),
    backfill: z.object({ history: ProgressSchema, files: ProgressSchema }),
    account: z
      .object({
        issues: IssueSummarySchema,
        unroutedRows: z.array(ReportRowSchema),
        failed: z.array(z.object({ entity: z.string(), id: z.string(), code: z.string() })),
        failedTotal: z.number().int(),
      })
      .nullable()
      .openapi({ description: 'Часть аккаунта — только администратору системы; иначе null' }),
  })
  .openapi('PipedriveSyncStatus')

const STATUS_EXAMPLE = {
  mirror: true,
  lastPollAt: '2026-12-14T09:50:00.000Z',
  lastReconcileAt: '2026-12-14T00:00:00.000Z',
  lastWebhookAt: null,
  warnings: [],
  issues: { open: 2, blocking: 1, codes: [{ code: 'UNKNOWN_CURRENCY', open: 2, blocking: 1 }] },
  report: {
    at: '2026-12-14T00:00:00.000Z',
    rows: [
      {
        pipelineId: 3,
        stageId: 17,
        crmPipelineId: '6a1d4f2e-9b3c-4d8a-a7e5-2f0b8c6d4e13',
        crmStageId: '9d2e7b4a-1c6f-4a3e-b8d5-7e0f2a9c6b31',
        currency: 'EUR',
        pipedrive: { count: 12, cents: 1_250_000 },
        crm: { count: 11, cents: 1_150_000 },
        diff: { count: -1, cents: -100_000 },
      },
    ],
    differences: 1,
  },
  backfill: { history: { done: 120, total: 800 }, files: null },
  account: null,
}

export const syncStatusRoute = createRoute({
  method: 'get',
  path: '/status',
  tags: ['Синхронизация с Pipedrive'],
  summary: 'Состояние синхронизации проекта',
  description: `Проект в зеркале ли, время последнего опроса, полной сверки и события вебхука, предупреждения, открытые проблемы по кодам (блокирующие отдельно), отчёт последней сверки по воронкам и этапам проекта (число и сумма сделок в CRM и в Pipedrive, разница), ход загрузки истории и файлов. ${ACCESS_NOTE}`,
  security: [{ [SESSION]: [] }],
  middleware: [requireProjectAdmin],
  responses: {
    ...SESSION_RESPONSES,
    200: { description: 'Состояние', content: jsonContent(SyncStatusSchema, STATUS_EXAMPLE) },
  },
})

const IssueSchema = z
  .object({
    id: IdSchema,
    entity: z.string().openapi({ description: 'Сущность Pipedrive', example: 'deal' }),
    pipedriveId: z.string().nullable().openapi({
      description:
        'id записи Pipedrive; null — у прежней копии сделки (CRM_RECORDS_LEFT) номера больше нет: сделку объединили в Pipedrive',
      example: '4815',
    }),
    code: z.string(),
    blocking: z.boolean(),
    account: z.boolean().openapi({
      description: 'Проблема аккаунта без проекта — видна только администратору системы',
    }),
    missing: z.number().int().nullable().openapi({
      description:
        'INCOMPLETE_LIST — скольких записей с живой копией в CRM не было в списке Pipedrive; у остальных проблем null',
    }),
    left: z
      .object({
        notes: z.number().int(),
        tasks: z.number().int(),
        files: z.number().int(),
        products: z.number().int(),
        participants: z.number().int(),
        fields: z.number().int(),
      })
      .nullable()
      .openapi({
        description:
          'CRM_RECORDS_LEFT — сделка ушла в другой проект, а созданное в CRM осталось у прежней копии в корзине: сколько заметок, задач, файлов, строк товаров, участников и значений своих полей; у остальных проблем и когда копии уже нет — null',
      }),
    firstSeenAt: IsoTimeSchema,
    lastSeenAt: IsoTimeSchema,
  })
  .openapi('PipedriveSyncIssue')

const IssuesQuerySchema = PageQuerySchema.extend({
  code: z.string().regex(ISSUE_CODE).optional().openapi({ example: 'UNKNOWN_CURRENCY' }),
})

const ISSUE_ID = '3f6b2c1e-8a4d-4e7f-9b21-5c0d7e9a1b42'

export const syncIssuesRoute = createRoute({
  method: 'get',
  path: '/issues',
  tags: ['Синхронизация с Pipedrive'],
  summary: 'Открытые проблемы синхронизации проекта',
  description: `Открытые проблемы проекта (id Pipedrive, код, блокирующая ли, когда замечена), новые сверху; администратору системы — и проблемы аккаунта без проекта. Неверный курсор — 400 INVALID_INPUT. ${ACCESS_NOTE}`,
  security: [{ [SESSION]: [] }],
  middleware: [requireProjectAdmin],
  request: { query: IssuesQuerySchema },
  responses: {
    ...SESSION_RESPONSES,
    200: {
      description: 'Страница проблем',
      content: jsonContent(pageSchema(IssueSchema), {
        data: [
          {
            id: ISSUE_ID,
            entity: 'deal',
            pipedriveId: '4815',
            code: 'UNKNOWN_CURRENCY',
            blocking: true,
            account: false,
            missing: null,
            left: null,
            firstSeenAt: '2026-12-10T08:00:00.000Z',
            lastSeenAt: '2026-12-14T09:50:00.000Z',
          },
        ],
        next_cursor: null,
      }),
    },
  },
})

export const closeIssueRoute = createRoute({
  method: 'post',
  path: '/issues/{id}/close',
  tags: ['Синхронизация с Pipedrive'],
  summary: 'Закрыть проблему «созданное в CRM осталось у прежней копии сделки»',
  description: `Только проблема CRM_RECORDS_LEFT этого проекта, другая — 404. Пока она открыта, очистка корзины не стирает прежнюю копию сделки; после закрытия копия стирается по сроку корзины вместе со всем, что у неё осталось. Закрытую закрывает ещё раз без изменений. ${ACCESS_NOTE}`,
  security: [{ [SESSION]: [] }],
  middleware: [requireProjectAdmin],
  request: { params: pathParams({ id: ISSUE_ID }) },
  responses: {
    ...SESSION_RESPONSES,
    204: { description: 'Проблема закрыта' },
    404: { description: 'Такой проблемы в проекте нет', content: problemContent },
  },
})

/** Маршруты состояния синхронизации; монтируются на `/v1/pipedrive-sync`. */
export function pipedriveSyncStatusRoutes() {
  const app = new OpenAPIHono<PermissionsEnv>({ defaultHook: validationHook })
  app.openAPIRegistry.registerComponent('securitySchemes', SESSION, {
    type: 'apiKey',
    in: 'cookie',
    name: 'better-auth.session_token',
    description:
      'Сессия входа в CRM (с HTTPS — `__Secure-better-auth.session_token`); маршруты только для сессии',
  })
  app.openapi(syncStatusRoute, async (c) => {
    const status = await readSyncStatus(c.get('db'), c.get('projectId'), {
      systemOwner: isSystemOwner(c.get('session').user),
      now: new Date(),
    })
    return c.json(status, 200)
  })
  app.openapi(syncIssuesRoute, async (c) => {
    const query = c.req.valid('query')
    const cursor = query.cursor === undefined ? undefined : decodeIssueCursor(query.cursor)
    if (query.cursor !== undefined && cursor === undefined) {
      return typed(
        problem(c, 400, 'INVALID_INPUT', {
          errors: [{ field: 'cursor', code: 'invalid_cursor', message: 'Неверный курсор' }],
        }),
      )
    }
    const page = await listIssues(c.get('db'), c.get('projectId'), {
      systemOwner: isSystemOwner(c.get('session').user),
      code: query.code ?? null,
      cursor,
      limit: query.limit,
    })
    return c.json(page, 200)
  })
  app.openapi(closeIssueRoute, async (c) => {
    const { id } = c.req.valid('param')
    const db = c.get('db')
    const issue = UUID.test(id) ? await closeLeft(db, c.get('projectId'), id) : null
    if (issue === null) return typed(problem(c, 404, 'ISSUE_NOT_FOUND'))
    if (issue.closed) {
      const { dealId } = issue
      const number = (await pipedriveIds(db, 'deal', [dealId])).get(dealId)
      await recordInRequest(c, {
        action: 'pipedrive_issue.closed',
        entity: { type: 'deal', id: dealId },
        details: {
          pipedriveId: number?.toString() ?? null,
          left: (await leftRecords(db, [dealId])).get(dealId) ?? null,
        },
      })
    }
    return c.body(null, 204)
  })
  return app
}
