import { randomInt, randomUUID } from 'node:crypto'
import type { Database } from '@alpi/db'
import { fullPermissions, type Page } from '@alpi/shared'
import type { Transaction } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../app.ts'
import { type BulkJobMessage, runBulkJob } from '../bulk/runner.ts'
import { UNDO_REGISTRY } from '../history/bulk-undo/registry.ts'
import type { UndoProgress } from '../history/routes.ts'
import { HISTORY_UNDO_ACTION, undoBulkAction } from '../history/undo/action.ts'
import type { UndoStarted } from '../history/undo/engine.ts'
import { writeDealProducts } from '../pipedrive-sync/deal-products.ts'
import { upsertDeal } from '../pipedrive-sync/deals.ts'
import { syncDictionaries } from '../pipedrive-sync/dictionaries.ts'
import { setRoute } from '../pipedrive-sync/routes.ts'
import {
  type ApiHarness,
  type Method,
  type SignedInUser,
  startApiHarness,
} from '../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../testing/api-key.ts'
import { problemOf } from '../testing/problem.ts'
import type { DealView } from './store.ts'

// Строка товара сдвигает «Час оновлення» сделки (тикет crm-integrations-api/20): добавление,
// изменение и удаление — сессией, ключом API и откатом изменений ключа. Отказ, повтор с тем же
// Idempotency-Key, запрос без изменений и перенос строк из Pipedrive время не меняют. Заметки,
// файлы и задачи — updated-at-touch.test.ts. Время сделки перед действием подменяется давним.
// Настоящий PostgreSQL, API ходит ролью приложения. Названия и имена — выдуманные.

/** Подменённый «Час оновлення»: заведомо раньше любого now() теста. */
const OLD = '2020-01-01T00:00:00.000Z'
/** Начало выгрузки изменённых сделок: позже OLD, раньше любого now() теста. */
const SINCE = '2021-01-01T00:00:00.000Z'

type Sender = 'сессия' | 'ключ API'

describe('строка товара и «Час оновлення» сделки', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let project: string
  let stage: { pipeline_id: string; stage_id: string }
  let course: string
  let noPrice: string
  let archived: string
  let key: KeyClient
  let counter = 0

  const send = (
    sender: Sender,
    method: Method,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
  ) =>
    sender === 'сессия'
      ? admin.api(method, `/v1${path}`, { project, body, headers })
      : key.api(method, `/v1${path}`, { body, headers })

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return JSON.parse(text) as T
  }

  /** Сделка в UAH с одной строкой товара (2 × 10) и давним «Час оновлення» — в обход API. */
  async function seedDeal() {
    const contact = await h.owner
      .insertInto('contact')
      .values({ project_id: project, first_name: `Клієнт ${++counter}` })
      .returning('id')
      .executeTakeFirstOrThrow()
    const { id } = await h.owner
      .insertInto('deal')
      .values({
        project_id: project,
        title: `Угода ${counter}`,
        ...stage,
        primary_contact_id: contact.id,
        currency: 'UAH',
        updated_at: OLD,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    const line = await h.owner
      .insertInto('deal_product')
      .values({
        project_id: project,
        deal_id: id,
        product_id: course,
        quantity: 2,
        unit_price: 10,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return { id, line: line.id }
  }

  const makeOld = (id: string) =>
    h.owner.updateTable('deal').set({ updated_at: OLD }).where('id', '=', id).execute()

  async function storedUpdatedAt(id: string): Promise<string> {
    const row = await h.owner
      .selectFrom('deal')
      .select('updated_at')
      .where('id', '=', id)
      .executeTakeFirstOrThrow()
    return new Date(row.updated_at).toISOString()
  }

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_deal_lines_touch')
    admin = await h.signIn('owner')
    project = (await h.createProject(admin, 'Оплати')).id
    const pipeline = await h.owner
      .insertInto('pipeline')
      .values({ project_id: project, code: `t${randomInt(1e9)}`, name: 'Воронка', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    const first = await h.owner
      .insertInto('stage')
      .values({ project_id: project, pipeline_id: pipeline.id, name: 'Етап', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    stage = { pipeline_id: pipeline.id, stage_id: first.id }
    const product = async (values: { price_uah?: number; archived_at?: Date }) =>
      (
        await h.owner
          .insertInto('product')
          .values({ project_id: project, name: `Товар ${++counter}`, ...values })
          .returning('id')
          .executeTakeFirstOrThrow()
      ).id
    course = await product({ price_uah: 100 })
    noPrice = await product({})
    archived = await product({ price_uah: 100, archived_at: new Date() })
    key = await createApiKey(h, admin, project, await createRole(h, project, fullPermissions()))
  })

  afterAll(async () => {
    await h?.stop()
  })

  describe.each<Sender>(['сессия', 'ключ API'])('%s', (sender) => {
    it('POST, PUT и DELETE строки сдвигают updatedAt; ответ несёт новое время', async () => {
      const { id, line } = await seedDeal()
      const products = `/deals/${id}/products`
      const changes = [
        () => send(sender, 'POST', products, { productId: course, quantity: 1 }),
        () => send(sender, 'PUT', `${products}/${line}`, { quantity: 3 }),
        () => send(sender, 'PUT', `${products}/${line}`, { unitPrice: 15.5 }),
      ]
      for (const [index, change] of changes.entries()) {
        await makeOld(id)
        const answer = await json<DealView>(await change(), index === 0 ? 201 : 200)
        expect(answer.updatedAt > SINCE, `изменение ${index}: ${answer.updatedAt}`).toBe(true)
        expect(await json<DealView>(await send(sender, 'GET', `/deals/${id}`))).toEqual(answer)
      }
      await makeOld(id)
      expect((await send(sender, 'DELETE', `${products}/${line}`)).status).toBe(204)
      expect((await storedUpdatedAt(id)) > SINCE).toBe(true)
    })

    it('выгрузка по updatedAt отдаёт сделку после оплаты строкой, а до неё — нет', async () => {
      const { id } = await seedDeal()
      const changed = async () => {
        const query = new URLSearchParams({
          status: 'any',
          archived: 'any',
          sort: 'updatedAt:asc',
          limit: '200',
          filter: JSON.stringify({ and: [{ field: 'updatedAt', op: 'gte', value: SINCE }] }),
        })
        const page = await json<Page<DealView>>(await send(sender, 'GET', `/deals?${query}`))
        expect(page.next_cursor).toBeNull()
        return page.data.map((deal) => deal.id)
      }
      expect(await changed()).not.toContain(id)
      const payment = { productId: course, quantity: 1, unitPrice: 50 }
      await json(await send(sender, 'POST', `/deals/${id}/products`, payment), 201)
      expect(await changed()).toContain(id)
    })

    it('отказ и PUT с прежними значениями время не сдвигают', async () => {
      const { id, line } = await seedDeal()
      const products = `/deals/${id}/products`
      for (const [method, path, body, status, code] of [
        ['POST', products, { productId: randomUUID(), quantity: 1 }, 404, 'PRODUCT_NOT_FOUND'],
        ['POST', products, { productId: archived, quantity: 1 }, 422, 'PRODUCT_ARCHIVED'],
        ['POST', products, { productId: noPrice, quantity: 1 }, 422, 'PRICE_REQUIRED'],
        ['PUT', `${products}/${randomUUID()}`, { quantity: 3 }, 404, 'LINE_NOT_FOUND'],
        ['DELETE', `${products}/${randomUUID()}`, undefined, 404, 'LINE_NOT_FOUND'],
      ] as const) {
        const res = await send(sender, method, path, body)
        expect(res.status, code).toBe(status)
        expect(await problemOf(res)).toEqual({ code })
        expect(await storedUpdatedAt(id), code).toBe(OLD)
      }

      const setMirror = (pipedrive_mirror: boolean) =>
        h.owner.updateTable('project').set({ pipedrive_mirror }).where('id', '=', project).execute()
      await setMirror(true)
      const mirrored = await send(sender, 'PUT', `${products}/${line}`, { quantity: 3 })
      await setMirror(false)
      expect(mirrored.status).toBe(409)
      expect(await storedUpdatedAt(id)).toBe(OLD)

      const same = await json<DealView>(
        await send(sender, 'PUT', `${products}/${line}`, { quantity: 2, unitPrice: 10 }),
      )
      expect(same.updatedAt).toBe(OLD)
      expect(await storedUpdatedAt(id)).toBe(OLD)
    })

    it('каждая правка строк — одно событие deal.updated с полем products, в истории — только products', async () => {
      const { id, line } = await seedDeal()
      const products = `/deals/${id}/products`
      await json(await send(sender, 'POST', products, { productId: course, quantity: 1 }), 201)
      await json(await send(sender, 'PUT', `${products}/${line}`, { quantity: 3 }))
      expect((await send(sender, 'DELETE', `${products}/${line}`)).status).toBe(204)
      const events = await h.owner
        .selectFrom('webhook_event')
        .select(['type', 'body'])
        .where('entity_type', '=', 'deal')
        .where('entity_id', '=', id)
        .execute()
      const sent = events.map(({ type, body }) => {
        const { changed_fields } = (body as { data: { changed_fields: string[] } }).data
        return [type, changed_fields]
      })
      expect(sent).toEqual(Array(3).fill(['deal.updated', ['products']]))
      const history = await h.owner
        .selectFrom('change_log')
        .select('field')
        .where('entity_type', '=', 'deal')
        .where('entity_id', '=', id)
        .execute()
      expect(history.map((row) => row.field)).toEqual(['products', 'products', 'products'])
    })
  })

  it('повтор с тем же Idempotency-Key и его отказ время не сдвигают', async () => {
    const { id } = await seedDeal()
    const pay = (quantity: number) =>
      send(
        'ключ API',
        'POST',
        `/deals/${id}/products`,
        { productId: course, quantity },
        { 'Idempotency-Key': `payment-${id}` },
      )
    const first = await json<DealView>(await pay(1), 201)
    await makeOld(id)

    const replay = await pay(1)
    expect(replay.headers.get('Idempotent-Replayed')).toBe('true')
    expect(await json<DealView>(replay, 201)).toEqual(first)
    expect(await storedUpdatedAt(id)).toBe(OLD)

    expect((await pay(2)).status).toBe(422)
    expect(await storedUpdatedAt(id)).toBe(OLD)
  })

  it('откат ключа за период удаляет его строку и сдвигает время; отчёт — как раньше', async () => {
    const queued: BulkJobMessage[] = []
    const actions = new Map([[HISTORY_UNDO_ACTION, undoBulkAction(UNDO_REGISTRY)]])
    const app = createApp({
      auth: h.auth,
      db: h.appDb,
      bulk: {
        actions,
        enqueue: async (_trx: Transaction<Database>, message: BulkJobMessage) => {
          queued.push(message)
        },
      },
    })
    // Свой ключ: в период отката попадают только его запросы.
    const payer = await createApiKey(
      h,
      admin,
      project,
      await createRole(h, project, fullPermissions()),
    )
    const { id, line } = await seedDeal()
    const added = await json<DealView>(
      await payer.api('POST', `/v1/deals/${id}/products`, {
        body: { productId: course, quantity: 1 },
      }),
      201,
    )
    const paid = added.products.find((product) => product.id !== line)?.id
    await makeOld(id)

    const started = await json<UndoStarted>(
      await admin.call(app, 'POST', `/v1/api-keys/${payer.id}/undo`, {
        project,
        body: {
          from: new Date(Date.now() - 60_000).toISOString(),
          to: new Date(Date.now() + 60_000).toISOString(),
        },
      }),
      202,
    )
    for (const message of queued) await runBulkJob(h.appDb, actions, message, { batchSize: 2 })

    const deal = await json<DealView>(await send('сессия', 'GET', `/deals/${id}`))
    expect(deal.products.map((product) => product.id)).toEqual([line])
    expect(deal.updatedAt > SINCE).toBe(true)
    const report = await json<UndoProgress>(
      await admin.call(app, 'GET', `/v1/history/undos/${started.undoId}?limit=200`, { project }),
    )
    // Порядок строк отчёта не задан: они записаны одной транзакцией, дальше — по случайному id.
    const items = report.items.map(({ entityId, field, outcome, reason }) => [
      entityId,
      field,
      outcome,
      reason,
    ])
    expect(items).toHaveLength(2)
    expect(items).toContainEqual([paid, null, 'reverted', null])
    expect(items).toContainEqual([id, 'products', 'skipped', 'NOT_UNDOABLE'])
  })

  it('перенос из Pipedrive добавляет, меняет и удаляет строку, а updated_at сделки остаётся из Pipedrive', async () => {
    const T1 = '2025-03-01T08:00:00.000Z'
    const T2 = '2025-04-02T09:30:00.000Z'
    const code = `t${randomInt(1e9)}`
    await h.owner.insertInto('project').values({ code, name: 'Копія' }).execute()
    await setRoute(h.appDb, { pipedrivePipelineId: 1, projectCode: code })
    await syncDictionaries(h.appDb, {
      pipelines: [{ id: 1, name: 'Школа', order_nr: 1, is_deleted: false }],
      stages: [{ id: 11, pipeline_id: 1, name: 'Новий', order_nr: 1 }],
      activityTypes: [],
      products: [{ id: 501, name: 'Базовий', prices: [{ currency: 'UAH', price: 900 }] }],
    })
    const raw = {
      id: 1001,
      title: 'Угода з Pipedrive',
      owner_id: null,
      person_id: null,
      pipeline_id: 1,
      stage_id: 11,
      value: 100,
      currency: 'UAH',
      status: 'open',
      is_deleted: false,
      add_time: T1,
      update_time: T1,
      products_count: 1,
    }
    await upsertDeal({ db: h.appDb, users: new Map(), fields: new Map() }, raw)
    const { entity_id: id } = await h.owner
      .selectFrom('external_link')
      .select('entity_id')
      .where('entity_type', '=', 'deal')
      .where('external_id', '=', '1001')
      .executeTakeFirstOrThrow()
    const item = (quantity: number, update_time: string) => ({
      id: 7001,
      deal_id: 1001,
      product_id: 501,
      item_price: 100,
      quantity,
      add_time: T1,
      update_time,
    })
    expect(await storedUpdatedAt(id)).toBe(T1)
    for (const [items, result] of [
      [[item(1, T1)], { created: 1, updated: 0, deleted: 0 }],
      [[item(2, T2)], { created: 0, updated: 1, deleted: 0 }],
      [[], { created: 0, updated: 0, deleted: 1 }],
    ] as const) {
      expect(await writeDealProducts(h.appDb, [raw], items)).toEqual([
        expect.objectContaining(result),
      ])
      expect(await storedUpdatedAt(id)).toBe(T1)
    }
  })
})
