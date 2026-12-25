import { randomUUID } from 'node:crypto'
import { withProject } from '@alpi/db'
import { fullPermissions, type ProductSummary, type UndoPreview } from '@alpi/shared'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../app.ts'
import { type FieldChange, recordChanges } from '../change-log/record.ts'
import { DEAL_CHANGE_REGISTRY } from '../deals/bulk-change.ts'
import type { DealView } from '../deals/store.ts'
import {
  closeOperation,
  describeOperation,
  type OperationDescription,
} from '../history/operation.ts'
import {
  type ApiHarness,
  type Method,
  type SignedInUser,
  startApiHarness,
} from '../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../testing/api-key.ts'
import { bulkOperations } from '../testing/bulk.ts'
import { pathError, problemOf } from '../testing/problem.ts'
import { insertProduct, storedPrices } from '../testing/products.ts'
import { recordSql } from '../testing/sql-record.ts'

// Цены товара в любой валюте списка проекта (тикет crm-build/39) на настоящем PostgreSQL, API ходит
// ролью приложения: ответ каталога, архивная, чужая и незнакомая валюта, цена строки по валюте сделки,
// слияние, копия, допродажа и отмена правок, записанных до миграции 0097. Сама миграция —
// packages/db/src/product-prices.test.ts, загрузка из Pipedrive — pipedrive-sync/dictionaries.test.ts.
// Валюту API пока не добавляет, поэтому PLN встаёт в список служебной ролью. Названия — выдуманные.

describe('цены товара по валютам проекта', () => {
  let h: ApiHarness
  let admin: SignedInUser
  /** Валюты проекта: EUR, UAH, PLN и архивный USD. */
  let project: string
  /** Проект с начальными валютами. */
  let other: string
  let pipeline: { id: string; stage: string }
  let upsell: { id: string; stage: string }
  let ops: ReturnType<typeof bulkOperations>
  let counter = 0

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_product_prices_api')
    admin = await h.signIn('owner')
    project = (await h.createProject(admin, 'Ціни А')).id
    other = (await h.createProject(admin, 'Ціни Б')).id
    pipeline = await createPipeline(false)
    upsell = await createPipeline(true)
    ops = bulkOperations(h, DEAL_CHANGE_REGISTRY, project)
    await h.owner
      .insertInto('project_currency')
      .values({ project_id: project, code: 'PLN', position: 4 })
      .execute()
    await h.owner
      .updateTable('project_currency')
      .set({ archived_at: sql`now()` })
      .where('project_id', '=', project)
      .where('code', '=', 'USD')
      .execute()
  })

  afterAll(async () => {
    await h?.stop()
  })

  // ---- Помощники ------------------------------------------------------------------------------

  const call = (method: Method, path: string, body?: unknown, inProject = project) =>
    admin.api(method, `/v1${path}`, {
      project: inProject,
      ...(body === undefined ? {} : { body }),
    })

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return JSON.parse(text) as T
  }

  async function refused(res: Response, status: number, expected: object) {
    expect(res.status).toBe(status)
    expect(await problemOf(res)).toEqual(expected)
  }

  async function createPipeline(isUpsell: boolean) {
    counter += 1
    const { id } = await h.owner
      .insertInto('pipeline')
      .values({
        project_id: project,
        code: `prices${counter}`,
        name: `Воронка ${counter}`,
        position: counter,
        is_upsell: isUpsell,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stage = await h.owner
      .insertInto('stage')
      .values({ project_id: project, pipeline_id: id, name: 'Новий', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    return { id, stage: stage.id }
  }

  /** Товар с ценами `prices`, хотя бы и в архивной валюте: записан служебной ролью. */
  const stored = (prices: Record<string, number>, inProject = project) =>
    insertProduct(h.owner, { project_id: inProject, name: `Товар ${++counter}` }, prices)
  const product = async (id: string) => json<ProductSummary>(await call('GET', `/products/${id}`))
  const change = (id: string, body: object) => call('PUT', `/products/${id}`, body)

  /** Сделка в валюте `currency`, хотя бы и архивной: записана служебной ролью. */
  async function deal(currency: string, amount = 0): Promise<string> {
    const { id } = await h.owner
      .insertInto('deal')
      .values({
        project_id: project,
        title: `Угода ${++counter}`,
        pipeline_id: pipeline.id,
        stage_id: pipeline.stage,
        owner_id: admin.id,
        amount,
        amount_entered: amount > 0,
        currency,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }
  const read = async (id: string) => json<DealView>(await call('GET', `/deals/${id}`))
  const addLine = (dealId: string, productId: string, extra: object = {}) =>
    call('POST', `/deals/${dealId}/products`, { productId, quantity: 1, ...extra })
  /** Цены строк сделки по товару. */
  const linePrices = (view: DealView) =>
    Object.fromEntries(view.products.map((line) => [line.productId, line.unitPrice]))

  // ---- Каталог --------------------------------------------------------------------------------

  describe('каталог', () => {
    /** Цены в тексте ответа: порядок ключей и пустые — тоже часть ответа. */
    const pricesText = async (res: Response, status = 200) => {
      const text = await res.text()
      expect(res.status, text).toBe(status)
      return /"prices":(\{[^}]*\})/.exec(text)?.[1]
    }

    it('EUR, UAH и USD есть всегда, пустая — null; другая валюта — ещё один ключ после них, только с ценой', async () => {
      const usual = await call('POST', '/products', { name: 'Звичайний', prices: { UAH: 0 } })
      const id = (JSON.parse(await usual.clone().text()) as ProductSummary).id
      expect(await pricesText(usual, 201)).toBe('{"EUR":null,"UAH":0,"USD":null}')
      expect(await pricesText(await call('GET', `/products/${id}`))).toBe(
        '{"EUR":null,"UAH":0,"USD":null}',
      )

      expect(await pricesText(await change(id, { prices: { PLN: 12.5 } }))).toBe(
        '{"EUR":null,"UAH":0,"USD":null,"PLN":12.5}',
      )
      const listed = (await json<ProductSummary[]>(await call('GET', '/products'))).find(
        (item) => item.id === id,
      )
      expect(listed?.prices).toEqual({ EUR: null, UAH: 0, USD: null, PLN: 12.5 })
      expect(await pricesText(await change(id, { prices: { PLN: 0 } }))).toBe(
        '{"EUR":null,"UAH":0,"USD":null,"PLN":0}',
      )
      expect(await storedPrices(h.owner, id)).toEqual({ PLN: '0.00', UAH: '0.00' })
      expect(await pricesText(await change(id, { prices: { PLN: null } }))).toBe(
        '{"EUR":null,"UAH":0,"USD":null}',
      )
      expect(await storedPrices(h.owner, id)).toEqual({ UAH: '0.00' })
    })

    it('история: новая цена, правка и стирание в четвёртой валюте — поле pricePln', async () => {
      const id = await stored({ EUR: 5 })
      for (const PLN of [12.5, 12.5, 13, null]) await json(await change(id, { prices: { PLN } }))
      const rows = await h.owner
        .selectFrom('change_log')
        .select(['field', 'before', 'after'])
        .where('entity_id', '=', id)
        .orderBy('occurred_at')
        .execute()
      expect(rows).toEqual([
        { field: 'pricePln', before: null, after: 12.5 },
        { field: 'pricePln', before: 12.5, after: 13 },
        { field: 'pricePln', before: 13, after: null },
      ])
    })

    it('архивная валюта: цена читается, остаётся при правке и стирается; новая — 422, и не записано ничего', async () => {
      const archived = pathError('CURRENCY_ARCHIVED', 'prices.USD')
      const id = await stored({ USD: 40 })
      expect((await product(id)).prices.USD).toBe(40)
      expect(
        await json(await change(id, { name: 'Нова назва', prices: { USD: 40 } })),
      ).toMatchObject({ name: 'Нова назва', prices: { USD: 40 } })
      await refused(
        await change(id, { name: 'Ще одна', prices: { EUR: 1, USD: 41 } }),
        422,
        archived,
      )
      expect(await product(id)).toMatchObject({
        name: 'Нова назва',
        prices: { EUR: null, UAH: null, USD: 40 },
      })
      await json(await change(id, { prices: { USD: null } }))
      expect(await storedPrices(h.owner, id)).toEqual({})
      // Стёртую цену человек уже не поставит: это новая цена. Ноль — тоже.
      await refused(await change(id, { prices: { USD: 40 } }), 422, archived)
      await refused(await change(id, { prices: { USD: 0 } }), 422, archived)

      const create = (USD: number | null) =>
        call('POST', '/products', { name: 'Архівна ціна', prices: { EUR: 1, USD } })
      await refused(await create(5), 422, archived)
      const names = (await json<ProductSummary[]>(await call('GET', '/products'))).map(
        (item) => item.name,
      )
      expect(names).not.toContain('Архівна ціна')
      expect((await json<ProductSummary>(await create(null), 201)).prices.USD).toBeNull()
    })

    it('валюты нет в списке проекта — 400 с путём; пустая цена в начальной валюте годится и без неё', async () => {
      const id = await stored({ EUR: 5 })
      for (const code of ['GBP', 'pln', 'constructor']) {
        await refused(
          await change(id, { prices: { [code]: 1 } }),
          400,
          pathError('INVALID_PRODUCT', `prices.${code}`),
        )
      }
      await refused(
        await change(id, { prices: { GBP: null } }),
        400,
        pathError('INVALID_PRODUCT', 'prices.GBP'),
      )

      const small = (await h.createProject(admin, 'Ціни В')).id
      await h.owner
        .deleteFrom('project_currency')
        .where('project_id', '=', small)
        .where('code', '=', 'USD')
        .execute()
      const create = (prices: object) =>
        call('POST', '/products', { name: 'Без долара', prices }, small)
      expect(
        (await json<ProductSummary>(await create({ EUR: 1, UAH: null, USD: null }), 201)).prices,
      ).toEqual({ EUR: 1, UAH: null, USD: null })
      await refused(await create({ USD: 1 }), 400, pathError('INVALID_PRODUCT', 'prices.USD'))
    })

    it('другой проект: валюта первого там не годится, товар с ценами не виден и не меняется', async () => {
      await refused(
        await call('POST', '/products', { name: 'Чужа валюта', prices: { PLN: 1 } }, other),
        400,
        pathError('INVALID_PRODUCT', 'prices.PLN'),
      )
      const id = await stored({ EUR: 5, PLN: 20 })
      expect((await call('GET', `/products/${id}`, undefined, other)).status).toBe(404)
      expect((await call('PUT', `/products/${id}`, { prices: { EUR: 1 } }, other)).status).toBe(404)
      expect(await storedPrices(h.owner, id)).toEqual({ EUR: '5.00', PLN: '20.00' })
      // Архив доллара в первом проекте соседа не касается.
      await json(await call('POST', '/products', { name: 'Сусід', prices: { USD: 3 } }, other), 201)
    })

    it('список читает цены одним запросом, сколько бы товаров ни было', async () => {
      const recorder = recordSql()
      const app = createApp({ auth: h.auth, db: h.appDb.withPlugin(recorder.plugin) })
      const commands = await recorder.during(() =>
        admin.call(app, 'GET', '/v1/products?includeArchived=true', { project }),
      )
      expect(commands.filter(({ sql }) => sql.includes('product_price'))).toHaveLength(1)
    })
  })

  // ---- Строки сделок --------------------------------------------------------------------------

  describe('строка сделки', () => {
    it('берёт цену в валюте сделки, в том числе архивной; ноль — цена; нет цены — PRICE_REQUIRED', async () => {
      const id = await stored({ EUR: 10, UAH: 410, USD: 12, PLN: 45 })
      for (const [currency, price] of [
        ['EUR', 10],
        ['UAH', 410],
        ['USD', 12],
        ['PLN', 45],
      ] as const) {
        const view = await json<DealView>(await addLine(await deal(currency), id), 201)
        expect(linePrices(view), currency).toEqual({ [id]: price })
      }

      const free = await stored({ PLN: 0 })
      const polish = await deal('PLN')
      expect(linePrices(await json<DealView>(await addLine(polish, free), 201))).toEqual({
        [free]: 0,
      })
      // Цена есть, но не в валюте сделки.
      const euro = await deal('EUR')
      await refused(await addLine(euro, free), 422, { code: 'PRICE_REQUIRED' })
      expect((await read(euro)).products).toEqual([])
      const typed = await json<DealView>(await addLine(euro, free, { unitPrice: 7 }), 201)
      expect(linePrices(typed)).toEqual({ [free]: 7 })
    })

    it('записанная строка цену не меняет, когда в каталоге её сменили или стёрли', async () => {
      const id = await stored({ PLN: 45 })
      const dealId = await deal('PLN')
      const before = await json<DealView>(await addLine(dealId, id, { discount: 10 }), 201)
      await json(await change(id, { prices: { PLN: 50, EUR: 1 } }))
      expect((await read(dealId)).products).toEqual(before.products)
      await json(await change(id, { prices: { PLN: null } }))
      expect((await read(dealId)).products).toEqual(before.products)
    })

    it('новая сделка с товарами: цены всех строк — одним запросом', async () => {
      const ids = await Promise.all([1, 2, 3, 4].map((n) => stored({ EUR: 100, PLN: n })))
      const recorder = recordSql()
      const app = createApp({ auth: h.auth, db: h.appDb.withPlugin(recorder.plugin) })
      const created: DealView[] = []
      const commands = await recorder.during(async () => {
        const res = await admin.call(app, 'POST', '/v1/deals', {
          project,
          body: {
            title: 'З товарами',
            pipelineId: pipeline.id,
            currency: 'PLN',
            products: ids.map((productId) => ({ productId, quantity: 2 })),
          },
        })
        created.push(await json<DealView>(res, 201))
      })
      expect(created.map(linePrices)).toEqual([
        Object.fromEntries(ids.map((id, index) => [id, index + 1])),
      ])
      expect(commands.filter(({ sql }) => sql.includes('product_price'))).toHaveLength(1)
    })

    it('цену меняют, пока строку добавляют, — строка ждёт и берёт новую', async () => {
      const id = await stored({ EUR: 10 })
      const dealId = await deal('EUR')
      const { answer } = await h.owner.transaction().execute(async (trx) => {
        // Как в каталоге: сначала замок товара, потом цена.
        await trx.selectFrom('product').select('id').where('id', '=', id).forUpdate().execute()
        await trx
          .updateTable('product_price')
          .set({ price: 15 })
          .where('product_id', '=', id)
          .execute()
        const sent = { answer: addLine(dealId, id) }
        await waitForLock()
        return sent
      })
      expect(linePrices(await json<DealView>(await answer, 201))).toEqual({ [id]: 15 })
    })

    it('копия и допродажа с товарами сохраняют цену строки, а не берут из каталога', async () => {
      const id = await stored({ PLN: 45, EUR: 10 })
      const dealId = await deal('PLN')
      await json(await addLine(dealId, id), 201)
      await json(await change(id, { prices: { PLN: 60 } }))
      const copy = await json<DealView>(await call('POST', `/deals/${dealId}/duplicate`, {}), 201)
      const more = await json<DealView>(
        await call('POST', `/deals/${dealId}/upsell`, {
          pipelineId: upsell.id,
          withProducts: true,
        }),
        201,
      )
      for (const view of [copy, more]) {
        expect(view.currency).toBe('PLN')
        expect(linePrices(view)).toEqual({ [id]: 45 })
      }
    })

    it('слияние ставит цену каталога в валюте оставшейся, скидка — та же доля; отмена возвращает', async () => {
      const priced = await stored({ EUR: 10, PLN: 45 })
      const priceless = await stored({ EUR: 20 })
      const survivor = await deal('PLN', 5)
      const merged = await deal('EUR')
      await json(await addLine(merged, priced, { discount: 1, discountType: 'amount' }), 201)
      const before = await json<DealView>(await addLine(merged, priceless), 201)

      const { merge } = await json<{ merge: { id: string } }>(
        await call('POST', `/deals/${survivor}/merge`, { merge_deal_id: merged }),
      )
      const after = await read(survivor)
      expect(after).toMatchObject({ amount: 5, currency: 'PLN' })
      // Цены в злотых нет — прежняя, как было и раньше.
      expect(linePrices(after)).toEqual({ [priced]: 45, [priceless]: 20 })
      expect(after.products.find((line) => line.productId === priced)?.discount).toBe(4.5)

      await json(await call('POST', `/merges/${merge.id}/undo`))
      expect((await read(merged)).products).toEqual(before.products)
      expect((await read(survivor)).products).toEqual([])
    })
  })

  /** Ждёт, пока запрос API не встанет на блокировку: иначе порядок двух транзакций не доказан. */
  async function waitForLock(): Promise<void> {
    for (let i = 0; i < 250; i++) {
      const { rows } = await sql<{ n: number }>`
        select count(*)::int as n from pg_stat_activity
        where wait_event_type = 'Lock' and datname = current_database()
      `.execute(h.owner)
      if ((rows[0]?.n ?? 0) > 0) return
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    throw new Error('запрос не встал на блокировку')
  }

  // ---- История до миграции --------------------------------------------------------------------

  describe('отмена правок, записанных до миграции 0097', () => {
    /** Правка цен столбцами: тогда каталог писал в историю эти же поля и числа. */
    const OLD: FieldChange[] = [
      { field: 'name', before: 'Курс', after: 'Змінено' },
      { field: 'priceEur', before: 50, after: 70 },
      { field: 'priceUah', before: 2100.5, after: null },
      { field: 'priceUsd', before: 0, after: null },
    ]
    /** Товар после неё; долларовая цена стёрта, а сама валюта теперь в архиве. */
    const changedProduct = () =>
      insertProduct(h.owner, { project_id: project, name: 'Змінено' }, { EUR: 70 })
    const RETURNED = { name: 'Курс', prices: { EUR: 50, UAH: 2100.5, USD: 0 } }

    /** Операция `operation` с правкой OLD товара `id`, записанной ролью приложения. */
    const record = (operation: OperationDescription, id: string) =>
      withProject(h.appDb, project, async (trx) => {
        await describeOperation(trx, operation)
        const author = {
          db: trx,
          projectId: project,
          actorId: operation.kind === 'bulk' ? operation.actorId : null,
          actorApiKeyId: operation.kind === 'api_key_request' ? operation.apiKeyId : null,
        }
        await recordChanges(author, { type: 'product', id }, OLD)
        await closeOperation(trx, { id: operation.id })
      })

    /** Поля предпросмотра: поле → «было — стане». */
    const previewed = (preview: UndoPreview) =>
      Object.fromEntries((preview.changes?.rows ?? []).map((row) => [row.field, row.change]))
    const PREVIEW = {
      name: { from: 'Змінено', to: 'Курс' },
      priceEur: { from: 70, to: 50 },
      priceUah: { from: null, to: 2100.5 },
      priceUsd: { from: null, to: 0 },
    }

    const newKey = async (): Promise<KeyClient> =>
      createApiKey(h, admin, project, await createRole(h, project, fullPermissions()))

    it('правку человека массовой операцией видно в предпросмотре, и она отменяется', async () => {
      const id = await changedProduct()
      const { id: bulkJobId } = await h.owner
        .insertInto('bulk_job')
        .values({
          project_id: project,
          initiator_id: admin.id,
          action: 'deals.amount',
          selection: JSON.stringify({ ids: [id] }),
          record_ids: [id],
          status: 'done',
          total: 1,
          processed: 1,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      const operation = randomUUID()
      await record({ kind: 'bulk', id: operation, bulkJobId, actorId: admin.id }, id)

      const preview = await json<UndoPreview>(
        await admin.call(ops.app, 'POST', `/v1/history/operations/${operation}/undo/preview`, {
          project,
        }),
      )
      expect(previewed(preview)).toEqual(PREVIEW)
      const report = await ops.undo(admin, bulkJobId)
      expect(report.counts.fields).toEqual({ reverted: 4, skipped: 0 })
      expect(await product(id)).toMatchObject(RETURNED)
      expect(await storedPrices(h.owner, id)).toEqual({ EUR: '50.00', UAH: '2100.50', USD: '0.00' })
    })

    it('правки ключа API: прежние цены возвращаются, а цену, которую потом сменил человек, отмена не трогает', async () => {
      const key = await newKey()
      const untouched = await changedProduct()
      const edited = await changedProduct()
      for (const id of [untouched, edited]) {
        await record({ kind: 'api_key_request', id: randomUUID(), apiKeyId: key.id }, id)
      }
      await json(await change(edited, { prices: { EUR: 80 } }))

      const body = {
        from: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
        to: new Date(Date.now() + 60_000).toISOString(),
      }
      const send = (step: string) =>
        admin.call(ops.app, 'POST', `/v1/api-keys/${key.id}/${step}`, { project, body })
      const preview = await json<UndoPreview>(await send('undo/preview'))
      expect(preview.fields).toEqual({ reverted: 7, skipped: 1 })
      const started = await json<{ bulkJobId: string }>(await send('undo'), 202)
      await ops.run(started.bulkJobId)
      expect(await product(untouched)).toMatchObject(RETURNED)
      expect(await product(edited)).toMatchObject({
        name: 'Курс',
        prices: { EUR: 80, UAH: 2100.5, USD: 0 },
      })
    })

    it('ключ сменил, поставил и стёр цену в четвёртой валюте — отмена возвращает прежнюю и пустую', async () => {
      const key = await newKey()
      const was = await stored({ EUR: 5, PLN: 20 })
      const none = await stored({ EUR: 5 })
      const erased = await stored({ EUR: 5, PLN: 0 })
      for (const [id, PLN] of [
        [was, 33],
        [none, 33],
        [erased, null],
      ] as const) {
        const res = await key.call(ops.app, 'PUT', `/v1/products/${id}`, {
          body: { prices: { PLN } },
        })
        await json(res)
      }
      const started = await json<{ bulkJobId: string }>(
        await admin.call(ops.app, 'POST', `/v1/api-keys/${key.id}/undo`, {
          project,
          body: {
            from: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
            to: new Date(Date.now() + 60_000).toISOString(),
          },
        }),
        202,
      )
      await ops.run(started.bulkJobId)
      expect(await storedPrices(h.owner, was)).toEqual({ EUR: '5.00', PLN: '20.00' })
      expect(await storedPrices(h.owner, none)).toEqual({ EUR: '5.00' })
      expect(await storedPrices(h.owner, erased)).toEqual({ EUR: '5.00', PLN: '0.00' })
    })
  })
})
