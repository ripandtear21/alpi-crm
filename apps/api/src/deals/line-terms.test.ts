import type { ProductSummary } from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  type ApiHarness,
  type Method,
  type SignedInUser,
  startApiHarness,
} from '../testing/api-harness.ts'
import { pathError, problemOf } from '../testing/problem.ts'
import type { DealView } from './store.ts'

// Скидка, налог, примечание и дробное количество строки товара через API (тикет crm-deals/22) — на
// настоящем PostgreSQL. Формула суммы — packages/shared/src/deal-lines.test.ts. Данные — выдуманные.

describe('скидка, налог, примечание и дробное количество', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let project: string
  let pipeline: string
  let course: ProductSummary

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_line_terms')
    admin = await h.signIn('owner')
    project = (await h.createProject(admin, 'Знижки')).id
    pipeline = (
      await h.owner
        .insertInto('pipeline')
        .values({ project_id: project, code: 'main', name: 'Воронка', position: 1 })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id
    await h.owner
      .insertInto('stage')
      .values({ project_id: project, pipeline_id: pipeline, name: 'Новий', position: 1 })
      .execute()
    course = await send<ProductSummary>('POST', '/v1/products', 201, {
      name: 'Консультація',
      prices: { EUR: 100 },
    })
  })

  afterAll(async () => {
    await h?.stop()
  })

  const call = (method: Method, path: string, body?: unknown) =>
    admin.api(method, path, { project, ...(body === undefined ? {} : { body }) })

  async function send<T = DealView>(method: Method, path: string, status: number, body?: unknown) {
    const res = await call(method, path, body)
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return JSON.parse(text) as T
  }

  /** Сделка на 777 € со строкой `line`: 1 × 100 €, если не сказано другое. */
  async function dealWith(line: Record<string, unknown> = {}) {
    const deal = await send('POST', '/v1/deals', 201, {
      title: 'Угода',
      pipelineId: pipeline,
      amount: 777,
    })
    const added = await send('POST', `/v1/deals/${deal.id}/products`, 201, {
      productId: course.id,
      quantity: 1,
      ...line,
    })
    const lineId = added.products[0]?.id ?? ''
    return { id: deal.id, added, lineId, path: `/v1/deals/${deal.id}/products/${lineId}` }
  }

  const plain = {
    discount: 0,
    discountType: 'percentage',
    tax: 0,
    taxMethod: 'none',
    comment: null,
  }

  const historyOf = (id: string) =>
    h.owner
      .selectFrom('change_log')
      .select(['field', 'before', 'after'])
      .where('entity_type', '=', 'deal')
      .where('entity_id', '=', id)
      .where('field', '=', 'products')
      .orderBy('occurred_at')
      .orderBy('id')
      .execute()

  it('запрос без новых полей работает как прежде: скидки, налога и примечания нет', async () => {
    const { added, path } = await dealWith({ quantity: 2, unitPrice: 50.5 })
    expect(added).toMatchObject({ amount: 777, productsTotal: 101 })
    expect(added.products).toEqual([
      expect.objectContaining({ quantity: 2, unitPrice: 50.5, total: 101, ...plain }),
    ])
    const changed = await send('PUT', path, 200, { quantity: 3 })
    expect(changed.products).toEqual([
      expect.objectContaining({ quantity: 3, unitPrice: 50.5, total: 151.5, ...plain }),
    ])
  })

  it('все поля сразу: 2,5 × 100 − 10, налог 20 % сверху — 288; сумма сделки прежняя; количество — число', async () => {
    const terms = {
      quantity: 2.5,
      discount: 10,
      discountType: 'amount',
      tax: 20,
      taxMethod: 'exclusive',
      comment: 'Перша консультація',
    }
    const { id, added } = await dealWith({ ...terms, comment: '  Перша консультація\n' })
    const expected = {
      amount: 777,
      productsTotal: 288,
      products: [expect.objectContaining({ ...terms, unitPrice: 100, total: 288 })],
    }
    expect(added).toMatchObject(expected)
    expect(await send('GET', `/v1/deals/${id}`, 200)).toMatchObject(expected)
  })

  it('правка одного поля оставляет остальные; история хранит строку до и после', async () => {
    const { id, path } = await dealWith({ quantity: 2 })
    const steps: [Record<string, unknown>, number][] = [
      [{ discount: 12.5 }, 175],
      [{ tax: 20 }, 175],
      [{ taxMethod: 'exclusive' }, 210],
      [{ taxMethod: 'inclusive' }, 175],
      [{ comment: 'Знижка узгоджена' }, 175],
      [{ quantity: 1.5 }, 131.25],
      [{ discountType: 'amount' }, 137.5],
      [{ discount: 0 }, 150],
      [{ comment: '' }, 150],
    ]
    let state: Record<string, unknown> = { ...plain, quantity: 2, unitPrice: 100, total: 200 }
    for (const [change, total] of steps) {
      const before = state
      state = { ...state, ...change, total }
      if (change.comment === '') state.comment = null
      const deal = await send('PUT', path, 200, change)
      expect(deal, JSON.stringify(change)).toMatchObject({
        amount: 777,
        productsTotal: total,
        products: [state],
      })
      expect((await historyOf(id)).at(-1)).toMatchObject({ before: [before], after: [state] })
    }
    expect(await historyOf(id)).toHaveLength(steps.length + 1)
    // То же самое ещё раз — не изменение: 1,5 в базе — «1.500000».
    await send('PUT', path, 200, { quantity: 1.5, discount: 0, taxMethod: 'inclusive' })
    expect(await historyOf(id)).toHaveLength(steps.length + 1)
  })

  it('«Підставити» берёт сумму со скидкой и налогом', async () => {
    const { id } = await dealWith({ quantity: 1.005, unitPrice: 1 })
    await send('POST', `/v1/deals/${id}/products`, 201, {
      productId: course.id,
      quantity: 1,
      discount: 10,
      tax: 20,
      taxMethod: 'exclusive',
    })
    const applied = await send('POST', `/v1/deals/${id}/apply-products-total`, 200, {})
    // 1,01 + 108; в двоичных дробях первая строка дала бы 1,00.
    expect(applied).toMatchObject({ amount: 109.01, productsTotal: 109.01 })
  })

  it('границы: неверное поле — 400 с путём, ничего не меняется', async () => {
    const { id, path, added } = await dealWith()
    const list = `/v1/deals/${id}/products`
    for (const [change, field] of [
      [{ quantity: 0 }, 'quantity'],
      [{ quantity: -0.5 }, 'quantity'],
      [{ quantity: 1.0000001 }, 'quantity'],
      [{ quantity: 1_000_000.5 }, 'quantity'],
      [{ quantity: '2.5' }, 'quantity'],
      [{ discount: -1 }, 'discount'],
      [{ discount: 100.01 }, 'discount'],
      [{ discount: 1.00001 }, 'discount'],
      [{ discount: 1.005, discountType: 'amount' }, 'discount'],
      [{ discountType: 'unit' }, 'discountType'],
      [{ tax: -1 }, 'tax'],
      [{ tax: 100.01 }, 'tax'],
      [{ tax: 1.00001 }, 'tax'],
      [{ taxMethod: 'top' }, 'taxMethod'],
      [{ comment: 5 }, 'comment'],
      [{ comment: 'я'.repeat(5001) }, 'comment'],
    ] as const) {
      for (const [method, url, body] of [
        ['PUT', path, change],
        ['POST', list, { productId: course.id, quantity: 1, ...change }],
      ] as const) {
        const res = await call(method, url, body)
        expect(res.status, `${method} ${JSON.stringify(change).slice(0, 60)}`).toBe(400)
        expect(await problemOf(res)).toEqual(pathError('INVALID_DEAL', field))
      }
    }
    expect((await send('GET', `/v1/deals/${id}`, 200)).products).toEqual(added.products)
  })

  it('крайние значения принимаются: 0,000001 и 1 000 000 штук, 100 %, примечание в 5 000 знаков, 0,1 + 0,2', async () => {
    const { path } = await dealWith()
    const put = async (change: Record<string, unknown>) =>
      (await send('PUT', path, 200, change)).products[0]
    expect(await put({ quantity: 0.000001 })).toMatchObject({ quantity: 0.000001, total: 0 })
    expect(await put({ quantity: 1_000_000 })).toMatchObject({ total: 100_000_000 })
    expect(await put({ discount: 100, tax: 100 })).toMatchObject({ total: 0 })
    expect(await put({ comment: 'я'.repeat(5000) })).toMatchObject({ comment: 'я'.repeat(5000) })
    // Погрешность двоичной дроби — не лишние знаки.
    expect(await put({ quantity: 0.1 + 0.2, discount: 0 })).toMatchObject({
      quantity: 0.3,
      total: 30,
    })
  })

  it('скидка суммой больше строки — 422, и когда меняют только количество, цену или вид', async () => {
    const tooLarge = async (method: Method, path: string, body: unknown) => {
      const res = await call(method, path, body)
      expect(res.status, JSON.stringify(body)).toBe(422)
      expect(await problemOf(res)).toEqual({ code: 'DISCOUNT_TOO_LARGE' })
    }
    const { id, path } = await dealWith({ quantity: 3, discount: 300, discountType: 'amount' })
    await tooLarge('PUT', path, { discount: 300.01 })
    await tooLarge('PUT', path, { quantity: 2.999999 })
    await tooLarge('PUT', path, { unitPrice: 99.99 })
    await tooLarge('POST', `/v1/deals/${id}/products`, {
      productId: course.id,
      quantity: 1,
      discount: 100.01,
      discountType: 'amount',
    })
    // Сумма 300 процентом быть не может: предел процента — 100.
    const percent = await call('PUT', path, { discountType: 'percentage' })
    expect(percent.status).toBe(400)
    expect(await problemOf(percent)).toEqual(pathError('INVALID_DEAL', 'discount'))
    // Меньше штук и меньше скидка одним запросом — можно.
    const deal = await send('PUT', path, 200, { quantity: 1, discount: 100 })
    expect(deal.products[0]).toMatchObject({ quantity: 1, discount: 100, total: 0 })
  })

  it('перенос снизил цену под скидкой: сумма меньше нуля видна, «Підставити» отказывает, примечание и налог правятся', async () => {
    const { id, lineId, path } = await dealWith({ discount: 80, discountType: 'amount' })
    await h.owner
      .updateTable('deal_product')
      .set({ unit_price: 30 })
      .where('id', '=', lineId)
      .execute()
    const deal = await send('PUT', path, 200, { comment: 'Перевірити ціну', tax: 7 })
    expect(deal).toMatchObject({ amount: 777, productsTotal: -50 })
    const refused = await call('POST', `/v1/deals/${id}/apply-products-total`, {})
    expect(refused.status).toBe(422)
    expect(await problemOf(refused)).toEqual({ code: 'PRODUCTS_TOTAL_NEGATIVE' })
    expect((await send('PUT', path, 200, { discount: 5 })).productsTotal).toBe(25)
  })

  it('описание API: новые поля, пределы и правило скидки — у запроса и у ответа', async () => {
    const res = await h.app.request('http://localhost/v1/openapi.json', {})
    expect(res.status).toBe(200)
    const doc = JSON.stringify(await res.json())
    for (const text of [
      'Скидка суммой — на всю строку, не на единицу',
      '"maxLength":5000',
      '"enum":["percentage","amount"]',
      '"enum":["none","inclusive","exclusive"]',
      'DISCOUNT_TOO_LARGE',
    ]) {
      expect(doc).toContain(text)
    }
  })
})
