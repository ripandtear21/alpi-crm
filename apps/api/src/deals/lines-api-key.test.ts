import { randomUUID } from 'node:crypto'
import {
  type FieldDefinitionSummary,
  type FieldGroupSummary,
  fullPermissions,
  type ProductSummary,
  type RolePermissions,
} from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  type ApiHarness,
  type Method,
  type SignedInUser,
  startApiHarness,
} from '../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../testing/api-key.ts'
import { pathError, problemOf } from '../testing/problem.ts'
import type { DealView } from './store.ts'

// Строки товаров сделки по ключу API (тикет crm-integrations-api/02) на настоящем PostgreSQL, API
// ходит ролью приложения: добавить, изменить, удалить; сумма сделки не меняется (ADR 0003); права
// и охват роли ключа; повтор с Idempotency-Key; изоляция проектов; проект в зеркале Pipedrive;
// бронь и пакет строками с `createdAt`; описание OpenAPI. Названия и имена — выдуманные.

/** Полные права, кроме того, что меняет `change`. */
function permissions(change: (p: RolePermissions) => void = () => {}): RolePermissions {
  const p = fullPermissions()
  change(p)
  return p
}

/** Время ответа API: ISO 8601 в UTC. */
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

describe('строки товаров сделки по ключу API', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let manager: SignedInUser
  let projectA: string
  let projectB: string
  /** Проект в зеркале Pipedrive: данные только читаются. */
  let mirror: string
  const pipelines: Record<string, { pipeline_id: string; stage_id: string }> = {}
  let course: ProductSummary
  let booking: ProductSummary
  let archived: ProductSummary
  let productB: ProductSummary
  let customField: FieldDefinitionSummary
  /** Ключи проекта A: все права; только смотреть; охват «свои»; видит все, меняет «свои». */
  let full: KeyClient
  let viewOnly: KeyClient
  let own: KeyClient
  let readAll: KeyClient
  /** Меняет сделки, но каталога не видит: без «товари: бачити». */
  let noProducts: KeyClient
  /** Ключи со всеми правами проекта B и проекта в зеркале. */
  let keyB: KeyClient
  let keyMirror: KeyClient
  let counter = 0

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return JSON.parse(text) as T
  }

  /** Отказ целиком: статус и тело без общей части. */
  async function refusal(res: Response) {
    return { status: res.status, body: await problemOf(res) }
  }
  const refused = (status: number, code: string) => ({ status, body: { code } })

  const asAdmin = (method: Method, path: string, body?: unknown, project = projectA) =>
    admin.api(method, `/v1${path}`, { project, body })

  const createProduct = async (body: Record<string, unknown>, project = projectA) =>
    json<ProductSummary>(await asAdmin('POST', '/products', body, project), 201)

  async function createPipeline(projectId: string) {
    const n = ++counter
    const { id } = await h.owner
      .insertInto('pipeline')
      .values({ project_id: projectId, code: `lines${n}`, name: `Воронка ${n}`, position: n })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stage = await h.owner
      .insertInto('stage')
      .values({ project_id: projectId, pipeline_id: id, name: 'Новий', position: 1 })
      .returning('id')
      .executeTakeFirstOrThrow()
    pipelines[projectId] = { pipeline_id: id, stage_id: stage.id }
  }

  /** Сделка в обход API: в UAH на сумму 777, в общей очереди, если не назван ответственный. */
  async function seedDeal(
    options: { projectId?: string; owner?: string; custom?: Record<string, unknown> } = {},
  ): Promise<string> {
    const projectId = options.projectId ?? projectA
    const contact = await h.owner
      .insertInto('contact')
      .values({ project_id: projectId, first_name: `Клієнт ${++counter}` })
      .returning('id')
      .executeTakeFirstOrThrow()
    const { id } = await h.owner
      .insertInto('deal')
      .values({
        project_id: projectId,
        title: `Угода ${counter}`,
        ...(pipelines[projectId] ?? { pipeline_id: '', stage_id: '' }),
        primary_contact_id: contact.id,
        owner_id: options.owner ?? null,
        amount: 777,
        currency: 'UAH',
        custom: JSON.stringify(options.custom ?? {}),
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  /** Строка товара в обход API. */
  async function seedLine(
    dealId: string,
    productId: string,
    projectId = projectA,
    createdAt = new Date(),
  ): Promise<string> {
    const { id } = await h.owner
      .insertInto('deal_product')
      .values({
        project_id: projectId,
        deal_id: dealId,
        product_id: productId,
        quantity: 1,
        unit_price: 10,
        created_at: createdAt,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  /** Строки сделки в базе, как их видит владелец таблиц. */
  const linesOf = (dealId: string) =>
    h.owner
      .selectFrom('deal_product')
      .select(['id', 'product_id', 'quantity', 'unit_price', 'created_by'])
      .where('deal_id', '=', dealId)
      .orderBy('created_at')
      .orderBy('id')
      .execute()

  const readDeal = async (key: KeyClient, id: string) =>
    json<DealView>(await key.api('GET', `/v1/deals/${id}`))

  const add = (key: KeyClient, dealId: string, body: unknown, headers?: Record<string, string>) =>
    key.api('POST', `/v1/deals/${dealId}/products`, { body, ...(headers ? { headers } : {}) })
  const update = (key: KeyClient, dealId: string, lineId: string, body: unknown) =>
    key.api('PUT', `/v1/deals/${dealId}/products/${lineId}`, { body })
  const remove = (key: KeyClient, dealId: string, lineId: string) =>
    key.api('DELETE', `/v1/deals/${dealId}/products/${lineId}`)

  /** Все три изменения строк сделки `dealId` ключом `key`: ответы по порядку. */
  async function changeEach(key: KeyClient, dealId: string, lineId: string, productId: string) {
    return [
      await refusal(await add(key, dealId, { productId, quantity: 1 })),
      await refusal(await update(key, dealId, lineId, { quantity: 9 })),
      await refusal(await remove(key, dealId, lineId)),
    ]
  }

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_deal_lines_api_key')
    admin = await h.signIn('owner')
    manager = await h.signIn()
    projectA = (await h.createProject(admin, 'Рядки А')).id
    projectB = (await h.createProject(admin, 'Рядки Б')).id
    mirror = (await h.createProject(admin, 'Дзеркало')).id
    await h.addMember(projectA, manager.id, 'manager')
    for (const project of [projectA, projectB, mirror]) await createPipeline(project)

    course = await createProduct({ name: 'Пакет «Старт»', prices: { EUR: 100, UAH: 4200.5 } })
    booking = await createProduct({ name: 'Бронь', prices: { EUR: 50, UAH: 2100 } })
    const old = await createProduct({ name: 'Старий пакет', prices: { UAH: 1 } })
    archived = await json<ProductSummary>(
      await asAdmin('PUT', `/products/${old.id}`, { archived: true }),
    )
    productB = await createProduct({ name: 'Товар Б', prices: { UAH: 1 } }, projectB)

    const group = await json<FieldGroupSummary>(
      await asAdmin('POST', '/field-groups', { entity: 'deal', nameUk: 'Оплата' }),
      201,
    )
    customField = await json<FieldDefinitionSummary>(
      await asAdmin('POST', '/fields', {
        groupId: group.id,
        nameUk: 'Сторінка оплати',
        code: 'payment_page',
        type: 'text',
      }),
      201,
    )

    const key = async (projectId: string, p: RolePermissions) =>
      createApiKey(h, admin, projectId, await createRole(h, projectId, p))
    full = await key(projectA, permissions())
    viewOnly = await key(
      projectA,
      permissions((p) => {
        p.actions.deals = ['view']
      }),
    )
    own = await key(
      projectA,
      permissions((p) => {
        p.scopes.deals = { read: 'own', write: 'own' }
      }),
    )
    readAll = await key(
      projectA,
      permissions((p) => {
        p.scopes.deals = { read: 'all', write: 'own' }
      }),
    )
    noProducts = await key(
      projectA,
      permissions((p) => {
        p.actions.products = []
      }),
    )
    keyB = await key(projectB, permissions())
    keyMirror = await key(mirror, permissions())
  })

  afterAll(async () => {
    await h?.stop()
  })

  describe('добавить, изменить, удалить', () => {
    it('цена из каталога в валюте сделки и своя цена; сумма сделки не меняется; автор истории и журнала — ключ', async () => {
      const id = await seedDeal()
      const first = await json<DealView>(
        await add(full, id, { productId: course.id, quantity: 2 }),
        201,
      )
      expect(first).toMatchObject({ id, amount: 777, productsTotal: 8401 })
      expect(first.products).toEqual([
        {
          id: expect.any(String),
          productId: course.id,
          name: 'Пакет «Старт»',
          quantity: 2,
          unitPrice: 4200.5,
          discount: 0,
          discountType: 'percentage',
          tax: 0,
          taxMethod: 'none',
          comment: null,
          total: 8401,
          createdAt: expect.stringMatching(ISO),
        },
      ])

      const second = await json<DealView>(
        await add(full, id, { productId: booking.id, quantity: 1, unitPrice: 1500.25 }),
        201,
      )
      expect(second).toMatchObject({ amount: 777, productsTotal: 9901.25 })
      const [kept, line] = second.products
      expect(kept).toEqual(first.products[0])
      expect(line).toMatchObject({ productId: booking.id, unitPrice: 1500.25, total: 1500.25 })

      const lineId = line?.id ?? ''
      const changed = await json<DealView>(await update(full, id, lineId, { quantity: 3 }))
      expect(changed).toMatchObject({ amount: 777, productsTotal: 12901.75 })
      // Меняется только количество: цена и время добавления прежние.
      expect(changed.products).toEqual([kept, { ...line, quantity: 3, total: 4500.75 }])
      const repriced = await json<DealView>(await update(full, id, lineId, { unitPrice: 0 }))
      expect(repriced.products).toEqual([kept, { ...line, quantity: 3, unitPrice: 0, total: 0 }])

      const removed = await remove(full, id, lineId)
      expect([removed.status, await removed.text()]).toEqual([204, ''])
      expect(await readDeal(full, id)).toMatchObject({
        amount: 777,
        products: [kept],
        productsTotal: 8401,
      })
      // Повтор удаления ничего не находит: другая строка на месте.
      expect(await refusal(await remove(full, id, lineId))).toEqual(refused(404, 'LINE_NOT_FOUND'))
      expect(await linesOf(id)).toEqual([expect.objectContaining({ created_by: null })])

      const history = await h.owner
        .selectFrom('change_log')
        .select(['field', 'actor_id', 'actor_api_key_id'])
        .where('entity_type', '=', 'deal')
        .where('entity_id', '=', id)
        .execute()
      expect(history).toEqual(
        Array.from({ length: 5 }, () => ({
          field: 'products',
          actor_id: null,
          actor_api_key_id: full.id,
        })),
      )
      const audit = await h.owner
        .selectFrom('audit_log')
        .select('details')
        .where('action', '=', 'api_key.request')
        .where('actor_api_key_id', '=', full.id)
        .execute()
      const paths = audit.map((a) => (a.details as { path: string }).path)
      expect(paths).toContain(`/v1/deals/${id}/products`)
      expect(paths).toContain(`/v1/deals/${id}/products/${lineId}`)
    })

    it('архивный товар — 422 PRODUCT_ARCHIVED; нет цены в валюте сделки — 422 PRICE_REQUIRED; строк не прибавилось', async () => {
      const id = await seedDeal()
      const noPrice = await createProduct({ name: 'Лише EUR', prices: { EUR: 7 } })
      expect(
        await refusal(await add(full, id, { productId: archived.id, quantity: 1, unitPrice: 5 })),
      ).toEqual(refused(422, 'PRODUCT_ARCHIVED'))
      expect(await refusal(await add(full, id, { productId: noPrice.id, quantity: 1 }))).toEqual(
        refused(422, 'PRICE_REQUIRED'),
      )
      expect(await linesOf(id)).toEqual([])
    })

    it('неверное тело — 400 INVALID_DEAL с путём, одинаково ключу и сессии', async () => {
      const id = await seedDeal()
      const lineId = await seedLine(id, course.id)
      const line = `/v1/deals/${id}/products/${lineId}`
      const list = `/v1/deals/${id}/products`
      const productId = course.id
      const before = await linesOf(id)
      for (const [method, path, body, field] of [
        ['POST', list, { productId, quantity: 0 }, 'quantity'],
        ['POST', list, { productId, quantity: 1.0000001 }, 'quantity'],
        ['POST', list, { productId, quantity: 1_000_001 }, 'quantity'],
        ['POST', list, { productId }, 'quantity'],
        ['POST', list, { quantity: 1 }, 'productId'],
        ['POST', list, { productId: 'abc', quantity: 1 }, 'productId'],
        ['POST', list, { productId, quantity: 1, unitPrice: -1 }, 'unitPrice'],
        ['POST', list, { productId, quantity: 1, unitPrice: 1.005 }, 'unitPrice'],
        ['POST', list, { productId, quantity: 1, unitPrice: '5' }, 'unitPrice'],
        ['POST', list, { productId, quantity: 1, discount: 101 }, 'discount'],
        ['POST', list, { productId, quantity: 1, vat: 5 }, 'vat'],
        ['PUT', line, { taxMethod: 'top' }, 'taxMethod'],
        ['PUT', line, { quantity: 0 }, 'quantity'],
        ['PUT', line, { unitPrice: 1.005 }, 'unitPrice'],
        ['PUT', line, { productId: booking.id }, 'productId'],
        ['PUT', line, {}, ''],
      ] as const) {
        const expected = { body, status: 400, problem: pathError('INVALID_DEAL', field) }
        for (const send of [
          () => full.api(method, path, { body }),
          () => admin.api(method, path, { project: projectA, body }),
        ]) {
          const { status, body: problem } = await refusal(await send())
          expect({ body, status, problem }).toEqual(expected)
        }
      }
      expect(await linesOf(id)).toEqual(before)
    })

    it('нет товара, сделки или строки; строка другой сделки — 404, ничего не меняется', async () => {
      const id = await seedDeal()
      const other = await seedDeal()
      const otherLine = await seedLine(other, course.id)
      const before = await linesOf(other)
      const body = { productId: course.id, quantity: 1 }
      expect(await refusal(await add(full, id, { ...body, productId: randomUUID() }))).toEqual(
        refused(404, 'PRODUCT_NOT_FOUND'),
      )
      for (const missing of [randomUUID(), 'abc']) {
        expect(await refusal(await add(full, missing, body))).toEqual(
          refused(404, 'DEAL_NOT_FOUND'),
        )
      }
      for (const lineId of [otherLine, randomUUID(), 'abc']) {
        const expected = refused(404, 'LINE_NOT_FOUND')
        expect(await refusal(await update(full, id, lineId, { quantity: 2 }))).toEqual(expected)
        expect(await refusal(await remove(full, id, lineId))).toEqual(expected)
      }
      expect(await linesOf(id)).toEqual([])
      expect(await linesOf(other)).toEqual(before)
    })

    it('«підставити» (apply-products-total) ключу закрыто — 403 API_KEY_NOT_ALLOWED, сумма прежняя', async () => {
      const id = await seedDeal()
      await seedLine(id, course.id)
      const res = await full.api('POST', `/v1/deals/${id}/apply-products-total`, { body: {} })
      expect(await refusal(res)).toEqual(refused(403, 'API_KEY_NOT_ALLOWED'))
      expect(await readDeal(full, id)).toMatchObject({ amount: 777, productsTotal: 10 })
    })
  })

  describe('бронь и пакет — строки товаров', () => {
    it('две строки с createdAt; пользовательские поля и всё остальное в сделке прежние, новых полей нет', async () => {
      const id = await seedDeal({ custom: { [customField.code]: 'https://example.com/pay/1' } })
      const before = await readDeal(full, id)
      expect(before.custom).toEqual({ [customField.code]: 'https://example.com/pay/1' })

      await json(await add(full, id, { productId: booking.id, quantity: 1 }), 201)
      const after = await json<DealView>(
        await add(full, id, { productId: course.id, quantity: 1 }),
        201,
      )
      const createdAt = expect.stringMatching(ISO)
      expect(after.products).toEqual([
        expect.objectContaining({ productId: booking.id, name: 'Бронь', createdAt }),
        expect.objectContaining({ productId: course.id, name: 'Пакет «Старт»', createdAt }),
      ])
      // «Час оновлення» — активность сделки; остальное, включая набор полей, то же.
      const rest = ({ products: _p, productsTotal: _t, updatedAt: _u, ...deal }: DealView) => deal
      expect(rest(after)).toEqual(rest(before))
    })

    it('createdAt — время строки в базе, а не время ответа', async () => {
      const id = await seedDeal()
      const bookedAt = '2026-01-15T09:30:00.000Z'
      await seedLine(id, booking.id, projectA, new Date(bookedAt))
      expect((await readDeal(full, id)).products).toEqual([
        expect.objectContaining({ productId: booking.id, createdAt: bookedAt }),
      ])
    })
  })

  describe('права и охват роли ключа', () => {
    it('без «сделки: изменять» — 403 на все три запроса, строки прежние', async () => {
      const id = await seedDeal()
      const lineId = await seedLine(id, course.id)
      const before = await linesOf(id)
      const denied = refused(403, 'PERMISSION_DENIED')
      expect(await changeEach(viewOnly, id, lineId, course.id)).toEqual([denied, denied, denied])
      expect(await linesOf(id)).toEqual(before)
    })

    it('охват «свои»: сделка менеджера — 404; сделка общей очереди меняется', async () => {
      const id = await seedDeal({ owner: manager.id })
      const lineId = await seedLine(id, course.id)
      const before = await linesOf(id)
      const missing = refused(404, 'DEAL_NOT_FOUND')
      expect(await changeEach(own, id, lineId, course.id)).toEqual([missing, missing, missing])
      expect(await linesOf(id)).toEqual(before)

      const queue = await seedDeal()
      await json(await add(own, queue, { productId: course.id, quantity: 1 }), 201)
      expect(await linesOf(queue)).toHaveLength(1)
    })

    it('без «товари: бачити», но с «сделки: изменять»: каталог закрыт — 403, строка добавляется — 201', async () => {
      const id = await seedDeal()
      expect(await refusal(await noProducts.api('GET', '/v1/products'))).toEqual(
        refused(403, 'PERMISSION_DENIED'),
      )
      const deal = await json<DealView>(
        await add(noProducts, id, { productId: course.id, quantity: 1 }),
        201,
      )
      expect(deal.products).toEqual([expect.objectContaining({ productId: course.id })])
    })

    it('видит все сделки, меняет «свои»: сделка менеджера — 403, строки прежние', async () => {
      const id = await seedDeal({ owner: manager.id })
      const lineId = await seedLine(id, course.id)
      const before = await linesOf(id)
      const denied = refused(403, 'PERMISSION_DENIED')
      expect((await readDeal(readAll, id)).products).toHaveLength(1)
      expect(await changeEach(readAll, id, lineId, course.id)).toEqual([denied, denied, denied])
      expect(await linesOf(id)).toEqual(before)
    })
  })

  describe('история сделки', () => {
    it('снимки products «было → стало» — строки ответа вместе с createdAt; у изменённой строки он прежний', async () => {
      const id = await seedDeal()
      const added = await json<DealView>(
        await add(full, id, { productId: booking.id, quantity: 1 }),
        201,
      )
      const lineId = added.products[0]?.id ?? ''
      const changed = await json<DealView>(await update(full, id, lineId, { quantity: 2 }))
      expect((await remove(full, id, lineId)).status).toBe(204)

      const line = { ...added.products[0], createdAt: expect.stringMatching(ISO) }
      expect(changed.products).toEqual([
        { ...line, quantity: 2, total: 4200, createdAt: added.products[0]?.createdAt },
      ])
      const history = await json<Record<string, unknown>[]>(
        await asAdmin('GET', `/deals/${id}/history`),
      )
      const entry = (before: unknown, after: unknown) =>
        expect.objectContaining({ field: 'products', actorApiKeyId: full.id, before, after })
      expect(history).toEqual([
        entry(changed.products, []),
        entry(added.products, changed.products),
        entry([], added.products),
      ])
      // Строка записана созданной этой операцией ключа: откат ключа за период её удалит.
      const created = await h.owner
        .selectFrom('history_operation_created')
        .select('entity_type')
        .where('entity_id', '=', lineId)
        .execute()
      expect(created).toEqual([{ entity_type: 'deal_product' }])
    })
  })

  describe('повтор с Idempotency-Key', () => {
    it('второй такой же POST не создаёт вторую строку: тот же ответ с Idempotent-Replayed: true', async () => {
      const id = await seedDeal()
      const body = { productId: booking.id, quantity: 1 }
      const headers = { 'Idempotency-Key': randomUUID() }
      const first = await add(full, id, body, headers)
      expect(first.headers.get('Idempotent-Replayed')).toBeNull()
      const created = await json<DealView>(first, 201)
      const second = await add(full, id, body, headers)
      expect(second.headers.get('Idempotent-Replayed')).toBe('true')
      expect(await json<DealView>(second, 201)).toEqual(created)
      expect(await linesOf(id)).toHaveLength(1)

      // То же значение с другим телом — отказ, а не вторая строка.
      const reused = await add(full, id, { ...body, quantity: 2 }, headers)
      expect(await refusal(reused)).toEqual(refused(422, 'IDEMPOTENCY_KEY_REUSED'))
      expect(await linesOf(id)).toHaveLength(1)
    })

    it('два одинаковых POST одновременно — одна строка', async () => {
      const id = await seedDeal()
      const headers = { 'Idempotency-Key': randomUUID() }
      const send = () => add(full, id, { productId: booking.id, quantity: 1 }, headers)
      const answers = await Promise.all([send(), send()])
      expect(answers.map((res) => res.status)).toEqual([201, 201])
      expect(answers.map((res) => res.headers.get('Idempotent-Replayed')).sort()).toEqual([
        null,
        'true',
      ])
      expect(await linesOf(id)).toHaveLength(1)
    })
  })

  describe('изоляция проектов', () => {
    it('ключ проекта B: сделка проекта A — 404, даже со своим товаром; её строки прежние', async () => {
      const id = await seedDeal()
      const lineId = await seedLine(id, course.id)
      const before = await linesOf(id)
      const missing = refused(404, 'DEAL_NOT_FOUND')
      for (const productId of [productB.id, course.id]) {
        expect(await changeEach(keyB, id, lineId, productId)).toEqual([missing, missing, missing])
      }
      expect(await linesOf(id)).toEqual(before)
    })

    it('товар и строка проекта A в сделке проекта B — 404: строка не добавлена и не изменена', async () => {
      const dealA = await seedDeal()
      const lineA = await seedLine(dealA, course.id)
      const before = await linesOf(dealA)
      const dealB = await seedDeal({ projectId: projectB })
      expect(await changeEach(keyB, dealB, lineA, course.id)).toEqual([
        refused(404, 'PRODUCT_NOT_FOUND'),
        refused(404, 'LINE_NOT_FOUND'),
        refused(404, 'LINE_NOT_FOUND'),
      ])
      expect(await linesOf(dealB)).toEqual([])
      expect(await linesOf(dealA)).toEqual(before)
    })
  })

  describe('проект в зеркале Pipedrive', () => {
    it('изменение строк — 409 PROJECT_MIRROR_READ_ONLY, как у PATCH сделки; чтение — 200; после зеркала тот же Idempotency-Key действует', async () => {
      const product = await createProduct({ name: 'Бронь', prices: { UAH: 2100 } }, mirror)
      const id = await seedDeal({ projectId: mirror })
      const lineId = await seedLine(id, product.id, mirror)
      const before = await linesOf(id)
      const setMirror = (pipedrive_mirror: boolean) =>
        h.owner.updateTable('project').set({ pipedrive_mirror }).where('id', '=', mirror).execute()
      await setMirror(true)

      const readOnly = await refusal(
        await keyMirror.api('PATCH', `/v1/deals/${id}`, { body: { title: 'Інша' } }),
      )
      expect(readOnly).toEqual(refused(409, 'PROJECT_MIRROR_READ_ONLY'))
      expect(await changeEach(keyMirror, id, lineId, product.id)).toEqual([
        readOnly,
        readOnly,
        readOnly,
      ])
      const body = { productId: product.id, quantity: 1 }
      const headers = { 'Idempotency-Key': randomUUID() }
      expect(await refusal(await add(keyMirror, id, body, headers))).toEqual(readOnly)
      expect(await linesOf(id)).toEqual(before)
      expect((await readDeal(keyMirror, id)).products).toHaveLength(1)
      expect(await json<ProductSummary[]>(await keyMirror.api('GET', '/v1/products'))).toEqual([
        product,
      ])

      await setMirror(false)
      await json(await add(keyMirror, id, body, headers), 201)
      expect(await linesOf(id)).toHaveLength(2)
    })
  })

  it('описание OpenAPI: три маршрута строк с примерами, Idempotency-Key у POST, createdAt в строке сделки', async () => {
    type Media = { content?: Record<string, { example?: unknown }> }
    type Operation = {
      parameters?: { name: string; in: string }[]
      requestBody?: Media
      responses: Record<string, Media>
    }
    type Schema = { required?: string[]; properties?: Record<string, Schema>; items?: Schema }
    const doc = await json<{
      paths: Record<string, Record<string, Operation>>
      components: { schemas: Record<string, Schema> }
    }>(await h.app.request('http://localhost/v1/openapi.json', {}))
    const example = (media: Media | undefined) => media?.content?.['application/json']?.example
    const described = Object.entries(doc.paths)
      .filter(([path]) => /^\/deals\/.*product/.test(path))
      .flatMap(([path, methods]) =>
        Object.entries(methods).map(([method, operation]) => ({
          route: `${method} ${path}`,
          headers: operation.parameters?.filter((p) => p.in === 'header').map((p) => p.name),
          request: example(operation.requestBody),
          // Свой успешный ответ — единственный 2xx.
          success: Object.entries(operation.responses)
            .filter(([status]) => status.startsWith('2'))
            .map(([status, response]) => [status, example(response)]),
        })),
      )
    const withLine = expect.objectContaining({
      products: [expect.objectContaining({ createdAt: expect.stringMatching(ISO) })],
    })
    expect(described.sort((a, b) => (a.route < b.route ? -1 : 1))).toEqual([
      {
        route: 'delete /deals/{id}/products/{lineId}',
        headers: [],
        request: undefined,
        success: [['204', undefined]],
      },
      {
        route: 'post /deals/{id}/products',
        headers: ['idempotency-key'],
        request: { productId: expect.any(String), quantity: 1 },
        success: [['201', withLine]],
      },
      {
        route: 'put /deals/{id}/products/{lineId}',
        headers: [],
        request: { quantity: 1, unitPrice: 2100, discount: 10, discountType: 'percentage' },
        success: [['200', withLine]],
      },
    ])
    const line = doc.components.schemas.Deal?.properties?.products?.items
    expect(line?.required).toContain('createdAt')
  })
})
