import { randomBytes } from 'node:crypto'
import { withProject } from '@alpi/db'
import { fullPermissions, type WebhookEndpointWithSecret } from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { startTestWebhook, type TestWebhook } from '../acceptance/history-automation.ts'
import { createApp } from '../app.ts'
import type { WebhookDeliveryOptions } from '../events/deliver.ts'
import { emitTaskEvent } from '../events/task-events.ts'
import { type Jobs, startJobs } from '../jobs/jobs.ts'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../testing/api-key.ts'
import { NO_TRASH_PURGERS } from '../trash/purge.ts'
import type { TaskView } from './tasks.ts'

// События задач (тикет crm-tasks/04) на настоящем PostgreSQL и pg-boss: тестовый вебхук
// (HTTP-сервер на 127.0.0.1, проверяет подпись Standard Webhooks, acceptance/history-automation.ts)
// получает task.created, task.updated, task.completed, task.deleted от изменений ключа API —
// тонкие, автор — ключ; повторное открытие — task.updated. Откат транзакции и отказ запроса
// события не оставляют. Все данные — выдуманные.

const TASK_EVENTS = ['task.created', 'task.updated', 'task.completed', 'task.deleted'] as const

describe('события задач', () => {
  let h: ApiHarness
  let jobs: Jobs
  let app: ReturnType<typeof createApp>
  let webhook: TestWebhook
  let admin: SignedInUser
  let manager: SignedInUser
  let projectA: string
  let typeA: string
  /** Сделка общей очереди: к ней ключ с охватом «все» привязывает задачу. */
  let dealA: string
  let key: KeyClient

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return text === '' ? (undefined as T) : (JSON.parse(text) as T)
  }

  /** События задачи `taskId`, пришедшие на вебхук с верной подписью. */
  function received(taskId: string) {
    return webhook.events.filter((e) => e.data.task_id === taskId)
  }

  async function storedEvents(taskId: string) {
    return h.owner
      .selectFrom('webhook_event')
      .select(['type'])
      .where('entity_type', '=', 'task')
      .where('entity_id', '=', taskId)
      .execute()
  }

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_task_events')
    const webhooks: WebhookDeliveryOptions = {
      secretKey: randomBytes(32),
      allowInsecureUrls: true,
      timeoutMs: 5_000,
    }
    jobs = await startJobs({
      connectionString: h.appUrl,
      db: h.appDb,
      bulkActions: new Map(),
      trashPurgers: NO_TRASH_PURGERS,
      pollingIntervalSeconds: 0.5,
      schedule: false,
      webhooks,
      webhookQueue: { retryLimit: 2, retryDelay: 1, retryBackoff: false, expireInSeconds: 30 },
    })
    app = createApp({ auth: h.auth, db: h.appDb, webhooks })
    webhook = await startTestWebhook()
    admin = await h.signIn('owner')
    manager = await h.signIn()
    projectA = (await h.createProject(admin, 'Події задач')).id
    await h.addMember(projectA, manager.id, 'manager')
    typeA = (
      await h.owner
        .insertInto('task_type')
        .values({ project_id: projectA, name: 'Дзвінок (події)', icon: 'call', sort: 100 })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id
    const pipeline = await h.owner
      .insertInto('pipeline')
      .values({ project_id: projectA, code: 'events', name: 'Воронка подій', position: 50 })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stage = await h.owner
      .insertInto('stage')
      .values({ project_id: projectA, pipeline_id: pipeline.id, name: 'Новий', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    const person = await h.owner
      .insertInto('contact')
      .values({ project_id: projectA, first_name: 'Тестова людина' })
      .returning('id')
      .executeTakeFirstOrThrow()
    dealA = (
      await h.owner
        .insertInto('deal')
        .values({
          project_id: projectA,
          title: 'Угода подій',
          pipeline_id: pipeline.id,
          stage_id: stage.id,
          primary_contact_id: person.id,
          owner_id: null,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id
    key = await createApiKey(h, admin, projectA, await createRole(h, projectA, fullPermissions()))
    const endpoint = await json<WebhookEndpointWithSecret>(
      await admin.call(app, 'POST', '/v1/webhook-endpoints', {
        project: projectA,
        body: { url: webhook.url, eventTypes: [...TASK_EVENTS] },
      }),
      201,
    )
    webhook.configure(endpoint.secret)
  })

  afterAll(async () => {
    await jobs?.stop()
    await webhook?.close()
    await h?.stop()
  })

  it('вебхук получает task.created, task.updated, task.completed, task.deleted с подписью', async () => {
    const task = await json<TaskView>(
      await key.call(app, 'POST', '/v1/tasks', {
        body: { typeId: typeA, startDate: '2026-12-10', ownerId: manager.id, dealId: dealA },
      }),
      201,
    )
    // Передача и перенос одним запросом — одно task.updated с новым ответственным.
    await json(
      await key.call(app, 'PATCH', `/v1/tasks/${task.id}`, {
        body: { startTime: '12:00', ownerId: admin.id },
      }),
    )
    await json(
      await key.call(app, 'POST', `/v1/tasks/${task.id}/complete`, {
        body: { result: 'no_answer' },
      }),
    )
    await json(await key.call(app, 'POST', `/v1/tasks/${task.id}/reopen`, { body: {} }))
    await json(await key.call(app, 'DELETE', `/v1/tasks/${task.id}`), 204)

    const actor = { type: 'api_key', id: key.id }
    await vi.waitFor(() => expect(received(task.id)).toHaveLength(5), {
      timeout: 20_000,
      interval: 200,
    })
    const events = received(task.id)
    // Порядок доставки не обещан: сравниваются наборы.
    expect(events.map((e) => e.type).sort()).toEqual(
      ['task.created', 'task.updated', 'task.completed', 'task.updated', 'task.deleted'].sort(),
    )
    for (const event of events) {
      const { event_id, project_id, ...rest } = event.data
      expect(event_id).toBe(event.webhookId)
      expect(project_id).toBe(projectA)
      // Ответственный — после изменения: до передачи — менеджер, после — администратор.
      const owner = event.type === 'task.created' ? manager.id : admin.id
      expect([event.type, rest]).toEqual([
        event.type,
        { task_id: task.id, deal_id: dealA, owner_id: owner, actor },
      ])
    }
    expect(webhook.rejected()).toBe(0)
  })

  it('без изменений — без события: повтор того же PATCH и закрытие закрытой', async () => {
    const task = await json<TaskView>(
      await key.call(app, 'POST', '/v1/tasks', {
        body: { typeId: typeA, startDate: '2026-12-11', ownerId: manager.id },
      }),
      201,
    )
    await json(await key.call(app, 'PATCH', `/v1/tasks/${task.id}`, { body: { busy: 'busy' } }))
    await json(await key.call(app, 'POST', `/v1/tasks/${task.id}/complete`, { body: {} }))
    await json(await key.call(app, 'POST', `/v1/tasks/${task.id}/complete`, { body: {} }))
    await json(await key.call(app, 'POST', `/v1/tasks/${task.id}/reopen`, { body: {} }))
    await json(await key.call(app, 'POST', `/v1/tasks/${task.id}/reopen`, { body: {} }))
    expect((await storedEvents(task.id)).map((e) => e.type).sort()).toEqual(
      ['task.created', 'task.completed', 'task.updated'].sort(),
    )
  })

  it('при откате транзакции события нет', async () => {
    const task = await json<TaskView>(
      await key.call(app, 'POST', '/v1/tasks', {
        body: { typeId: typeA, startDate: '2026-12-12', ownerId: manager.id },
      }),
      201,
    )
    const failure = new Error('збій після запису події')
    await expect(
      withProject(h.appDb, projectA, async (trx) => {
        await emitTaskEvent({ db: trx, projectId: projectA, actorId: manager.id }, 'deleted', {
          id: task.id,
          deal_id: null,
          owner_id: manager.id,
        })
        throw failure
      }),
    ).rejects.toBe(failure)
    expect((await storedEvents(task.id)).map((e) => e.type)).toEqual(['task.created'])
  })

  it('отказ запроса (403, 422) события не оставляет', async () => {
    const task = await json<TaskView>(
      await key.call(app, 'POST', '/v1/tasks', {
        body: { typeId: typeA, startDate: '2026-12-13', ownerId: manager.id },
      }),
      201,
    )
    const disabled = await h.signIn()
    await h.addMember(projectA, disabled.id, 'manager')
    await h.owner
      .updateTable('project_member')
      .set({ disabled_at: new Date() })
      .where('project_id', '=', projectA)
      .where('user_id', '=', disabled.id)
      .execute()
    const refused = await key.call(app, 'PATCH', `/v1/tasks/${task.id}`, {
      body: { subject: 'Нова тема', ownerId: disabled.id },
    })
    expect(refused.status).toBe(422)
    const viewer = await manager.call(app, 'DELETE', `/v1/tasks/${task.id}`, { project: projectA })
    expect(viewer.status).toBe(403)
    expect((await storedEvents(task.id)).map((e) => e.type)).toEqual(['task.created'])
    const row = await h.owner
      .selectFrom('task')
      .select(['subject', 'deleted_at'])
      .where('id', '=', task.id)
      .executeTakeFirstOrThrow()
    expect(row).toEqual({ subject: 'Дзвінок (події)', deleted_at: null })
  })
})
