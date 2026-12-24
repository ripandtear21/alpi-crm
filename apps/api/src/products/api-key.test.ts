import { randomUUID } from 'node:crypto'
import { setPipedriveMirror } from '@alpi/db'
import {
  fullPermissions,
  IDEMPOTENCY_KEY_HEADER,
  IDEMPOTENT_REPLAYED_HEADER,
  type ProductSummary,
  type RolePermissions,
} from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../testing/api-key.ts'
import { pathError, problemOf } from '../testing/problem.ts'

// Каталог товаров по ключу API (тикеты crm-integrations-api/02, 31) на настоящем PostgreSQL, API ходит
// ролью приложения: чтение с архивными и без, создание и изменение, право роли, изоляция проектов,
// режим зеркала, повтор запроса, описание OpenAPI. Названия — выдуманные.

/** Роль, где есть только право «смотреть» товары — или нет никаких. */
function onlyProducts(view: boolean): RolePermissions {
  const p = fullPermissions()
  for (const resource of Object.keys(p.actions) as (keyof typeof p.actions)[]) {
    p.actions[resource] = view && resource === 'products' ? ['view'] : []
  }
  p.standalone = []
  return p
}

describe('каталог товаров по ключу API', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let projectA: string
  let projectB: string
  /** Товары проекта A (действующие — по названию) и проекта B. */
  let booking: ProductSummary
  let course: ProductSummary
  let archived: ProductSummary
  let productB: ProductSummary
  /** Ключи проекта A: все права; только «товари: бачити»; все права, кроме товаров. */
  let full: KeyClient
  let viewer: KeyClient
  let noProducts: KeyClient
  /** Ключ проекта B со всеми правами. */
  let keyB: KeyClient

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return JSON.parse(text) as T
  }

  /** Отказ целиком: статус и тело без общей части. */
  async function refusal(res: Response) {
    return { status: res.status, body: await problemOf(res) }
  }

  const NOT_FOUND = { status: 404, body: { code: 'PRODUCT_NOT_FOUND' } }
  const DENIED = { status: 403, body: { code: 'PERMISSION_DENIED' } }

  const createProduct = async (body: Record<string, unknown>, project = projectA) =>
    json<ProductSummary>(await admin.api('POST', '/v1/products', { project, body }), 201)

  const products = async (key: KeyClient, query = '') =>
    json<ProductSummary[]>(await key.api('GET', `/v1/products${query}`))

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_products_api_key')
    admin = await h.signIn('owner')
    projectA = (await h.createProject(admin, 'Каталог А')).id
    projectB = (await h.createProject(admin, 'Каталог Б')).id
    course = await createProduct({ name: 'Курс', prices: { EUR: 100, UAH: 4200.5 } })
    booking = await createProduct({ name: 'Бронь', prices: { EUR: 50 } })
    const old = await createProduct({ name: 'Архівний пакет', prices: { USD: 7 } })
    archived = await json<ProductSummary>(
      await admin.api('PUT', `/v1/products/${old.id}`, {
        project: projectA,
        body: { archived: true },
      }),
    )
    productB = await createProduct({ name: 'Товар Б' }, projectB)

    const key = async (projectId: string, p: RolePermissions) =>
      createApiKey(h, admin, projectId, await createRole(h, projectId, p))
    full = await key(projectA, fullPermissions())
    viewer = await key(projectA, onlyProducts(true))
    const blind = fullPermissions()
    blind.actions.products = []
    noProducts = await key(projectA, blind)
    keyB = await key(projectB, fullPermissions())
  })

  afterAll(async () => {
    await h?.stop()
  })

  it('с правом «товари: бачити» — каталог по названию: без архивных, с includeArchived=true — все', async () => {
    expect(await products(viewer)).toEqual([booking, course])
    expect(await products(viewer, '?includeArchived=false')).toEqual([booking, course])
    expect(archived.archivedAt).toEqual(expect.any(String))
    expect(await products(viewer, '?includeArchived=true')).toEqual([archived, booking, course])
  })

  it('ответ ключу — тот же, что сессии', async () => {
    for (const path of [
      '/v1/products',
      '/v1/products?includeArchived=true',
      `/v1/products/${archived.id}`,
    ]) {
      const session = await json(await admin.api('GET', path, { project: projectA }))
      expect({ path, body: await json(await viewer.api('GET', path)) }).toEqual({
        path,
        body: session,
      })
    }
  })

  it('один товар по id, в том числе архивный; нет такого или id не UUID — 404 PRODUCT_NOT_FOUND', async () => {
    for (const product of [course, archived]) {
      expect(await json(await viewer.api('GET', `/v1/products/${product.id}`))).toEqual(product)
    }
    for (const id of [randomUUID(), 'abc']) {
      expect(await refusal(await viewer.api('GET', `/v1/products/${id}`))).toEqual(NOT_FOUND)
    }
  })

  it('неверный includeArchived — 400 с путём к параметру, одинаково ключу и сессии', async () => {
    for (const query of ['includeArchived=1', 'includeArchived=true&includeArchived=true']) {
      const path = `/v1/products?${query}`
      const expected = { status: 400, body: pathError('INVALID_INPUT', 'includeArchived') }
      expect(await refusal(await viewer.api('GET', path))).toEqual(expected)
      expect(await refusal(await admin.api('GET', path, { project: projectA }))).toEqual(expected)
    }
  })

  it('без права «товари: бачити» — 403 на список и на товар', async () => {
    for (const path of [
      '/v1/products',
      '/v1/products?includeArchived=true',
      `/v1/products/${course.id}`,
    ]) {
      expect({ path, ...(await refusal(await noProducts.api('GET', path))) }).toEqual({
        path,
        ...DENIED,
      })
    }
  })

  describe('создание и изменение', () => {
    /** Проект для правок: каталог `projectA` сверяют другие тесты. */
    let project: string
    let writer: KeyClient

    beforeAll(async () => {
      project = (await h.createProject(admin, 'Каталог правок')).id
      writer = await createApiKey(
        h,
        admin,
        project,
        await createRole(h, project, fullPermissions()),
      )
    })

    const create = async (body: object) =>
      json<ProductSummary>(await writer.api('POST', '/v1/products', { body }), 201)

    /** История товара: автор-ключ, поле, было и стало. */
    const history = (id: string) =>
      h.owner
        .selectFrom('change_log')
        .select(['actor_id', 'actor_api_key_id', 'field', 'before', 'after'])
        .where('entity_type', '=', 'product')
        .where('entity_id', '=', id)
        .orderBy('occurred_at')
        .orderBy('field')
        .execute()

    it('ключ создаёт товар, меняет цены и название, убирает в архив и возвращает; автор в истории — ключ', async () => {
      const created = await create({ name: 'Від ключа', prices: { EUR: 50, UAH: 2100.5 } })
      expect(created).toEqual({
        id: expect.any(String),
        name: 'Від ключа',
        prices: { EUR: 50, UAH: 2100.5, USD: null },
        archivedAt: null,
        createdAt: expect.any(String),
      })
      const url = `/v1/products/${created.id}`
      const change = async (body: object) =>
        json<ProductSummary>(await writer.api('PUT', url, { body }))
      const changed = await change({ name: 'Нова назва', prices: { EUR: null } })
      expect(changed).toEqual({
        ...created,
        name: 'Нова назва',
        prices: { ...created.prices, EUR: null },
      })
      const inArchive = await change({ archived: true })
      expect(inArchive.archivedAt).toEqual(expect.any(String))
      expect(await change({ archived: false })).toEqual(changed)
      const author = { actor_id: null, actor_api_key_id: writer.id }
      expect(await history(created.id)).toEqual([
        { ...author, field: 'created', before: false, after: true },
        { ...author, field: 'name', before: null, after: 'Від ключа' },
        { ...author, field: 'priceEur', before: null, after: 50 },
        { ...author, field: 'priceUah', before: null, after: 2100.5 },
        { ...author, field: 'name', before: 'Від ключа', after: 'Нова назва' },
        { ...author, field: 'priceEur', before: 50, after: null },
        { ...author, field: 'archivedAt', before: null, after: inArchive.archivedAt },
        { ...author, field: 'archivedAt', before: inArchive.archivedAt, after: null },
      ])
    })

    it('правку человека история пишет так же, создание — нет; без изменений — ни строки', async () => {
      const product = await createProduct({ name: 'Людський' }, project)
      const change = (body: object) =>
        admin.api('PUT', `/v1/products/${product.id}`, { project, body })
      expect((await change({ name: 'Людський' })).status).toBe(200)
      expect(await history(product.id)).toEqual([])
      expect((await change({ prices: { USD: 5 } })).status).toBe(200)
      expect(await history(product.id)).toEqual([
        { actor_id: admin.id, actor_api_key_id: null, field: 'priceUsd', before: null, after: 5 },
      ])
    })

    it('нужны права «товари: створювати» и «змінювати», каждое своё', async () => {
      const only = async (action: 'create' | 'edit') => {
        const p = fullPermissions()
        p.actions.products = ['view', action]
        return createApiKey(h, admin, project, await createRole(h, project, p))
      }
      const creator = await only('create')
      const editor = await only('edit')
      const product = await create({ name: 'Правами' })
      const url = `/v1/products/${product.id}`
      const body = { name: 'Іншими правами' }
      expect(await refusal(await editor.api('POST', '/v1/products', { body }))).toEqual(DENIED)
      expect(await refusal(await creator.api('PUT', url, { body }))).toEqual(DENIED)
      expect(await json(await editor.api('GET', url))).toEqual(product)
      expect((await creator.api('POST', '/v1/products', { body })).status).toBe(201)
      expect((await editor.api('PUT', url, { body })).status).toBe(200)
      expect(await refusal(await viewer.api('POST', '/v1/products', { body }))).toEqual(DENIED)
    })

    it('товар чужого проекта — 404, и он не меняется; такое же название — второй товар', async () => {
      const update = { body: { name: 'Захоплено', archived: true } }
      const res = await writer.api('PUT', `/v1/products/${productB.id}`, update)
      expect(await refusal(res)).toEqual(NOT_FOUND)
      expect(await json(await keyB.api('GET', `/v1/products/${productB.id}`))).toEqual(productB)
      const same = [await create({ name: 'Двійник' }), await create({ name: 'Двійник' })]
      expect(same[0]?.id).not.toBe(same[1]?.id)
    })

    it('неверное тело — 400 INVALID_PRODUCT с путём, одинаково ключу и сессии', async () => {
      const product = await create({ name: 'Перевірка' })
      for (const [method, url, body, path] of [
        ['POST', '/v1/products', { prices: { EUR: 1 } }, 'name'],
        ['POST', '/v1/products', { name: 'А', prices: { EUR: -1 } }, 'prices.EUR'],
        ['POST', '/v1/products', { name: 'А', color: 'red' }, 'color'],
        ['PUT', `/v1/products/${product.id}`, { prices: { EUR: 1.234 } }, 'prices.EUR'],
        ['PUT', `/v1/products/${product.id}`, { archived: 'yes' }, 'archived'],
      ] as const) {
        const expected = { status: 400, body: pathError('INVALID_PRODUCT', path) }
        expect(await refusal(await writer.api(method, url, { body }))).toEqual(expected)
        expect(await refusal(await admin.api(method, url, { project, body }))).toEqual(expected)
      }
    })

    it('повтор с тем же Idempotency-Key — тот же товар, второго нет', async () => {
      const options = {
        body: { name: 'Один раз' },
        headers: { [IDEMPOTENCY_KEY_HEADER]: randomUUID() },
      }
      const first = await json<ProductSummary>(
        await writer.api('POST', '/v1/products', options),
        201,
      )
      const again = await writer.api('POST', '/v1/products', options)
      expect(again.headers.get(IDEMPOTENT_REPLAYED_HEADER)).toBe('true')
      expect(await json(again, 201)).toEqual(first)
      const all = await products(writer)
      expect(all.filter((product) => product.name === 'Один раз')).toEqual([first])
    })

    it('проект в зеркале: читать можно, создать и изменить — 409', async () => {
      const product = await create({ name: 'Дзеркало' })
      await setPipedriveMirror(h.owner, project, true)
      try {
        const mirror = { status: 409, body: { code: 'PROJECT_MIRROR_READ_ONLY' } }
        const url = `/v1/products/${product.id}`
        const body = { name: 'Не пройде' }
        expect(await refusal(await writer.api('POST', '/v1/products', { body }))).toEqual(mirror)
        expect(await refusal(await writer.api('PUT', url, { body }))).toEqual(mirror)
        expect(await json(await writer.api('GET', url))).toEqual(product)
      } finally {
        await setPipedriveMirror(h.owner, project, false)
      }
    })
  })

  it('изоляция: ключ проекта B видит только свой каталог; товар проекта A — 404', async () => {
    expect(await products(keyB, '?includeArchived=true')).toEqual([productB])
    for (const product of [course, archived]) {
      const res = await keyB.api('GET', `/v1/products/${product.id}`)
      expect(await refusal(res)).toEqual(NOT_FOUND)
    }
    expect(await refusal(await full.api('GET', `/v1/products/${productB.id}`))).toEqual(NOT_FOUND)
  })

  it('описание OpenAPI: маршруты каталога с примерами, удаления нет', async () => {
    type Operation = {
      parameters?: { name: string; required?: boolean }[]
      responses: Record<string, { content?: Record<string, { example?: unknown }> }>
    }
    const doc = await json<{ paths: Record<string, Record<string, Operation>> }>(
      await h.app.request('http://localhost/v1/openapi.json', {}),
    )
    const described = Object.entries(doc.paths)
      .filter(([path]) => /^\/products(\/|$)/.test(path))
      .flatMap(([path, methods]) =>
        Object.entries(methods).map(([method, operation]) => ({
          route: `${method} ${path}`,
          parameters: operation.parameters?.map((p) => [p.name, p.required ?? false]),
          example: (operation.responses['200'] ?? operation.responses['201'])?.content?.[
            'application/json'
          ]?.example,
        })),
      )
    expect(described.sort((a, b) => (a.route < b.route ? -1 : 1))).toEqual([
      {
        route: 'get /products',
        parameters: [['includeArchived', false]],
        example: expect.anything(),
      },
      { route: 'get /products/{id}', parameters: [['id', true]], example: expect.anything() },
      {
        route: 'post /products',
        parameters: [['idempotency-key', false]],
        example: expect.anything(),
      },
      { route: 'put /products/{id}', parameters: [['id', true]], example: expect.anything() },
    ])
  })
})
