import { randomBytes } from 'node:crypto'
import { mkdtemp } from 'node:fs/promises'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type {
  ApiKeyWithSecret,
  AuditPage,
  RoleSummary,
  UndoCounts,
  UndoReportItem,
  WebhookEndpointWithSecret,
} from '@alpi/shared'
import { serve } from '@hono/node-server'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createApp } from '../app.ts'
import type { BulkActionRegistry } from '../bulk/registry.ts'
import type { BulkJobSummary } from '../bulk/routes.ts'
import { runSeed } from '../cli/seed.ts'
import { DEAL_BULK_REGISTRY } from '../deals/bulk.ts'
import { TRANSFER_DEALS_ACTION, transferDeals } from '../deals/transfer.ts'
import type { WebhookDeliveryOptions } from '../events/deliver.ts'
import { UNDO_REGISTRY } from '../history/bulk-undo/registry.ts'
import type {
  HistoryOperationItem,
  HistoryOperationsPage,
  UndoProgress,
  UndoStartedResponse,
} from '../history/routes.ts'
import { HISTORY_UNDO_ACTION, undoBulkAction } from '../history/undo/action.ts'
import { type Jobs, startJobs } from '../jobs/jobs.ts'
import { readCredentials, type SeedCredential } from '../seed/users.ts'
import {
  type ApiHarness,
  type Method,
  ORIGIN,
  type RequestOptions,
  startApiHarness,
} from '../testing/api-harness.ts'
import { totp } from '../testing/totp.ts'
import type { TimelinePage } from '../timeline/timeline.ts'
import { NO_TRASH_PURGERS } from '../trash/purge.ts'
import {
  type KeyAnswer,
  type KeyAutomation,
  type KeyDeal,
  type KeyNote,
  keyAutomation,
  type ReceivedEvent,
  startTestWebhook,
  type TestWebhook,
} from './history-automation.ts'

// Приёмка эпика crm-history (тикет crm-history/10; .scratch/crm-history/spec.md, «Приёмка
// владельцем»): сквозной сценарий на настоящем API и обработчике фоновых задач (pg-boss:
// массовая операция, откат, рассылка и доставка событий) поверх embedded PostgreSQL с данными
// `pnpm seed` (runSeed, 1/20 объёма — как стенд e2e).
//
// Тестовая автоматизация (./history-automation.ts) ведёт себя как n8n: настоящий HTTP-запрос к
// API, поднятому этим тестом на 127.0.0.1, только с ключом API; тестовый вебхук — HTTP-сервер
// этого теста, проверяет подпись каждого события. Пользователи, роли и воронка — из seed: у
// роли seed «Менеджер» нет права «масові дії», его администратор даёт в начале сценария, как
// сделал бы владелец (без права менеджер массовую операцию не запустит). Сделки массовой
// операции менеджер создаёт сам (выдуманные названия с меткой прогона): фильтр по метке
// выбирает ровно 20. Две сделки, которым ключ меняет этап, — сделки seed, которых не трогала ни
// одна операция истории. Остальные данные — выдуманные.
//
// Шаги идут по порядку на одних данных: каждый следующий опирается на записи предыдущего.

const SLOW = 180_000
const BULK_SIZE = 20
const TAG = `Відкат-${randomBytes(3).toString('hex')}`
const KEY_NAME = 'Автоматизація відкату (тест)'
/** События, на которые подписан тестовый вебхук. */
const SUBSCRIBED = ['deal.unarchived', 'deal.stage_changed', 'operation.undone'] as const

/** Клиент с сессией пользователя seed: запросы — к приложению этого теста. */
interface Session {
  id: string
  api(method: Method, path: string, options?: RequestOptions): Promise<Response>
}

describe('приёмка crm-history: откат массового архива с ручной правкой и откат изменений ключа за период', () => {
  let h: ApiHarness
  let jobs: Jobs
  let app: ReturnType<typeof createApp>
  let server: Server
  /** Адрес API этого теста: на него шлёт тестовая автоматизация. */
  let apiBase: string
  let webhook: TestWebhook
  /** Вебхук CRM, который шлёт события на тестовый приёмник. */
  let endpointId: string
  let admin: Session
  /** Менеджер ALPI — инициатор массовой операции и её отката. */
  let manager: Session
  /** Другой менеджер ALPI (шаг 7). */
  let otherManager: Session
  let projectId: string
  let pipelineId: string
  /** Этапы воронки ALPI по порядку. */
  let stages: string[]

  /** Шаги 1–7: 20 сделок менеджера, их массовый архив и откат. */
  let bulkDeals: string[]
  let bulkJobId: string
  let operationId: string
  /** Шаг 2: сделка с ручным снятием и возвратом архива и сделка со сменой этапа. */
  let editedDeal: string
  let stagedDeal: string
  let editedFrom: string
  let editedTo: string
  let undoId: string

  /** Шаги 8–9: ключ, созданное им и две сделки seed. */
  let key: { id: string; secret: string }
  let n8n: KeyAutomation
  let createdDeal: KeyDeal
  let createdNote: KeyNote
  let keyDeals: [string, string]
  let keyUndoId: string

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return JSON.parse(text) as T
  }

  /** Тело ответа автоматизации с ожидаемым кодом успеха. */
  function success<T>(answer: KeyAnswer<T>, status = 200): T {
    expect(answer.status, JSON.stringify(answer.body)).toBe(status)
    return answer.body as T
  }

  async function problemCode(res: Response, status: number): Promise<string> {
    const body = await json<{ code: string }>(res, status)
    return body.code
  }

  const until = (check: () => Promise<void> | void, timeout = 60_000) =>
    vi.waitFor(check, { timeout, interval: 250 })

  /** Вход пользователя seed паролем и кодом 2FA из файла учётных данных. */
  async function signIn(credential: SeedCredential): Promise<Session> {
    const browser = h.browser()
    const res = await browser.api('POST', '/auth/sign-in/email', {
      body: { email: credential.email, password: credential.password },
    })
    expect(await json(res)).toMatchObject({ twoFactorRedirect: true })
    await json(
      await browser.api('POST', '/auth/two-factor/verify-totp', {
        body: { code: totp(credential.totpSecret) },
      }),
    )
    const user = await h.owner
      .selectFrom('user')
      .select('id')
      .where('email', '=', credential.email)
      .executeTakeFirstOrThrow()
    return {
      id: user.id,
      api: (method, p, options) => browser.call(app, method, p, { project: projectId, ...options }),
    }
  }

  async function dealRows(ids: readonly string[]) {
    return h.owner
      .selectFrom('deal')
      .select(['id', 'stage_id', 'archived_at', 'deleted_at'])
      .where('id', 'in', [...ids])
      .execute()
  }

  async function dealRow(id: string) {
    const [row] = await dealRows([id])
    if (!row) throw new Error(`нет сделки ${id}`)
    return row
  }

  /** Массовые операции и откаты «Історія операцій» глазами `who` (все страницы). */
  async function operations(who: Session): Promise<HistoryOperationItem[]> {
    const items: HistoryOperationItem[] = []
    let cursor: string | null = null
    do {
      const query: string = cursor === null ? '' : `&cursor=${encodeURIComponent(cursor)}`
      const page: HistoryOperationsPage = await json(
        await who.api('GET', `/v1/history/operations?limit=100${query}`),
      )
      items.push(...page.data)
      cursor = page.next_cursor
    } while (cursor !== null)
    return items
  }

  /** Прогресс отката, когда он закончился: обработаны все записи, итог `done`. */
  async function finishedUndo(who: Session, id: string): Promise<UndoProgress> {
    let progress: UndoProgress | undefined
    await until(async () => {
      progress = await json<UndoProgress>(await who.api('GET', `/v1/history/undos/${id}?limit=200`))
      expect(progress.status).toBe('done')
    })
    const done = progress as UndoProgress
    expect(done.total).not.toBeNull()
    expect(done.processed).toBe(done.total)
    return done
  }

  /** События вебхука `type` с причиной «откат» `undo`. */
  const undoEvents = (type: string, undo: string): ReceivedEvent[] =>
    webhook.events.filter(
      (e) =>
        e.type === type && (e.data.reason as { undo_id?: string } | undefined)?.undo_id === undo,
    )

  const operationUndone = (undo: string) =>
    webhook.events.filter((e) => e.type === 'operation.undone' && e.data.undo_id === undo)

  /**
   * Ждёт, пока CRM закончит доставку всех событий отката `undo` на тестовый вебхук: у каждого
   * события журнала (с причиной «откат» `undo` или operation.undone этого отката) — доставка на
   * этот адрес в состоянии succeeded, ожидающих и упавших нет. Возвращает число событий: после
   * этого приёмник получил все, и новых от отката не будет.
   */
  async function deliveredAll(undo: string): Promise<number> {
    let count = 0
    await until(async () => {
      const rows = await h.owner
        .selectFrom('webhook_event as e')
        .leftJoin('webhook_delivery as d', (join) =>
          join.onRef('d.event_id', '=', 'e.id').on('d.endpoint_id', '=', endpointId),
        )
        .select(['e.id', 'd.state'])
        .where('e.project_id', '=', projectId)
        .where('e.type', 'in', [...SUBSCRIBED])
        .where((eb) =>
          eb.or([
            sql<boolean>`e.body->'data'->>'undo_id' = ${undo}`,
            sql<boolean>`e.body->'data'->'reason'->>'undo_id' = ${undo}`,
          ]),
        )
        .execute()
      expect(rows.length).toBeGreaterThan(0)
      expect(rows.filter((r) => r.state !== 'succeeded')).toEqual([])
      count = rows.length
    })
    return count
  }

  /** Все события отката `undo`, которые получил тестовый вебхук. */
  const receivedOf = (undo: string) =>
    webhook.events.filter(
      (e) =>
        e.data.undo_id === undo ||
        (e.data.reason as { undo_id?: string } | undefined)?.undo_id === undo,
    )

  const itemOf = (items: UndoReportItem[], entityId: string, field: string | null) =>
    items.filter((i) => i.entityId === entityId && i.field === field)

  async function audit(action: string): Promise<AuditPage['items']> {
    return (await json<AuditPage>(await admin.api('GET', `/audit?action=${action}&limit=50`))).items
  }

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_crm_history_acceptance')
    const credentialsFile = path.join(
      await mkdtemp(path.join(tmpdir(), 'alpi-crm-history-acceptance-')),
      'seed-credentials.json',
    )
    const silent = { log: () => {}, error: () => {} }
    expect(
      await runSeed(
        {
          serviceDb: h.owner,
          databaseUrl: h.appUrl,
          appDatabaseUrl: h.appUrl,
          auth: h.auth,
          authUrl: ORIGIN,
          env: { NODE_ENV: 'test' },
          credentialsFile,
          out: silent,
        },
        ['--scale', '0.05'],
      ),
    ).toBe(0)

    // Реестр массовых действий и отката — как в index.ts.
    const bulkActions: BulkActionRegistry = new Map([
      [TRANSFER_DEALS_ACTION, transferDeals],
      ...DEAL_BULK_REGISTRY,
      [HISTORY_UNDO_ACTION, undoBulkAction(UNDO_REGISTRY)],
    ])
    // Приёмник событий — http на 127.0.0.1: разрешено, как WEBHOOK_ALLOW_INSECURE_URLS=1 в тестах.
    const webhooks: WebhookDeliveryOptions = {
      secretKey: randomBytes(32),
      allowInsecureUrls: true,
      timeoutMs: 5_000,
    }
    jobs = await startJobs({
      connectionString: h.appUrl,
      db: h.appDb,
      bulkActions,
      trashPurgers: NO_TRASH_PURGERS,
      pollingIntervalSeconds: 0.5,
      schedule: false,
      webhooks,
      webhookQueue: { retryLimit: 2, retryDelay: 1, retryBackoff: false, expireInSeconds: 30 },
    })
    app = createApp({
      auth: h.auth,
      db: h.appDb,
      bulk: { actions: bulkActions, enqueue: jobs.enqueueBulk },
      webhooks,
    })
    // Автоматизация ходит к API по сети, как n8n: настоящий HTTP-сервер на свободном порту.
    server = await new Promise<Server>((resolve) => {
      const s = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, () =>
        resolve(s as Server),
      )
    })
    apiBase = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    webhook = await startTestWebhook()

    projectId = (
      await h.owner
        .selectFrom('project')
        .select('id')
        .where('code', '=', 'alpi')
        .executeTakeFirstOrThrow()
    ).id
    pipelineId = (
      await h.owner
        .selectFrom('pipeline')
        .select('id')
        .where('project_id', '=', projectId)
        .where('code', '=', 'alpi')
        .executeTakeFirstOrThrow()
    ).id
    stages = (
      await h.owner
        .selectFrom('stage')
        .select('id')
        .where('pipeline_id', '=', pipelineId)
        .orderBy('position')
        .execute()
    ).map((s) => s.id)

    const credentials = await readCredentials(credentialsFile)
    const adminCredential = credentials.find((c) => c.role === 'admin')
    const [managerCredential, otherCredential] = credentials.filter((c) => c.role === 'manager')
    if (!adminCredential || !managerCredential || !otherCredential) {
      throw new Error('seed без администратора или двух менеджеров')
    }
    admin = await signIn(adminCredential)
    manager = await signIn(managerCredential)
    otherManager = await signIn(otherCredential)

    // Администратор даёт роли «Менеджер» право «масові дії» (у шаблона роли его нет).
    const roles = await json<RoleSummary[]>(await admin.api('GET', '/roles'))
    const managerRole = roles.find((r) => r.templateKey === 'manager')
    if (!managerRole) throw new Error('в seed нет роли «Менеджер»')
    await json(
      await admin.api('PUT', `/roles/${managerRole.id}`, {
        body: {
          permissions: {
            ...managerRole.permissions,
            standalone: [...managerRole.permissions.standalone, 'bulk_operations'],
          },
        },
      }),
    )

    // Администратор создаёт тестовый вебхук и вписывает его секрет подписи в автоматизацию.
    const endpoint = await json<WebhookEndpointWithSecret>(
      await admin.api('POST', '/v1/webhook-endpoints', {
        body: {
          url: webhook.url,
          description: 'Відкат (тест)',
          eventTypes: [...SUBSCRIBED],
        },
      }),
      201,
    )
    endpointId = endpoint.endpoint.id
    webhook.configure(endpoint.secret)
  }, SLOW)

  afterAll(async () => {
    await jobs?.stop()
    if (server) {
      server.closeAllConnections()
      await new Promise((done) => server.close(done))
    }
    await webhook?.close()
    await h?.stop()
  })

  it(
    '1. менеджер массово архивирует 20 сделок по фильтру; операция завершена, окно предлагает «Скасувати»',
    async () => {
      bulkDeals = []
      for (let i = 1; i <= BULK_SIZE; i++) {
        const deal = await json<{ id: string; ownerId: string | null }>(
          await manager.api('POST', '/v1/deals', {
            body: {
              title: `${TAG}: угода ${i}`,
              pipelineId,
              contact: { firstName: 'Клієнт', lastName: `Відкатний ${TAG} ${i}` },
            },
          }),
          201,
        )
        expect(deal.ownerId).toBe(manager.id)
        bulkDeals.push(deal.id)
      }

      const job = await json<BulkJobSummary>(
        await manager.api('POST', '/v1/bulk-jobs', {
          body: {
            action: 'deals.archive',
            selection: { filter: { and: [{ field: 'title', op: 'contains', value: TAG }] } },
            params: {},
          },
        }),
        202,
      )
      bulkJobId = job.id
      await until(async () => {
        const current = await json<BulkJobSummary>(
          await manager.api('GET', `/v1/bulk-jobs/${bulkJobId}`),
        )
        expect(current).toMatchObject({ status: 'done', total: BULK_SIZE, processed: BULK_SIZE })
        expect(current.failed).toBe(0)
      })
      expect((await dealRows(bulkDeals)).every((d) => d.archived_at !== null)).toBe(true)

      // Окно завершённой операции находит её в «Історія операцій» и показывает «Скасувати».
      const item = (await operations(manager)).find((o) => o.bulkJobId === bulkJobId)
      expect(item).toMatchObject({
        kind: 'bulk',
        action: 'deals.archive',
        initiatorId: manager.id,
        status: 'done',
        undoable: true,
        reason: null,
      })
      operationId = item?.id ?? ''
      expect(operationId).not.toBe('')
    },
    SLOW,
  )

  it('2. менеджер руками снимает архив с одной сделки и архивирует снова; другой сделке меняет этап', async () => {
    editedDeal = bulkDeals[0] ?? ''
    stagedDeal = bulkDeals[1] ?? ''
    editedFrom = new Date().toISOString()
    const unarchived = await json<KeyDeal>(
      await manager.api('POST', `/v1/deals/${editedDeal}/unarchive`),
    )
    expect(unarchived.archivedAt).toBeNull()
    const archived = await json<KeyDeal>(
      await manager.api('POST', `/v1/deals/${editedDeal}/archive`),
    )
    expect(archived.archivedAt).not.toBeNull()
    editedTo = new Date().toISOString()

    const moved = await json<KeyDeal>(
      await manager.api('POST', `/v1/deals/${stagedDeal}/stage`, { body: { stageId: stages[1] } }),
    )
    expect(moved.stageId).toBe(stages[1])
    expect(moved.archivedAt).not.toBeNull()
  })

  it('3. «Історія операцій» показывает операцию; предпросмотр — «повернеться 19, пропущено 1»', async () => {
    const item = (await operations(manager)).find((o) => o.id === operationId)
    expect(item).toMatchObject({ undoable: true, total: BULK_SIZE, processed: BULK_SIZE })

    const counts = await json<UndoCounts>(
      await manager.api('POST', `/v1/history/operations/${operationId}/undo/preview`),
    )
    expect(counts.records).toEqual({ reverted: BULK_SIZE - 1, skipped: 1 })
    expect(counts.fields).toEqual({ reverted: BULK_SIZE - 1, skipped: 1 })
    expect(counts.skipped.CHANGED_AFTER).toBe(1)
    // Предпросмотр ничего не меняет.
    expect((await dealRows(bulkDeals)).every((d) => d.archived_at !== null)).toBe(true)
  })

  it(
    '4. откат: прогресс до конца; архив снят у 19 сделок; ручная правка — «змінено після операції» с автором и временем; у сделки со сменой этапа архив снят, этап новый',
    async () => {
      const started = await json<UndoStartedResponse>(
        await manager.api('POST', `/v1/history/operations/${operationId}/undo`),
        202,
      )
      undoId = started.undoId
      const report = await finishedUndo(manager, undoId)
      expect(report).toMatchObject({
        actorId: manager.id,
        target: { operationId },
        total: BULK_SIZE,
      })
      expect(report.counts.records).toEqual({ reverted: BULK_SIZE - 1, skipped: 1 })

      const rows = await dealRows(bulkDeals)
      const stillArchived = rows.filter((d) => d.archived_at !== null).map((d) => d.id)
      expect(stillArchived).toEqual([editedDeal])

      const [skipped] = itemOf(report.items, editedDeal, 'archivedAt')
      expect(skipped).toMatchObject({
        entityType: 'deal',
        outcome: 'skipped',
        reason: 'CHANGED_AFTER',
        laterEdit: { actorId: manager.id, apiKeyId: null },
      })
      const at = skipped?.laterEdit?.at ?? ''
      expect(at >= editedFrom && at <= editedTo, `${at} вне ${editedFrom}…${editedTo}`).toBe(true)

      const reverted = report.items
        .filter((i) => i.field === 'archivedAt' && i.outcome === 'reverted')
        .map((i) => i.entityId)
      expect(new Set(reverted)).toEqual(new Set(bulkDeals.filter((id) => id !== editedDeal)))

      const staged = await dealRow(stagedDeal)
      expect(staged.archived_at).toBeNull()
      expect(staged.stage_id).toBe(stages[1])
    },
    SLOW,
  )

  it(
    '5. история сделки — снятие архива менеджером с пометкой отката; журнал — history.undo_started и history.undone; вебхук — deal.unarchived с причиной и одно operation.undone',
    async () => {
      const timeline = await json<TimelinePage>(
        await manager.api('GET', `/v1/deals/${stagedDeal}/timeline?type=change&limit=100`),
      )
      const undoChange = timeline.data.find(
        (i) => i.change?.field === 'archivedAt' && i.change.operation?.kind === 'undo',
      )
      expect(undoChange).toMatchObject({
        actorId: manager.id,
        actorApiKeyId: null,
        change: {
          after: null,
          operation: {
            id: undoId,
            kind: 'undo',
            undoOf: { id: operationId, action: 'deals.archive' },
          },
        },
      })

      const started = (await audit('history.undo_started')).find((e) => e.entityId === undoId)
      expect(started).toMatchObject({
        actor: { id: manager.id },
        entityType: 'history_operation',
        details: { operationId, bulkJobId: expect.any(String) },
      })
      const undone = (await audit('history.undone')).find((e) => e.entityId === undoId)
      expect(undone).toMatchObject({
        actor: { id: manager.id },
        details: { counts: { records: { reverted: BULK_SIZE - 1, skipped: 1 } } },
      })

      const reverted = bulkDeals.filter((id) => id !== editedDeal)
      await until(() => {
        expect(new Set(undoEvents('deal.unarchived', undoId).map((e) => e.data.deal_id))).toEqual(
          new Set(reverted),
        )
        expect(operationUndone(undoId)).toHaveLength(1)
      })
      // Первое operation.undone не значит, что второго не будет: ждём конца всех доставок отката.
      expect(receivedOf(undoId)).toHaveLength(await deliveredAll(undoId))
      expect(operationUndone(undoId)).toHaveLength(1)
      for (const event of undoEvents('deal.unarchived', undoId)) {
        expect(event.data).toMatchObject({
          actor: { type: 'user', id: manager.id },
          reason: { type: 'undo', operation_id: operationId, undo_id: undoId },
        })
      }
      expect(operationUndone(undoId)[0]?.data).toMatchObject({
        operation_id: operationId,
        kind: 'bulk',
        api_key_id: null,
        reverted: BULK_SIZE - 1,
        skipped: 1,
      })
      // Ручное снятие архива шага 2 пришло обычным событием, без причины «откат».
      const manual = webhook.events.filter(
        (e) => e.type === 'deal.unarchived' && e.data.deal_id === editedDeal,
      )
      expect(manual.length).toBeGreaterThan(0)
      expect(manual.every((e) => e.data.reason === undefined)).toBe(true)
      expect(webhook.rejected()).toBe(0)
    },
    SLOW,
  )

  it('6. повторный откат той же операции — 409; у отката в списке нет «Скасувати»', async () => {
    expect(
      await problemCode(
        await manager.api('POST', `/v1/history/operations/${operationId}/undo`),
        409,
      ),
    ).toBe('OPERATION_ALREADY_UNDONE')

    const list = await operations(manager)
    expect(list.find((o) => o.id === operationId)).toMatchObject({
      undoable: false,
      reason: 'OPERATION_ALREADY_UNDONE',
      undoneBy: undoId,
    })
    expect(list.find((o) => o.id === undoId)).toMatchObject({
      kind: 'undo',
      action: HISTORY_UNDO_ACTION,
      undoOf: operationId,
      undoable: false,
      reason: 'UNDO_NOT_UNDOABLE',
    })
    expect(
      await problemCode(await manager.api('POST', `/v1/history/operations/${undoId}/undo`), 409),
    ).toBe('UNDO_NOT_UNDOABLE')
  })

  it('7. другой менеджер пробует откатить операцию шага 1 — 403', async () => {
    for (const step of ['undo/preview', 'undo']) {
      expect(
        await problemCode(
          await otherManager.api('POST', `/v1/history/operations/${operationId}/${step}`),
          403,
        ),
      ).toBe('UNDO_FORBIDDEN')
    }
    // В его «Історія операцій» чужой операции нет: не-администратор видит только свои.
    expect((await operations(otherManager)).some((o) => o.id === operationId)).toBe(false)
  })

  it(
    '8. ключом API: создать сделку и заметку, сменить этап двум сделкам; администратор руками меняет одну из двух и контакт созданной сделки',
    async () => {
      const roles = await json<RoleSummary[]>(await admin.api('GET', '/roles'))
      const head = roles.find((r) => r.templateKey === 'head')
      const created = await json<ApiKeyWithSecret>(
        await admin.api('POST', '/v1/api-keys', { body: { name: KEY_NAME, roleId: head?.id } }),
        201,
      )
      key = { id: created.key.id, secret: created.secret }
      // Администратор вписывает секрет ключа в автоматизацию.
      n8n = keyAutomation(apiBase, key.secret)

      // Две открытые сделки seed на первом этапе ALPI, которых не трогала ни одна операция.
      const untouched = await h.owner
        .selectFrom('deal as d')
        .select('d.id')
        .where('d.project_id', '=', projectId)
        .where('d.pipeline_id', '=', pipelineId)
        .where('d.stage_id', '=', stages[0] ?? '')
        .where('d.status', '=', 'open')
        .where('d.archived_at', 'is', null)
        .where('d.deleted_at', 'is', null)
        .where('d.merged_into_id', 'is', null)
        .where('d.title', 'not like', `${TAG}%`)
        .where(({ not, exists, selectFrom }) =>
          not(
            exists(
              selectFrom('history_operation_record as r')
                .select('r.entity_id')
                .whereRef('r.entity_id', '=', 'd.id'),
            ),
          ),
        )
        .orderBy('d.created_at')
        .limit(2)
        .execute()
      expect(untouched).toHaveLength(2)
      keyDeals = [untouched[0]?.id ?? '', untouched[1]?.id ?? '']

      createdDeal = success(
        await n8n.createDeal({
          title: `${TAG}: угода з автоматизації`,
          pipelineId,
          contact: { firstName: 'Автоматичний', lastName: `Клієнт ${TAG}` },
        }),
        201,
      )
      createdNote = success(await n8n.addNote(keyDeals[0], `${TAG}: заметка автоматизації`), 201)
      for (const id of keyDeals) {
        expect(success(await n8n.moveStage(id, stages[1] ?? '')).stageId).toBe(stages[1])
      }

      // Администратор руками переводит вторую сделку дальше и правит фамилию контакта созданной
      // ключом сделки.
      const moved = await json<KeyDeal>(
        await admin.api('POST', `/v1/deals/${keyDeals[1]}/stage`, { body: { stageId: stages[2] } }),
      )
      expect(moved.stageId).toBe(stages[2])
      await json(
        await admin.api('PATCH', `/v1/contacts/${createdDeal.primaryContactId}`, {
          body: { lastName: `Виправлений ${TAG}` },
        }),
      )
    },
    SLOW,
  )

  it(
    '9. администратор откатывает изменения ключа за последний час: сделка и заметка — в корзине; этап первой сделки вернулся; вторая и поправленный контакт — в отчёте; operation.undone с id ключа',
    async () => {
      const to = new Date()
      const period = {
        from: new Date(to.getTime() - 60 * 60 * 1000).toISOString(),
        to: to.toISOString(),
      }
      const preview = await json<UndoCounts>(
        await admin.api('POST', `/v1/api-keys/${key.id}/undo/preview`, { body: period }),
      )
      // Вернутся: созданная сделка, заметка, этап первой сделки; пропущены: вторая сделка и
      // поправленный контакт.
      expect(preview.records).toEqual({ reverted: 3, skipped: 2 })
      expect(preview.skipped).toMatchObject({ CHANGED_AFTER: 1, CHANGED_AFTER_CREATE: 1 })

      const started = await json<UndoStartedResponse>(
        await admin.api('POST', `/v1/api-keys/${key.id}/undo`, { body: period }),
        202,
      )
      keyUndoId = started.undoId
      const report = await finishedUndo(admin, keyUndoId)
      expect(report).toMatchObject({ actorId: admin.id, target: { apiKeyId: key.id } })
      expect(report.counts.records).toEqual({ reverted: 3, skipped: 2 })

      const [created, first, second] = [
        await dealRow(createdDeal.id),
        await dealRow(keyDeals[0]),
        await dealRow(keyDeals[1]),
      ]
      expect(created.deleted_at).not.toBeNull()
      expect(itemOf(report.items, createdDeal.id, null)).toMatchObject([{ outcome: 'reverted' }])
      const note = await h.owner
        .selectFrom('note')
        .select('deleted_at')
        .where('id', '=', createdNote.id)
        .executeTakeFirstOrThrow()
      expect(note.deleted_at).not.toBeNull()
      expect(itemOf(report.items, createdNote.id, null)).toMatchObject([
        { entityType: 'note', outcome: 'reverted' },
      ])

      expect(first.stage_id).toBe(stages[0])
      expect(first.deleted_at).toBeNull()
      expect(itemOf(report.items, keyDeals[0], 'stageId')).toMatchObject([{ outcome: 'reverted' }])

      expect(second.stage_id).toBe(stages[2])
      expect(itemOf(report.items, keyDeals[1], 'stageId')).toMatchObject([
        { outcome: 'skipped', reason: 'CHANGED_AFTER', laterEdit: { actorId: admin.id } },
      ])

      const contact = await h.owner
        .selectFrom('contact')
        .select(['deleted_at', 'last_name'])
        .where('id', '=', createdDeal.primaryContactId)
        .executeTakeFirstOrThrow()
      expect(contact).toEqual({ deleted_at: null, last_name: `Виправлений ${TAG}` })
      expect(itemOf(report.items, createdDeal.primaryContactId, null)).toMatchObject([
        {
          entityType: 'contact',
          outcome: 'skipped',
          reason: 'CHANGED_AFTER_CREATE',
          laterEdit: { actorId: admin.id },
        },
      ])

      await until(() => {
        expect(operationUndone(keyUndoId)).toHaveLength(1)
        expect(undoEvents('deal.stage_changed', keyUndoId).map((e) => e.data.deal_id)).toEqual([
          keyDeals[0],
        ])
      })
      expect(receivedOf(keyUndoId)).toHaveLength(await deliveredAll(keyUndoId))
      expect(operationUndone(keyUndoId)).toHaveLength(1)
      expect(operationUndone(keyUndoId)[0]?.data).toMatchObject({
        operation_id: null,
        kind: 'api_key',
        api_key_id: key.id,
        period_from: period.from,
        period_to: period.to,
        reverted: 3,
        skipped: 2,
        actor: { type: 'user', id: admin.id },
      })
      expect(undoEvents('deal.stage_changed', keyUndoId)[0]?.data.reason).toEqual({
        type: 'undo',
        operation_id: null,
        undo_id: keyUndoId,
      })
    },
    SLOW,
  )

  it('10. менеджер на экране ключей кнопки не видит; запрос отката ключа менеджером — 403', async () => {
    // Экран ключей менеджеру закрыт целиком: список ключей — 403, кнопки отката нет.
    expect((await manager.api('GET', '/v1/api-keys')).status).toBe(403)
    const to = new Date()
    const period = {
      from: new Date(to.getTime() - 60 * 60 * 1000).toISOString(),
      to: to.toISOString(),
    }
    for (const step of ['undo/preview', 'undo']) {
      expect(
        await problemCode(
          await manager.api('POST', `/v1/api-keys/${key.id}/${step}`, { body: period }),
          403,
        ),
      ).toBe('UNDO_FORBIDDEN')
    }
    // Ключ откатить свои же изменения не может: маршрут только по сессии.
    const own = await fetch(`${apiBase}/v1/api-keys/${key.id}/undo`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key.secret}`, 'content-type': 'application/json' },
      body: JSON.stringify(period),
    })
    expect(own.status).toBe(403)
    expect(((await own.json()) as { code: string }).code).toBe('API_KEY_NOT_ALLOWED')
  })
})
