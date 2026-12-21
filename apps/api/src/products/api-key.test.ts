import { randomUUID } from 'node:crypto'
import { fullPermissions, type ProductSummary, type RolePermissions } from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../testing/api-key.ts'
import { pathError, problemFields } from '../testing/problem.ts'

// Каталог товаров по ключу API (тикет crm-integrations-api/02) на настоящем PostgreSQL, API ходит
// ролью приложения: чтение с архивными и без, право роли, изоляция проектов, закрытые для ключа
// создание и изменение, описание OpenAPI. Названия — выдуманные.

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
    return { status: res.status, body: problemFields(await res.json(), res.status) }
  }

  const NOT_FOUND = { status: 404, body: { code: 'PRODUCT_NOT_FOUND' } }
  const DENIED = { status: 403, body: { code: 'PERMISSION_DENIED' } }
  const NOT_ALLOWED = { status: 403, body: { code: 'API_KEY_NOT_ALLOWED' } }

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

  it('создание и изменение товара ключом со всеми правами — 403 API_KEY_NOT_ALLOWED, каталог прежний', async () => {
    const create = await full.api('POST', '/v1/products', { body: { name: 'Від ключа' } })
    expect(await refusal(create)).toEqual(NOT_ALLOWED)
    const update = await full.api('PUT', `/v1/products/${course.id}`, { body: { name: 'Злам' } })
    expect(await refusal(update)).toEqual(NOT_ALLOWED)
    expect(await products(full, '?includeArchived=true')).toEqual([archived, booking, course])
  })

  it('изоляция: ключ проекта B видит только свой каталог; товар проекта A — 404', async () => {
    expect(await products(keyB, '?includeArchived=true')).toEqual([productB])
    for (const product of [course, archived]) {
      const res = await keyB.api('GET', `/v1/products/${product.id}`)
      expect(await refusal(res)).toEqual(NOT_FOUND)
    }
    expect(await refusal(await full.api('GET', `/v1/products/${productB.id}`))).toEqual(NOT_FOUND)
  })

  it('описание OpenAPI: ровно два маршрута чтения каталога с примерами', async () => {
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
          example: operation.responses['200']?.content?.['application/json']?.example,
        })),
      )
    expect(described.sort((a, b) => (a.route < b.route ? -1 : 1))).toEqual([
      {
        route: 'get /products',
        parameters: [['includeArchived', false]],
        example: expect.anything(),
      },
      { route: 'get /products/{id}', parameters: [['id', true]], example: expect.anything() },
    ])
  })
})
