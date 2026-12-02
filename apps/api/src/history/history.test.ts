import { randomUUID } from 'node:crypto'
import { withProject } from '@alpi/db'
import { fullPermissions, IDEMPOTENT_REPLAYED_HEADER } from '@alpi/shared'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../app.ts'
import type { BulkActionRegistry } from '../bulk/registry.ts'
import type { BulkJobSummary } from '../bulk/routes.ts'
import { type BulkJobMessage, runBulkJob } from '../bulk/runner.ts'
import { DEAL_BULK_REGISTRY } from '../deals/bulk.ts'
import type { DealView } from '../deals/store.ts'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../testing/api-key.ts'
import {
  closeOperation,
  currentOperationId,
  describeOperation,
  UNDO_WINDOW_DAYS,
} from './operation.ts'

// Связь истории изменений с операцией (тикет crm-history/01) на настоящем PostgreSQL: API и
// исполнитель массовых операций ходят ролью приложения (член alpi_app, без BYPASSRLS), проверки —
// служебным подключением. Названия и имена — выдуманные.

/** Реестр массовых действий сделок. */
const ACTIONS: BulkActionRegistry = new Map(DEAL_BULK_REGISTRY)

const NEW_TABLES = [
  'history_operation',
  'history_operation_created',
  'history_operation_record',
] as const

interface Pipeline {
  id: string
  stages: string[]
}

describe('операция истории изменений', () => {
  let h: ApiHarness
  let app: ReturnType<typeof createApp>
  let admin: SignedInUser
  let projectA: string
  let projectB: string
  let pipelineA: Pipeline
  let pipelineB: Pipeline
  let keyA: KeyClient
  let keyB: KeyClient
  let counter = 0
  const queued: BulkJobMessage[] = []

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_history')
    app = createApp({
      auth: h.auth,
      db: h.appDb,
      bulk: {
        actions: ACTIONS,
        enqueue: async (_trx, message) => {
          queued.push(message)
        },
      },
    })
    admin = await h.signIn('owner')
    projectA = (await h.createProject(admin, 'Історія А')).id
    projectB = (await h.createProject(admin, 'Історія Б')).id
    pipelineA = await createPipeline(projectA)
    pipelineB = await createPipeline(projectB)
    keyA = await createApiKey(h, admin, projectA, await createRole(h, projectA, fullPermissions()))
    keyB = await createApiKey(h, admin, projectB, await createRole(h, projectB, fullPermissions()))
  })

  afterAll(async () => {
    await h?.stop()
  })

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return JSON.parse(text) as T
  }

  async function createPipeline(projectId: string): Promise<Pipeline> {
    const n = ++counter
    const { id } = await h.owner
      .insertInto('pipeline')
      .values({ project_id: projectId, code: `h${n}`, name: `Воронка ${n}`, position: n })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stages: string[] = []
    for (const [index, name] of ['Новий лід', 'Дзвінок'].entries()) {
      const stage = await h.owner
        .insertInto('stage')
        .values({ project_id: projectId, pipeline_id: id, name, position: index + 1 })
        .returning('id')
        .executeTakeFirstOrThrow()
      stages.push(stage.id)
    }
    return { id, stages }
  }

  /** `count` сделок служебным подключением (у каждой свой контакт): операции не оставляют. */
  async function seedDeals(projectId: string, pipeline: Pipeline, count: number) {
    const contacts = await h.owner
      .insertInto('contact')
      .values(
        Array.from({ length: count }, () => ({
          project_id: projectId,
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
          project_id: projectId,
          title: `Угода ${++counter}`,
          pipeline_id: pipeline.id,
          stage_id: pipeline.stages[0] ?? '',
          owner_id: admin.id,
          primary_contact_id: contact.id,
        })),
      )
      .returning('id')
      .execute()
    return rows.map((row) => row.id)
  }

  /** Новая сделка по ключу (с новым контактом): тело запроса. */
  const dealBody = (pipeline: Pipeline) => ({
    title: `Від автоматизації ${++counter}`,
    pipelineId: pipeline.id,
    contact: { firstName: `Новий клієнт ${counter}` },
  })

  async function operationCount(): Promise<number> {
    const row = await h.owner
      .selectFrom('history_operation')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .executeTakeFirstOrThrow()
    return Number(row.n)
  }

  /** id всех операций сейчас: отметка «до» для `newOperations`. */
  async function knownOperations(): Promise<Set<string>> {
    const rows = await h.owner.selectFrom('history_operation').select('id').execute()
    return new Set(rows.map((r) => r.id))
  }

  /** Операции, которых не было в `known`, в порядке создания. */
  async function newOperations(known: Set<string>) {
    const rows = await h.owner
      .selectFrom('history_operation')
      .selectAll()
      .orderBy('started_at')
      .execute()
    return rows.filter((r) => !known.has(r.id))
  }

  describe('изоляция проектов', () => {
    it('операции, созданное и затронутое проекта A не видны в контексте B без фильтра', async () => {
      const since = await knownOperations()
      const inA = await json<DealView>(
        await keyA.api('POST', '/v1/deals', { body: dealBody(pipelineA) }),
        201,
      )
      await json(
        await keyA.api('PATCH', `/v1/deals/${inA.id}`, { body: { title: 'Змінена назва А' } }),
      )
      const inB = await json<DealView>(
        await keyB.api('POST', '/v1/deals', { body: dealBody(pipelineB) }),
        201,
      )
      const created = await newOperations(since)
      expect(new Set(created.map((o) => o.project_id))).toEqual(new Set([projectA, projectB]))

      const seen = await withProject(h.appDb, projectB, async (trx) => ({
        operations: await trx.selectFrom('history_operation').select('project_id').execute(),
        created: await trx
          .selectFrom('history_operation_created')
          .select(['project_id', 'entity_id'])
          .execute(),
        records: await trx
          .selectFrom('history_operation_record')
          .select(['project_id', 'entity_id'])
          .execute(),
      }))
      for (const rows of Object.values(seen)) {
        expect(rows.length).toBeGreaterThan(0)
        expect(new Set(rows.map((r) => r.project_id))).toEqual(new Set([projectB]))
      }
      expect(seen.created.map((r) => r.entity_id)).toContain(inB.id)
      expect(seen.records.map((r) => r.entity_id)).not.toContain(inA.id)
    })

    it('change_log.operation_id не ссылается на операцию другого проекта', async () => {
      const since = await knownOperations()
      const dealA = await json<DealView>(
        await keyA.api('POST', '/v1/deals', { body: dealBody(pipelineA) }),
        201,
      )
      const [operationA] = (await newOperations(since)).filter((o) => o.project_id === projectA)
      expect(operationA).toBeDefined()
      const [dealB] = await seedDeals(projectB, pipelineB, 1)

      // Описание с id операции проекта A в транзакции проекта B: вставка истории — ошибка
      // внешнего ключа, а не строка B со ссылкой на операцию A.
      const refused = withProject(h.appDb, projectB, async (trx) => {
        await describeOperation(trx, {
          kind: 'api_key_request',
          id: operationA?.id ?? '',
          apiKeyId: keyB.id,
        })
        await trx
          .insertInto('change_log')
          .values({
            project_id: projectB,
            entity_type: 'deal',
            entity_id: dealB ?? '',
            field: 'title',
            before: JSON.stringify('Було'),
            after: JSON.stringify('Стало'),
          })
          .execute()
      })
      await expect(refused).rejects.toMatchObject({ code: '23503' })

      // Сам столбец — составной внешний ключ (project_id, operation_id): проверка в обход
      // триггера, служебным подключением.
      const direct = h.owner.transaction().execute(async (trx) => {
        await sql`alter table change_log disable trigger user`.execute(trx)
        await sql`
          insert into change_log (project_id, entity_type, entity_id, field, operation_id)
          values (${projectB}, 'deal', ${dealB}, 'title', ${operationA?.id})
        `.execute(trx)
      })
      await expect(direct).rejects.toMatchObject({
        code: '23503',
        constraint: 'change_log_operation_fkey',
      })
      expect(dealA.id).toBeTruthy()
    })
  })

  describe('массовая операция', () => {
    it('архив порциями — одна операция bulk; ручная правка той же сделки тем же человеком — без операции', async () => {
      const deals = await seedDeals(projectA, pipelineA, 5)
      const started = await json<BulkJobSummary>(
        await admin.call(app, 'POST', '/v1/bulk-jobs', {
          project: projectA,
          body: { action: 'deals.archive', selection: { ids: deals } },
        }),
        202,
      )
      const message = queued.find((m) => m.bulkJobId === started.id)
      expect(message).toBeDefined()
      await runBulkJob(h.appDb, ACTIONS, message as BulkJobMessage, { batchSize: 2 })

      const operations = await h.owner
        .selectFrom('history_operation')
        .selectAll()
        .where('bulk_job_id', '=', started.id)
        .execute()
      expect(operations).toHaveLength(1)
      const [operation] = operations
      expect(operation).toMatchObject({
        project_id: projectA,
        kind: 'bulk',
        actor_id: admin.id,
        api_key_id: null,
      })
      const job = await h.owner
        .selectFrom('bulk_job')
        .select(['status', 'finished_at'])
        .where('id', '=', started.id)
        .executeTakeFirstOrThrow()
      expect(job.status).toBe('done')
      expect(operation?.finished_at).toBeInstanceOf(Date)
      expect(
        (operation?.undo_until?.getTime() ?? 0) - (operation?.finished_at?.getTime() ?? 0),
      ).toBe(UNDO_WINDOW_DAYS * 24 * 60 * 60 * 1000)

      const history = await h.owner
        .selectFrom('change_log')
        .select(['entity_id', 'operation_id'])
        .where('entity_type', '=', 'deal')
        .where('entity_id', 'in', deals)
        .execute()
      expect(new Set(history.map((r) => r.entity_id))).toEqual(new Set(deals))
      expect(new Set(history.map((r) => r.operation_id))).toEqual(new Set([operation?.id]))

      const records = await h.owner
        .selectFrom('history_operation_record')
        .select(['entity_type', 'entity_id'])
        .where('operation_id', '=', operation?.id ?? '')
        .execute()
      expect(records.map((r) => `${r.entity_type}:${r.entity_id}`).sort()).toEqual(
        deals.map((id) => `deal:${id}`).sort(),
      )

      // Тот же человек в ту же минуту руками снимает архив со сделки — это не операция.
      const before = await operationCount()
      const deal = deals[0] ?? ''
      await json(
        await admin.call(app, 'POST', `/v1/deals/${deal}/unarchive`, { project: projectA }),
      )
      const manual = await h.owner
        .selectFrom('change_log')
        .select(['operation_id', 'actor_id'])
        .where('entity_id', '=', deal)
        .where('operation_id', 'is', null)
        .execute()
      expect(manual.length).toBeGreaterThan(0)
      expect(manual.every((r) => r.actor_id === admin.id)).toBe(true)
      expect(await operationCount()).toBe(before)
    })

    it('операция, остановленная целиком (failed), закрывается', async () => {
      const deals = await seedDeals(projectA, pipelineA, 3)
      const started = await json<BulkJobSummary>(
        await admin.call(app, 'POST', '/v1/bulk-jobs', {
          project: projectA,
          body: { action: 'deals.archive', selection: { ids: deals } },
        }),
        202,
      )
      const message = queued.find((m) => m.bulkJobId === started.id) as BulkJobMessage
      // Первая порция проходит; потом инициатора блокируют — операция останавливается целиком.
      const controller = new AbortController()
      await expect(
        runBulkJob(
          h.appDb,
          new Map(
            [...DEAL_BULK_REGISTRY].map(([name, action]) => [
              name,
              {
                ...action,
                async apply(trx, id, ctx) {
                  await action.apply(trx, id, ctx)
                  controller.abort()
                },
              },
            ]),
          ),
          message,
          { batchSize: 1, signal: controller.signal },
        ),
      ).rejects.toThrow()
      await h.owner.updateTable('user').set({ banned: true }).where('id', '=', admin.id).execute()
      try {
        await runBulkJob(h.appDb, ACTIONS, message, { batchSize: 1 })
      } finally {
        await h.owner
          .updateTable('user')
          .set({ banned: false })
          .where('id', '=', admin.id)
          .execute()
      }
      const job = await h.owner
        .selectFrom('bulk_job')
        .select(['status', 'processed'])
        .where('id', '=', started.id)
        .executeTakeFirstOrThrow()
      expect(job).toEqual({ status: 'failed', processed: 1 })
      const operation = await h.owner
        .selectFrom('history_operation')
        .select(['finished_at', 'undo_until'])
        .where('bulk_job_id', '=', started.id)
        .executeTakeFirstOrThrow()
      expect(operation.finished_at).toBeInstanceOf(Date)
      expect(operation.undo_until).toBeInstanceOf(Date)
    })
  })

  describe('запрос ключа API', () => {
    it('изменяющий запрос — одна операция api_key_request; созданное — в created и record', async () => {
      let since = await knownOperations()
      const deal = await json<DealView>(
        await keyA.api('POST', '/v1/deals', { body: dealBody(pipelineA) }),
        201,
      )
      const [dealOperation, ...extra] = await newOperations(since)
      expect(extra).toEqual([])
      expect(dealOperation).toMatchObject({
        project_id: projectA,
        kind: 'api_key_request',
        api_key_id: keyA.id,
        actor_id: null,
        bulk_job_id: null,
      })
      expect(dealOperation?.finished_at).toBeInstanceOf(Date)
      expect(await createdBy(dealOperation?.id)).toEqual(
        expect.arrayContaining([`deal:${deal.id}`, `contact:${deal.primaryContactId}`]),
      )
      expect(await touchedBy(dealOperation?.id)).toEqual(
        expect.arrayContaining([`deal:${deal.id}`, `contact:${deal.primaryContactId}`]),
      )

      since = await knownOperations()
      const note = await json<{ id: string }>(
        await keyA.api('POST', `/v1/deals/${deal.id}/notes`, { body: { text: 'Дзвінок о 10:00' } }),
        201,
      )
      const [noteOperation, ...extraNote] = await newOperations(since)
      expect(extraNote).toEqual([])
      expect(noteOperation).toMatchObject({ kind: 'api_key_request', api_key_id: keyA.id })
      expect(await createdBy(noteOperation?.id)).toEqual([`note:${note.id}`])
      expect(await touchedBy(noteOperation?.id)).toEqual([`note:${note.id}`])

      // Изменение поля ключом: строка истории — с операцией запроса, сделка — в затронутых.
      since = await knownOperations()
      await json(await keyA.api('PATCH', `/v1/deals/${deal.id}`, { body: { title: 'Нова назва' } }))
      const [patchOperation] = await newOperations(since)
      const rows = await h.owner
        .selectFrom('change_log')
        .select(['operation_id', 'actor_api_key_id'])
        .where('entity_id', '=', deal.id)
        .where('field', '=', 'title')
        .execute()
      expect(rows).toEqual([{ operation_id: patchOperation?.id, actor_api_key_id: keyA.id }])
      expect(await touchedBy(patchOperation?.id)).toEqual([`deal:${deal.id}`])
    })

    it('ответ 4xx без записей, повтор по Idempotency-Key и GET операции не оставляют', async () => {
      const before = await operationCount()
      const refused = await keyA.api('POST', '/v1/deals', { body: dealBody(pipelineB) })
      expect(refused.status).toBe(404)
      expect(await operationCount()).toBe(before)

      expect((await keyA.api('GET', '/v1/deals?limit=5')).status).toBe(200)
      expect(await operationCount()).toBe(before)

      const idempotencyKey = randomUUID()
      const body = dealBody(pipelineA)
      const first = await keyA.api('POST', '/v1/deals', {
        body,
        headers: { 'Idempotency-Key': idempotencyKey },
      })
      expect(first.status).toBe(201)
      expect(await operationCount()).toBe(before + 1)
      const replay = await keyA.api('POST', '/v1/deals', {
        body,
        headers: { 'Idempotency-Key': idempotencyKey },
      })
      expect(replay.status).toBe(201)
      expect(replay.headers.get(IDEMPOTENT_REPLAYED_HEADER)).toBe('true')
      expect(await operationCount()).toBe(before + 1)
    })
  })

  describe('окончательное удаление из корзины', () => {
    it('стирает историю сделки, затронутой операцией, но строка затронутого остаётся', async () => {
      const [deal] = await seedDeals(projectA, pipelineA, 1)
      const since = await knownOperations()
      await json(await keyA.api('PATCH', `/v1/deals/${deal}`, { body: { title: 'До корзини' } }))
      const [operation] = await newOperations(since)
      expect(await touchedBy(operation?.id)).toEqual([`deal:${deal}`])

      await h.owner
        .updateTable('deal')
        .set({ deleted_at: new Date() })
        .where('id', '=', deal ?? '')
        .execute()
      await withProject(h.appDb, projectA, (trx) =>
        sql`select purge_from_trash('deal', ${deal}::uuid)`.execute(trx),
      )

      const history = await h.owner
        .selectFrom('change_log')
        .select('id')
        .where('entity_id', '=', deal ?? '')
        .execute()
      expect(history).toEqual([])
      expect(await touchedBy(operation?.id)).toEqual([`deal:${deal}`])
    })
  })

  describe('права роли приложения', () => {
    it('нет UPDATE на change_log и DELETE на новых таблицах; у операции меняются только конец, undo_until и undone_by', async () => {
      const table = async (name: string, privilege: string) =>
        (
          await sql<{
            ok: boolean
          }>`select has_table_privilege('alpi_app', ${name}, ${privilege}) as ok`.execute(h.owner)
        ).rows[0]?.ok
      const column = async (name: string, col: string, privilege: string) =>
        (
          await sql<{
            ok: boolean
          }>`select has_column_privilege('alpi_app', ${name}, ${col}, ${privilege}) as ok`.execute(
            h.owner,
          )
        ).rows[0]?.ok

      expect(await table('change_log', 'UPDATE')).toBe(false)
      expect(await column('change_log', 'operation_id', 'UPDATE')).toBe(false)
      expect(await table('change_log', 'DELETE')).toBe(false)
      for (const name of NEW_TABLES) {
        expect([name, await table(name, 'DELETE')]).toEqual([name, false])
        expect([name, await table(name, 'TRUNCATE')]).toEqual([name, false])
        // Вставляют только функции миграции (SECURITY DEFINER) из триггеров.
        expect([name, await table(name, 'INSERT')]).toEqual([name, false])
      }
      for (const name of ['history_operation_created', 'history_operation_record']) {
        expect([name, await table(name, 'UPDATE')]).toEqual([name, false])
      }
      const updatable = await sql<{ column_name: string }>`
        select column_name from information_schema.column_privileges
        where grantee = 'alpi_app' and table_name = 'history_operation'
          and privilege_type = 'UPDATE'
        order by column_name
      `.execute(h.owner)
      expect(updatable.rows.map((r) => r.column_name)).toEqual([
        'finished_at',
        'undo_until',
        'undone_by',
      ])
    })

    it('операцию не записать напрямую; undone_by — только откат; undo_until — ровно конец + 30 суток', async () => {
      const since = await knownOperations()
      for (let i = 0; i < 2; i++) {
        await json(await keyA.api('POST', '/v1/deals', { body: dealBody(pipelineA) }), 201)
      }
      const [operation, other] = await newOperations(since)
      expect(other).toBeDefined()
      const id = operation?.id ?? ''

      const forged = withProject(h.appDb, projectA, (trx) =>
        trx
          .insertInto('history_operation')
          .values({
            id: randomUUID(),
            project_id: projectA,
            kind: 'api_key_request',
            api_key_id: keyA.id,
          })
          .execute(),
      )
      await expect(forged).rejects.toMatchObject({ code: '42501' })
      const forgedRecord = withProject(h.appDb, projectA, (trx) =>
        trx
          .insertInto('history_operation_record')
          .values({
            project_id: projectA,
            operation_id: id,
            entity_type: 'deal',
            entity_id: randomUUID(),
          })
          .execute(),
      )
      await expect(forgedRecord).rejects.toMatchObject({ code: '42501' })

      // Ссылка undone_by на операцию не вида undo (здесь — запрос ключа) — ошибка внешнего ключа.
      const notUndo = withProject(h.appDb, projectA, (trx) =>
        trx
          .updateTable('history_operation')
          .set({ undone_by: other?.id ?? '' })
          .where('id', '=', id)
          .execute(),
      )
      await expect(notUndo).rejects.toMatchObject({ code: '23503' })

      const longer = withProject(h.appDb, projectA, (trx) =>
        trx
          .updateTable('history_operation')
          .set({ undo_until: sql`finished_at + interval '31 days'` })
          .where('id', '=', id)
          .execute(),
      )
      await expect(longer).rejects.toMatchObject({
        code: '23514',
        constraint: 'history_operation_undo_until',
      })
    })
  })

  describe('функции модуля history', () => {
    it('описание без записей операции не оставляет; currentOperationId — id описания; closeOperation без операции — ничего', async () => {
      const before = await operationCount()
      const id = randomUUID()
      const seen = await withProject(h.appDb, projectA, async (trx) => {
        const empty = await currentOperationId(trx)
        await describeOperation(trx, { kind: 'api_key_request', id, apiKeyId: keyA.id })
        const current = await currentOperationId(trx)
        await closeOperation(trx, { id })
        return { empty, current }
      })
      expect(seen).toEqual({ empty: null, current: id })
      expect(await operationCount()).toBe(before)
      // Описание живёт до конца транзакции.
      expect(await withProject(h.appDb, projectA, currentOperationId)).toBeNull()
    })
  })

  async function createdBy(operationId: string | undefined): Promise<string[]> {
    // Операции нет — и созданного с затронутым нет (а не ошибка запроса с пустым uuid).
    if (operationId === undefined) return []
    const rows = await h.owner
      .selectFrom('history_operation_created')
      .select(['entity_type', 'entity_id'])
      .where('operation_id', '=', operationId)
      .execute()
    return rows.map((r) => `${r.entity_type}:${r.entity_id}`).sort()
  }

  async function touchedBy(operationId: string | undefined): Promise<string[]> {
    // Операции нет — и созданного с затронутым нет (а не ошибка запроса с пустым uuid).
    if (operationId === undefined) return []
    const rows = await h.owner
      .selectFrom('history_operation_record')
      .select(['entity_type', 'entity_id'])
      .where('operation_id', '=', operationId)
      .execute()
    return rows.map((r) => `${r.entity_type}:${r.entity_id}`).sort()
  }
})
