import { randomUUID } from 'node:crypto'
import { type Database, withProject } from '@alpi/db'
import { fullPermissions } from '@alpi/shared'
import { sql, type Transaction } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../app.ts'
import type { BulkAction, BulkActionRegistry, BulkContext } from '../bulk/registry.ts'
import type { BulkJobSummary } from '../bulk/routes.ts'
import { type BulkJobMessage, runBulkJob } from '../bulk/runner.ts'
import { UNDO_REGISTRY } from '../history/bulk-undo/registry.ts'
import { closeOperation, describeOperation } from '../history/operation.ts'
import type { UndoProgress, UndoStartedResponse } from '../history/routes.ts'
import { HISTORY_UNDO_ACTION, undoBulkAction } from '../history/undo/action.ts'
import { buildFieldIndex } from '../jobs/field-index.ts'
import {
  type ApiHarness,
  type Method,
  type SignedInUser,
  startApiHarness,
} from '../testing/api-harness.ts'
import { createApiKey, createRole } from '../testing/api-key.ts'
import { DEAL_BULK_REGISTRY } from './bulk.ts'
import { TRANSFER_DEALS_ACTION, transferDeals } from './transfer.ts'

// Блокировки массовых операций со сделками (тикет crm-build/25). В CI архивация 20 сделок потеряла
// 15: задача field-index (jobs/field-index.ts) держала сделки проекта FOR SHARE по порядку id, а
// порция брала их по одной в порядке списка — новые первыми. На настоящем PostgreSQL, ролью
// приложения, каждая сторона — своим соединением. Имена вымышленные.

describe('массовые операции со сделками: блокировки', () => {
  let h: ApiHarness
  let app: ReturnType<typeof createApp>
  let actions: BulkActionRegistry
  let project: string
  let pipeline: string
  let stages: string[]
  let fieldGroup: string
  let admin: SignedInUser
  let from: SignedInUser
  let to: SignedInUser
  let counter = 0
  /** Что выполнить в `apply` после самой записи: так тест создаёт конфликт внутри записи. */
  let afterApply: ((trx: Transaction<Database>, id: string) => Promise<void>) | undefined
  const queued: BulkJobMessage[] = []

  const hooked = (action: BulkAction): BulkAction => ({
    ...action,
    async apply(trx, id, ctx) {
      await action.apply(trx, id, ctx)
      await afterApply?.(trx, id)
    },
  })

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_bulk_locks')
    const deals = UNDO_REGISTRY.get('deal')
    if (!deals?.revert) throw new Error('у отката нет обработчика сделки')
    const undoHandlers = new Map(UNDO_REGISTRY).set('deal', {
      ...deals,
      async revert(trx, id, values, ctx) {
        await deals.revert?.(trx, id, values, ctx)
        await afterApply?.(trx, id)
      },
    })
    actions = new Map([
      [TRANSFER_DEALS_ACTION, hooked(transferDeals)],
      ...DEAL_BULK_REGISTRY.map(([code, action]) => [code, hooked(action)] as const),
      [HISTORY_UNDO_ACTION, undoBulkAction(undoHandlers)],
    ])
    const enqueue = async (_trx: Transaction<Database>, message: BulkJobMessage) => {
      queued.push(message)
    }
    app = createApp({ auth: h.auth, db: h.appDb, bulk: { actions, enqueue } })
    admin = await h.signIn('owner')
    project = (await h.createProject(admin, 'Блокування')).id
    from = await h.signIn()
    to = await h.signIn()
    for (const user of [from, to]) await h.addMember(project, user.id, 'manager')
    pipeline = (
      await h.owner
        .insertInto('pipeline')
        .values({ project_id: project, code: 'locks', name: 'Продажі', position: 1 })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id
    stages = []
    for (const position of [1, 2]) {
      const stage = await h.owner
        .insertInto('stage')
        .values({ project_id: project, pipeline_id: pipeline, name: `Етап ${position}`, position })
        .returning('id')
        .executeTakeFirstOrThrow()
      stages.push(stage.id)
    }
    fieldGroup = (
      await h.owner
        .insertInto('field_group')
        .values({ project_id: project, entity: 'deal', name_uk: 'Поля' })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id
  })

  afterAll(async () => {
    await h?.stop()
  })

  // ---- Данные --------------------------------------------------------------------------------

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return JSON.parse(text) as T
  }

  const call = (method: Method, path: string, body?: unknown) =>
    admin.call(app, method, path, { project, ...(body === undefined ? {} : { body }) })

  /** Сделки ответственного `from` по возрастанию id. */
  async function newDeals(count: number, archived = false): Promise<string[]> {
    const ids: string[] = []
    for (let i = 0; i < count; i++) {
      const contact = await h.owner
        .insertInto('contact')
        .values({ project_id: project, first_name: `Клієнт${++counter}` })
        .returning('id')
        .executeTakeFirstOrThrow()
      const deal = await h.owner
        .insertInto('deal')
        .values({
          project_id: project,
          title: `Угода ${counter}`,
          pipeline_id: pipeline,
          stage_id: stages[0] ?? '',
          owner_id: from.id,
          primary_contact_id: contact.id,
          archived_at: archived ? new Date() : null,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      ids.push(deal.id)
    }
    return ids.sort()
  }

  /** Новое поле «часто фильтруют»: его копию строит задача field-index. */
  async function pendingField(): Promise<string> {
    const field = await h.owner
      .insertInto('field_definition')
      .values({
        project_id: project,
        entity: 'deal',
        group_id: fieldGroup,
        code: `pole_${++counter}`,
        name_uk: `Поле ${counter}`,
        type: 'text',
        is_frequently_filtered: true,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return field.id
  }

  async function start(action: string, ids: string[], params: Record<string, unknown> = {}) {
    const job = await json<BulkJobSummary>(
      await call('POST', '/v1/bulk-jobs', { action, selection: { ids }, params }),
      202,
    )
    return job.id
  }

  const run = (bulkJobId: string) => runBulkJob(h.appDb, actions, { projectId: project, bulkJobId })

  const progressOf = (bulkJobId: string) =>
    h.owner
      .selectFrom('bulk_job')
      .select(['status', 'processed', 'failed'])
      .where('id', '=', bulkJobId)
      .executeTakeFirstOrThrow()

  /** Сколько раз у сделки записано поле `field` в истории и событие `event`. */
  async function written(id: string, field: string, event: string) {
    const changes = await h.owner
      .selectFrom('change_log')
      .select('id')
      .where('entity_id', '=', id)
      .where('field', '=', field)
      .execute()
    const events = await h.owner
      .selectFrom('webhook_event')
      .select('id')
      .where('entity_id', '=', id)
      .where('type', '=', event as never)
      .execute()
    return { changes: changes.length, events: events.length }
  }

  /** Ждёт, пока блокировку ждут `count` запросов, — не дольше 10 секунд. */
  async function lockWaiters(count: number) {
    const deadline = Date.now() + 10_000
    for (;;) {
      const { rows } = await sql<{ waiting: number }>`
        select count(*)::int as waiting from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'
      `.execute(h.owner)
      if ((rows[0]?.waiting ?? 0) >= count) return
      if (Date.now() > deadline) throw new Error('запрос не дошёл до блокировки')
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
  }

  // ---- Найденная пара: порция и field-index ----------------------------------------------------

  it.each([
    ['deals.archive', {}, false],
    ['deals.unarchive', {}, true],
    ['deals.stage', { stageId: () => stages[1] }, false],
    ['deals.trash', {}, false],
    ['deals.assign', { ownerId: () => to.id }, false],
    ['deals.assign', { ownerId: () => null }, false],
    [TRANSFER_DEALS_ACTION, { fromUserId: () => from.id, toUserId: () => null }, false],
  ] as [string, Record<string, () => unknown>, boolean][])(
    '%s (%#): field-index держит сделки по порядку id, порция идёт с конца — обработано всё, ошибок 0',
    async (action, params, archived) => {
      const ids = await newDeals(3, archived)
      const fieldId = await pendingField()
      const values = Object.fromEntries(Object.entries(params).map(([k, v]) => [k, v()]))
      const job = await start(action, [...ids].reverse(), values)
      let indexing: Promise<unknown> | undefined
      let running: Promise<unknown> | undefined
      // Средняя сделка занята: field-index держит первую и ждёт её. Порция без общего порядка
      // тем временем взяла бы последнюю.
      await h.owner.transaction().execute(async (trx) => {
        await trx
          .selectFrom('deal')
          .select('id')
          .where('id', '=', ids[1] ?? '')
          .forUpdate()
          .execute()
        indexing = buildFieldIndex(h.appDb, { projectId: project, fieldId })
        await lockWaiters(1)
        running = run(job)
        await lockWaiters(2)
      })
      expect(await indexing).toBe('ready')
      await running
      expect(await progressOf(job)).toEqual({ status: 'done', processed: 3, failed: 0 })
    },
  )

  // ---- Отмена изменений ключа: сделки строк товаров, заметок и файлов -------------------------

  type Attached = 'deal_product' | 'note' | 'file'

  /**
   * Вложения `ids` к сделкам `dealIds` (по одному), созданные одним запросом ключа API. Строки —
   * служебным подключением: id заметки приложению не дан.
   */
  async function attachByKey(table: Attached, ids: readonly string[], dealIds: readonly string[]) {
    const key = await createApiKey(
      h,
      admin,
      project,
      await createRole(h, project, fullPermissions()),
    )
    const product = await h.owner
      .insertInto('product')
      .values({ project_id: project, name: `Товар ${++counter}` })
      .returning('id')
      .executeTakeFirstOrThrow()
    await withProject(h.owner, project, async (trx) => {
      const operation = randomUUID()
      await describeOperation(trx, { kind: 'api_key_request', id: operation, apiKeyId: key.id })
      for (const [index, id] of ids.entries()) {
        const row = { id, project_id: project, deal_id: dealIds[index] ?? '' }
        if (table === 'deal_product') {
          await trx
            .insertInto('deal_product')
            .values({ ...row, product_id: product.id, quantity: 1, unit_price: 10 })
            .execute()
        } else if (table === 'note') {
          await trx
            .insertInto('note')
            .values({ ...row, text: 'Дзвінок', author_id: null, author_api_key_id: key.id })
            .execute()
        } else {
          await trx
            .insertInto('file')
            .values({
              ...row,
              name: 'договір.pdf',
              content_type: 'application/pdf',
              size: 10,
              storage_key: `${project}/${id}`,
              author_id: admin.id,
            })
            .execute()
        }
      }
      await closeOperation(trx, { id: operation })
    })
    return key.id
  }

  /** Запускает отмену ключа, чьи вложения стоят так: первым по id — вложение последней сделки. */
  async function undoAttached(table: Attached, first: string, last: string) {
    const keyId = await attachByKey(table, [randomUUID(), randomUUID()].sort(), [last, first])
    return json<UndoStartedResponse>(
      await call('POST', `/v1/api-keys/${keyId}/undo`, {
        from: new Date(Date.now() - 60_000).toISOString(),
        to: new Date(Date.now() + 60_000).toISOString(),
      }),
      202,
    )
  }

  /** Порция операции: null или ошибка, с которой её повторит очередь. */
  const attempt = (bulkJobId: string): Promise<unknown> =>
    run(bulkJobId).then(
      () => null,
      (error: unknown) => error,
    )

  const undone = async (undoId: string) =>
    (await json<UndoProgress>(await call('GET', `/v1/history/undos/${undoId}`))).counts.records

  it('отмена изменений ключа: сделки строк товаров — по id, как у field-index', async () => {
    const [first = '', middle = '', last = ''] = await newDeals(3)
    const undo = await undoAttached('deal_product', first, last)
    const fieldId = await pendingField()
    let indexing: Promise<unknown> | undefined
    let running: Promise<unknown> | undefined
    // field-index держит первую сделку и ждёт среднюю; отмена ждёт первую.
    await h.owner.transaction().execute(async (trx) => {
      await trx.selectFrom('deal').select('id').where('id', '=', middle).forUpdate().execute()
      indexing = buildFieldIndex(h.appDb, { projectId: project, fieldId })
      await lockWaiters(1)
      running = attempt(undo.bulkJobId)
      await lockWaiters(2)
    })
    expect([await indexing, await running]).toEqual(['ready', null])
    expect(await undone(undo.undoId)).toEqual({ reverted: 2, skipped: 0 })
  })

  it.each(['deal_product', 'note', 'file'] as const)(
    'отмена изменений ключа (%s): сделки вложений — по id, как у порции массовой операции',
    async (table) => {
      const [first = '', last = ''] = await newDeals(2)
      const undo = await undoAttached(table, first, last)
      let running: Promise<unknown> | undefined
      await h.owner.transaction().execute(async (trx) => {
        // Взаимную блокировку замечает отмена, а не эта транзакция.
        await sql`set local deadlock_timeout = '30s'`.execute(trx)
        await trx.selectFrom('deal').select('id').where('id', '=', first).forUpdate().execute()
        running = attempt(undo.bulkJobId)
        await lockWaiters(1)
        await trx.selectFrom('deal').select('id').where('id', '=', last).forUpdate().execute()
      })
      expect(await running).toBeNull()
      expect(await undone(undo.undoId)).toEqual({ reverted: 2, skipped: 0 })
    },
  )

  it('отмена удаления: контакт сделки — до самой сделки, как у слияния', async () => {
    const [id = ''] = await newDeals(1)
    const job = await start('deals.trash', [id])
    await run(job)
    const operation = await h.owner
      .selectFrom('history_operation')
      .select('id')
      .where('bulk_job_id', '=', job)
      .executeTakeFirstOrThrow()
    const undo = await json<UndoStartedResponse>(
      await call('POST', `/v1/history/operations/${operation.id}/undo`),
      202,
    )
    const deal = await h.owner
      .selectFrom('deal')
      .select('primary_contact_id')
      .where('id', '=', id)
      .executeTakeFirstOrThrow()
    let running: Promise<unknown> | undefined
    await h.owner.transaction().execute(async (trx) => {
      // Взаимную блокировку замечает порция, а не эта транзакция.
      await sql`set local deadlock_timeout = '30s'`.execute(trx)
      await trx
        .selectFrom('contact')
        .select('id')
        .where('id', '=', deal.primary_contact_id)
        .forUpdate()
        .execute()
      running = attempt(undo.bulkJobId)
      await lockWaiters(1)
      await trx.selectFrom('deal').select('id').where('id', '=', id).forUpdate().execute()
    })
    expect(await running).toBeNull()
    expect(await progressOf(undo.bulkJobId)).toEqual({ status: 'done', processed: 1, failed: 0 })
  })

  // ---- field-index и запись своего поля --------------------------------------------------------

  const copyOf = (fieldId: string) =>
    h.owner
      .selectFrom('custom_value')
      .select(['record_id', 'value_text'])
      .where('field_id', '=', fieldId)
      .execute()

  const codeOf = async (fieldId: string) =>
    (
      await h.owner
        .selectFrom('field_definition')
        .select('code')
        .where('id', '=', fieldId)
        .executeTakeFirstOrThrow()
    ).code

  it('правка своего поля сделки рядом с field-index — 200, новое значение в копии', async () => {
    const [first = '', last = ''] = await newDeals(2)
    const fieldId = await pendingField()
    // Поле уже со значениями: самое первое меняет и строку поля (fields/values.ts, finishCustom).
    await h.owner
      .updateTable('field_definition')
      .set({ first_value_at: new Date() })
      .where('id', '=', fieldId)
      .execute()
    const code = await codeOf(fieldId)
    let indexing: Promise<unknown> | undefined
    let edit: Promise<Response> | undefined
    // field-index держит строку поля и ждёт первую сделку; правка держит последнюю.
    await h.owner.transaction().execute(async (trx) => {
      await trx.selectFrom('deal').select('id').where('id', '=', first).forUpdate().execute()
      indexing = buildFieldIndex(h.appDb, { projectId: project, fieldId })
      await lockWaiters(1)
      edit = call('PATCH', `/v1/deals/${last}`, { custom: { [code]: 'нове' } })
      // Правка либо проходит, либо ждёт строку поля.
      await Promise.race([edit, lockWaiters(2)])
    })
    expect([await indexing, (await edit)?.status]).toEqual(['ready', 200])
    expect(await copyOf(fieldId)).toEqual([{ record_id: last, value_text: 'нове' }])
  })

  it('сделка, созданная до отметки поля и ещё не сохранённая, попадает в копию', async () => {
    const fieldId = await pendingField()
    const code = await codeOf(fieldId)
    const mark = (on: boolean) =>
      h.owner
        .updateTable('field_definition')
        .set({ is_frequently_filtered: on })
        .where('id', '=', fieldId)
        .execute()
    await mark(false)
    const contact = await h.owner
      .insertInto('contact')
      .values({ project_id: project, first_name: `Клієнт${++counter}` })
      .returning('id')
      .executeTakeFirstOrThrow()
    let indexing: Promise<unknown> | undefined
    const id = await withProject(h.appDb, project, async (trx) => {
      // Как создание сделки через API: строка поля — FOR KEY SHARE (fields/values.ts).
      await trx
        .selectFrom('field_definition')
        .select('id')
        .where('id', '=', fieldId)
        .forKeyShare()
        .execute()
      const deal = await trx
        .insertInto('deal')
        .values({
          project_id: project,
          title: 'Угода до відмітки',
          pipeline_id: pipeline,
          stage_id: stages[0] ?? '',
          owner_id: from.id,
          primary_contact_id: contact.id,
          custom: JSON.stringify({ [code]: 'раннє' }),
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      await mark(true)
      indexing = buildFieldIndex(h.appDb, { projectId: project, fieldId })
      // Копия строится либо ждёт эту транзакцию.
      await Promise.race([indexing, lockWaiters(1)])
      return deal.id
    })
    expect(await indexing).toBe('ready')
    expect(await copyOf(fieldId)).toEqual([{ record_id: id, value_text: 'раннє' }])
  })

  // ---- Конфликт внутри записи ------------------------------------------------------------------

  /** Ключ блокировки, из-за которой порция сцепляется с другой транзакцией внутри записи. */
  const CONFLICT = 25

  /**
   * Порция меняет `first`, потом на `second` ждёт блокировку другой транзакции, а та ждёт `first`.
   * База снимает порцию; отдаёт её ошибку.
   */
  async function deadlocked(bulkJobId: string, first: string, second: string): Promise<unknown> {
    afterApply = async (trx, id) => {
      if (id === second) await sql`select pg_advisory_xact_lock(${CONFLICT})`.execute(trx)
    }
    let failed: Promise<unknown> | undefined
    try {
      await h.owner.transaction().execute(async (trx) => {
        // Взаимную блокировку замечает порция, а не эта транзакция.
        await sql`set local deadlock_timeout = '30s'`.execute(trx)
        await sql`select pg_advisory_xact_lock(${CONFLICT})`.execute(trx)
        failed = run(bulkJobId).then(
          () => null,
          (error: unknown) => error,
        )
        await lockWaiters(1)
        await trx.selectFrom('deal').select('id').where('id', '=', first).forUpdate().execute()
      })
      return await failed
    } finally {
      afterApply = undefined
    }
  }

  it('40P01 на записи: порция откатывается целиком, повтор обрабатывает каждую запись один раз', async () => {
    const ids = await newDeals(3)
    const job = await start('deals.archive', ids)

    expect(await deadlocked(job, ids[0] ?? '', ids[1] ?? '')).toMatchObject({ code: '40P01' })
    expect(await progressOf(job)).toEqual({ status: 'running', processed: 0, failed: 0 })
    for (const id of ids) {
      expect(await written(id, 'archivedAt', 'deal.archived')).toEqual({ changes: 0, events: 0 })
    }

    // Так порцию повторяет очередь фоновых задач.
    await run(job)
    expect(await progressOf(job)).toEqual({ status: 'done', processed: 3, failed: 0 })
    for (const id of ids) {
      expect(await written(id, 'archivedAt', 'deal.archived')).toEqual({ changes: 1, events: 1 })
    }
  })

  it('40P01 на записи отмены: не отказ в отчёте, повтор возвращает каждую сделку один раз', async () => {
    const ids = await newDeals(2)
    const job = await start('deals.archive', ids)
    await run(job)
    const operation = await h.owner
      .selectFrom('history_operation')
      .select('id')
      .where('bulk_job_id', '=', job)
      .executeTakeFirstOrThrow()
    const undo = await json<UndoStartedResponse>(
      await call('POST', `/v1/history/operations/${operation.id}/undo`),
      202,
    )

    expect(await deadlocked(undo.bulkJobId, ids[0] ?? '', ids[1] ?? '')).toMatchObject({
      code: '40P01',
    })
    await run(undo.bulkJobId)

    const report = await json<UndoProgress>(
      await call('GET', `/v1/history/undos/${undo.undoId}?limit=200`),
    )
    expect(report).toMatchObject({
      status: 'done',
      counts: { records: { reverted: 2, skipped: 0 } },
    })
    for (const id of ids) {
      expect(await written(id, 'archivedAt', 'deal.unarchived')).toEqual({ changes: 2, events: 1 })
    }
  })

  it('порция отмены держит все свои сделки до первой записи', async () => {
    const ids = await newDeals(2)
    const keys = ids.map((id) => `deal:${id}`)
    await withProject(h.appDb, project, async (trx) => {
      const ctx = { params: { undoId: randomUUID() } } as unknown as BulkContext
      await undoBulkAction(UNDO_REGISTRY).inScope(trx, keys, ctx)
      const { rows } = await sql<{ id: string }>`
        select id from deal where id = any(${ids}::uuid[]) for update skip locked
      `.execute(h.owner)
      expect(rows).toEqual([])
    })
  })
})
