import { randomUUID } from 'node:crypto'
import { type Database, withProject } from '@alpi/db'
import { eventBodyProblem, fullPermissions } from '@alpi/shared'
import { sql, type Transaction } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../../app.ts'
import type { BulkActionRegistry } from '../../bulk/registry.ts'
import type { BulkJobSummary } from '../../bulk/routes.ts'
import { type BulkJobMessage, failBulkJob, runBulkJob } from '../../bulk/runner.ts'
import { type ChangeAuthor, recordChanges } from '../../change-log/record.ts'
import { DEAL_BULK_REGISTRY } from '../../deals/bulk.ts'
import { type DealEventState, emitDealChanges } from '../../events/deal-events.ts'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../../testing/api-harness.ts'
import { createApiKey, createRole } from '../../testing/api-key.ts'
import { closeOperation, describeOperation, type UndoTarget } from '../operation.ts'
import { HISTORY_UNDO_ACTION, undoBulkAction } from './action.ts'
import { startUndo } from './engine.ts'
import { RECORD_UNDO_PARTS } from './records.ts'
import { buildUndoRegistry, type UndoHandlerPart, type UndoRegistry } from './registry.ts'

// События отката (тикет crm-history/06) на настоящем PostgreSQL: обычные события изменений,
// записанные откатом, — с полем `reason`, и одно `operation.undone` в конце отката той же
// транзакцией. Названия и имена — выдуманные.
//
// Тестовая часть обработчика сделки возвращает поле `archivedAt` так, как это делают обработчики
// массовых действий (тикет 04): история от имени откатывающего и обычные события сделки
// (emitDealChanges) той же транзакцией.

const iso = (value: Date | string | null) => (value === null ? null : new Date(value).toISOString())

/** Что из сделки нужно событиям (DealEventState). */
const EVENT_COLUMNS = [
  'id',
  'pipeline_id',
  'stage_id',
  'status',
  'lost_reason_id',
  'owner_id',
  'archived_at',
] as const

/** Тестовая часть: снять или поставить архив, с историей и событиями от имени откатывающего. */
const TEST_DEAL_ARCHIVE: UndoHandlerPart = {
  entityType: 'deal',
  fields: new Set(['archivedAt']),
  async revert(trx, id, values, ctx) {
    for (const { value } of values) {
      const before: DealEventState = await trx
        .selectFrom('deal')
        .select(EVENT_COLUMNS)
        .where('id', '=', id)
        .executeTakeFirstOrThrow()
      const { archived_at } = await trx
        .updateTable('deal')
        .set({ archived_at: value === null ? null : String(value) })
        .where('id', '=', id)
        .returning('archived_at')
        .executeTakeFirstOrThrow()
      const author: ChangeAuthor = { db: trx, projectId: ctx.projectId, actorId: ctx.actorId }
      await recordChanges(author, { type: 'deal', id }, [
        { field: 'archivedAt', before: iso(before.archived_at), after: iso(archived_at) },
      ])
      await emitDealChanges(author, before, { ...before, archived_at })
    }
  },
}

const REGISTRY: UndoRegistry = buildUndoRegistry([...RECORD_UNDO_PARTS, TEST_DEAL_ARCHIVE])

interface EventRow {
  id: string
  type: string
  entity_type: string
  entity_id: string
  created_at: Date
  body: Record<string, unknown>
}

type Data = Record<string, unknown>

const dataOf = (event: EventRow) => (event.body as { data: Data }).data

describe('события отката', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let projectA: string
  let pipeline: { id: string; stage: string }
  let fullRole: string
  let actions: BulkActionRegistry
  let app: ReturnType<typeof createApp>
  let counter = 0
  const queued: BulkJobMessage[] = []
  const enqueue = async (_trx: Transaction<Database>, message: BulkJobMessage) => {
    queued.push(message)
  }
  /** id событий, уже показанных newEvents. */
  const seen = new Set<string>()

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_undo_events')
    actions = new Map([...DEAL_BULK_REGISTRY, [HISTORY_UNDO_ACTION, undoBulkAction(REGISTRY)]])
    app = createApp({ auth: h.auth, db: h.appDb, bulk: { actions, enqueue } })
    admin = await h.signIn('owner')
    projectA = (await h.createProject(admin, 'Події відкату')).id
    const { id } = await h.owner
      .insertInto('pipeline')
      .values({ project_id: projectA, code: 'undo_events', name: 'Воронка подій', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stage = await h.owner
      .insertInto('stage')
      .values({ project_id: projectA, pipeline_id: id, name: 'Новий лід', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    pipeline = { id, stage: stage.id }
    fullRole = await createRole(h, projectA, fullPermissions())
  })

  afterAll(async () => {
    await h?.stop()
  })

  /** `count` сделок служебным подключением (у каждой свой контакт): ни операций, ни событий. */
  async function seedDeals(count: number): Promise<string[]> {
    const contacts = await h.owner
      .insertInto('contact')
      .values(
        Array.from({ length: count }, () => ({
          project_id: projectA,
          first_name: `Клієнт${++counter}`,
          last_name: 'Вигаданий',
        })),
      )
      .returning('id')
      .execute()
    const rows = await h.owner
      .insertInto('deal')
      .values(
        contacts.map((contact) => ({
          project_id: projectA,
          title: `Угода ${++counter}`,
          pipeline_id: pipeline.id,
          stage_id: pipeline.stage,
          owner_id: admin.id,
          primary_contact_id: contact.id,
        })),
      )
      .returning('id')
      .execute()
    return rows.map((r) => r.id)
  }

  /** События проекта A, появившиеся с прошлого вызова, в порядке записи. */
  async function newEvents(): Promise<EventRow[]> {
    const rows = await h.owner
      .selectFrom('webhook_event')
      .select(['id', 'type', 'entity_type', 'entity_id', 'created_at', 'body'])
      .where('project_id', '=', projectA)
      .orderBy('occurred_at')
      .orderBy('id')
      .execute()
    const fresh = rows.filter((row) => !seen.has(row.id))
    for (const row of fresh) {
      seen.add(row.id)
      // Каждое тело проходит схему своего типа из каталога.
      expect(eventBodyProblem(row.body), row.type).toBeNull()
    }
    return fresh as EventRow[]
  }

  /** Массовый архив сделок `ids` до конца; id его операции истории. */
  async function bulkArchive(ids: readonly string[]): Promise<string> {
    const res = await admin.call(app, 'POST', '/v1/bulk-jobs', {
      project: projectA,
      body: { action: 'deals.archive', selection: { ids } },
    })
    expect(res.status, await res.clone().text()).toBe(202)
    const job = (await res.json()) as BulkJobSummary
    const message = queued.find((m) => m.bulkJobId === job.id)
    await runBulkJob(h.appDb, actions, message as BulkJobMessage)
    const op = await h.owner
      .selectFrom('history_operation')
      .select('id')
      .where('bulk_job_id', '=', job.id)
      .executeTakeFirstOrThrow()
    return op.id
  }

  /**
   * Архив сделки `id` запросом ключа `apiKeyId` — операция `api_key_request` (описание до первой
   * записи, закрытие после), история и событие от имени ключа, как у маршрута по ключу.
   */
  async function keyArchive(apiKeyId: string, id: string): Promise<string> {
    const operationId = randomUUID()
    await withProject(h.appDb, projectA, async (trx) => {
      await describeOperation(trx, { kind: 'api_key_request', id: operationId, apiKeyId })
      const before: DealEventState = await trx
        .selectFrom('deal')
        .select(EVENT_COLUMNS)
        .where('id', '=', id)
        .executeTakeFirstOrThrow()
      const { archived_at } = await trx
        .updateTable('deal')
        .set({ archived_at: sql`now()` })
        .where('id', '=', id)
        .returning('archived_at')
        .executeTakeFirstOrThrow()
      const author: ChangeAuthor = {
        db: trx,
        projectId: projectA,
        actorId: null,
        actorApiKeyId: apiKeyId,
      }
      await recordChanges(author, { type: 'deal', id }, [
        { field: 'archivedAt', before: null, after: iso(archived_at) },
      ])
      await emitDealChanges(author, before, { ...before, archived_at })
      await closeOperation(trx, { id: operationId })
    })
    return operationId
  }

  /** Запустить откат `target` от имени администратора; id отката и его задачи. */
  async function startAs(target: UndoTarget) {
    const result = await withProject(h.appDb, projectA, (trx) =>
      startUndo(trx, REGISTRY, { actorId: admin.id, target }, enqueue),
    )
    if (!result.ok) throw new Error(`откат не запущен: ${result.status} ${result.code}`)
    return result.value
  }

  /** Откат `target` до конца порциями по 2; id отката. */
  async function undo(target: UndoTarget): Promise<string> {
    const run = await startAs(target)
    const message = queued.find((m) => m.bulkJobId === run.bulkJobId)
    await runBulkJob(h.appDb, actions, message as BulkJobMessage, { batchSize: 2 })
    return run.undoId
  }

  it('откат массового архива: deal.unarchived по каждой вернувшейся с reason, одно operation.undone с числами той же транзакцией; снятие архива руками — без reason', async () => {
    const [first, second, byHand] = await seedDeals(3)
    const operationId = await bulkArchive([first ?? '', second ?? '', byHand ?? ''])
    const archived = await newEvents()
    expect(archived.map((e) => e.type)).toEqual(Array(3).fill('deal.archived'))
    for (const event of archived) expect(dataOf(event)).not.toHaveProperty('reason')

    // Снятие архива руками — обычное событие без reason; поле уже не операции — пропуск.
    const res = await admin.api('POST', `/v1/deals/${byHand}/unarchive`, { project: projectA })
    expect(res.status, await res.text()).toBe(200)
    const [manual, ...restManual] = await newEvents()
    expect(restManual).toEqual([])
    expect(manual?.type).toBe('deal.unarchived')
    expect(dataOf(manual as EventRow)).not.toHaveProperty('reason')

    const undoId = await undo({ operationId })
    const events = await newEvents()
    expect(events.map((e) => e.type)).toEqual([
      'deal.unarchived',
      'deal.unarchived',
      'operation.undone',
    ])
    const reason = { type: 'undo', operation_id: operationId, undo_id: undoId }
    const unarchived = events.slice(0, 2).map(dataOf)
    expect(unarchived.map((d) => d.deal_id).sort()).toEqual([first, second].sort())
    for (const data of unarchived) {
      expect(data.reason).toEqual(reason)
      expect(data.actor).toEqual({ type: 'user', id: admin.id })
    }

    const undone = events[2] as EventRow
    const { event_id, project_id, ...data } = dataOf(undone)
    expect(event_id).toBe(undone.id)
    expect(project_id).toBe(projectA)
    expect(data).toEqual({
      undo_id: undoId,
      operation_id: operationId,
      kind: 'bulk',
      api_key_id: null,
      period_from: null,
      period_to: null,
      reverted: 2,
      skipped: 1,
      actor: { type: 'user', id: admin.id },
      reason,
    })
    // Сущность события — откат.
    expect(undone).toMatchObject({ entity_type: 'operation', entity_id: undoId })
    // Та же транзакция, что закрывает откат: now() транзакции — и время записи события, и конец
    // операции отката.
    const closed = await h.owner
      .selectFrom('history_operation')
      .select('finished_at')
      .where('id', '=', undoId)
      .executeTakeFirstOrThrow()
    expect(closed.finished_at).toEqual(undone.created_at)
  })

  it('откат ключа за период: одно operation.undone с id ключа и периодом; события изменений — с reason без operation_id', async () => {
    const key = await createApiKey(h, admin, projectA, fullRole)
    const deals = await seedDeals(2)
    const from = new Date(Date.now() - 60 * 60 * 1000)
    for (const id of deals) await keyArchive(key.id, id)
    const to = new Date(Date.now() + 60 * 1000)
    const byKey = await newEvents()
    expect(byKey.map((e) => e.type)).toEqual(['deal.archived', 'deal.archived'])
    for (const event of byKey) {
      expect(dataOf(event)).not.toHaveProperty('reason')
      expect(dataOf(event).actor).toEqual({ type: 'api_key', id: key.id })
    }

    const undoId = await undo({ apiKeyId: key.id, from, to })
    const events = await newEvents()
    expect(events.map((e) => e.type)).toEqual([
      'deal.unarchived',
      'deal.unarchived',
      'operation.undone',
    ])
    const reason = { type: 'undo', operation_id: null, undo_id: undoId }
    for (const event of events.slice(0, 2)) expect(dataOf(event).reason).toEqual(reason)
    const undone = dataOf(events[2] as EventRow)
    expect(undone).toMatchObject({
      undo_id: undoId,
      operation_id: null,
      kind: 'api_key',
      api_key_id: key.id,
      period_from: from.toISOString(),
      period_to: to.toISOString(),
      reverted: 2,
      skipped: 0,
      reason,
    })
  })

  it('откат одного запроса ключа: operation.undone вида api_key с id операции и ключа, без периода', async () => {
    const key = await createApiKey(h, admin, projectA, fullRole)
    const [id] = await seedDeals(1)
    const operationId = await keyArchive(key.id, id ?? '')
    await newEvents()

    const undoId = await undo({ operationId })
    const events = await newEvents()
    expect(events.map((e) => e.type)).toEqual(['deal.unarchived', 'operation.undone'])
    const reason = { type: 'undo', operation_id: operationId, undo_id: undoId }
    expect(dataOf(events[0] as EventRow).reason).toEqual(reason)
    expect(dataOf(events[1] as EventRow)).toMatchObject({
      undo_id: undoId,
      operation_id: operationId,
      kind: 'api_key',
      api_key_id: key.id,
      period_from: null,
      period_to: null,
      reverted: 1,
      skipped: 0,
    })
  })

  it('откат, остановленный целиком, operation.undone не пишет; события того, что он успел вернуть, — с reason', async () => {
    const deals = await seedDeals(3)
    const operationId = await bulkArchive(deals)
    await newEvents()
    const run = await startAs({ operationId })
    // Одна порция по одной записи — и обработчик остановлен; потом откат останавливают целиком.
    const stop = new AbortController()
    stop.abort()
    await expect(
      runBulkJob(
        h.appDb,
        actions,
        { projectId: projectA, bulkJobId: run.bulkJobId },
        { batchSize: 1, signal: stop.signal },
      ),
    ).rejects.toThrow(/обработчик остановлен/)
    await withProject(h.appDb, projectA, (trx) =>
      failBulkJob(trx, run.bulkJobId, 'PROCESSING_FAILED'),
    )

    const events = await newEvents()
    expect(events.map((e) => e.type)).toEqual(['deal.unarchived'])
    expect(dataOf(events[0] as EventRow).reason).toEqual({
      type: 'undo',
      operation_id: operationId,
      undo_id: run.undoId,
    })
  })
})
