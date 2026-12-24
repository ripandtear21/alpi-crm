import { randomUUID } from 'node:crypto'
import {
  type DealLabelSummary,
  type FieldGroupSummary,
  fullPermissions,
  MAX_LINE_COMMENT_LENGTH,
  MAX_NEW_DEAL_LINES,
  type ProductSummary,
  type RolePermissions,
} from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { ContactView } from '../contacts/contacts.ts'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../testing/api-key.ts'
import { pathError, problemOf } from '../testing/problem.ts'
import { isDealCreate, MAX_NEW_DEAL_BODY_BYTES } from './openapi.ts'
import type { DealView } from './store.ts'

// Создание сделки со всеми полями окна «Нова угода» и товарами одним запросом (тикет crm-deals/31) —
// на настоящем PostgreSQL, API ходит ролью приложения: сделка, клиент и товары пишутся вместе или не
// пишется ничего. Имена, номера и названия — выдуманные.

function permissions(change: (p: RolePermissions) => void = () => {}): RolePermissions {
  const p = fullPermissions()
  change(p)
  return p
}

describe('создание сделки с товарами', () => {
  let h: ApiHarness
  let admin: SignedInUser
  /** Создаёт сделки, но менять их не может; видит не все группы полей. */
  let limited: SignedInUser
  let project: string
  let other: string
  let pipeline: string
  let course: ProductSummary
  let booking: ProductSummary
  let archived: ProductSummary
  let alien: ProductSummary
  let label: DealLabelSummary
  let secretCode: string
  let key: KeyClient
  let createOnlyKey: KeyClient

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return JSON.parse(text) as T
  }

  const send = async <T>(path: string, body: unknown, inProject = project) =>
    json<T>(await admin.api('POST', `/v1${path}`, { project: inProject, body }), 201)

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_create_with_products')
    admin = await h.signIn('owner')
    limited = await h.signIn()
    project = (await h.createProject(admin, 'Нова угода')).id
    other = (await h.createProject(admin, 'Інший проєкт')).id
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
    course = await send('/products', { name: 'Курс', prices: { EUR: 100, UAH: 4200.5 } })
    booking = await send('/products', { name: 'Бронь', prices: { UAH: 2100 } })
    const old = await send<ProductSummary>('/products', { name: 'Старий', prices: { EUR: 1 } })
    archived = await json(
      await admin.api('PUT', `/v1/products/${old.id}`, { project, body: { archived: true } }),
    )
    alien = await send('/products', { name: 'Чужий товар', prices: { EUR: 1 } }, other)
    label = await send('/deal-labels', { name: 'VIP', color: 'green' })
    for (const [entity, code] of [
      ['deal', 'source'],
      ['contact', 'city'],
    ]) {
      const group = await send<FieldGroupSummary>('/field-groups', { entity, nameUk: 'Анкета' })
      await send('/fields', { groupId: group.id, nameUk: 'Поле', code, type: 'text' })
    }
    const secret = await send<FieldGroupSummary>('/field-groups', {
      entity: 'deal',
      nameUk: 'Службове',
    })
    secretCode = 'margin'
    await send('/fields', { groupId: secret.id, nameUk: 'Маржа', code: secretCode, type: 'text' })

    const createOnly = permissions((p) => {
      p.actions.deals = ['view', 'create']
      p.fieldGroups[secret.id] = 'hidden'
    })
    const role = await createRole(h, project, createOnly)
    await h.owner
      .insertInto('project_member')
      .values({ project_id: project, user_id: limited.id, role_id: role })
      .execute()
    key = await createApiKey(h, admin, project, await createRole(h, project, permissions()))
    createOnlyKey = await createApiKey(h, admin, project, role)
  })

  afterAll(async () => {
    await h?.stop()
  })

  const create = (
    body: Record<string, unknown>,
    { as = admin, headers }: { as?: SignedInUser; headers?: Record<string, string> } = {},
  ) =>
    as.api('POST', '/v1/deals', {
      project,
      body: { title: 'Нова', pipelineId: pipeline, ...body },
      ...(headers ? { headers } : {}),
    })

  /** Сколько в проекте сделок, контактов, строк товаров и событий. */
  async function counts() {
    const tables = ['deal', 'contact', 'deal_product', 'webhook_event'] as const
    return Promise.all(
      tables.map(async (table) => {
        const { n } = await h.owner
          .selectFrom(table)
          .select((eb) => eb.fn.countAll<string>().as('n'))
          .where('project_id', '=', project)
          .executeTakeFirstOrThrow()
        return Number(n)
      }),
    )
  }

  it('все поля окна: новый клиент с двумя номерами и email, дата, метка, свои поля, товары; сумма — своя', async () => {
    const deal = await json<DealView>(
      await create({
        title: 'Навчання',
        amount: 777,
        currency: 'EUR',
        expectedCloseDate: '2027-02-01',
        labelIds: [label.id],
        custom: { source: 'Сайт' },
        contact: {
          firstName: 'Олена',
          lastName: 'Тестова',
          phones: ['067 000 00 01', '+48 000 00 00 02 дод. 5'],
          emails: ['olena@example.com', 'second@example.com'],
          custom: { city: 'Київ' },
        },
        products: [
          {
            productId: course.id,
            quantity: 2.5,
            discount: 10,
            discountType: 'amount',
            tax: 20,
            taxMethod: 'exclusive',
            comment: '  Перша група ',
          },
          { productId: booking.id, quantity: 1, unitPrice: 50, discount: 50 },
          { productId: course.id, quantity: 1 },
        ],
      }),
      201,
    )
    // Строки сумму сделки не меняют — то же правило, что у готовой сделки.
    expect(deal).toMatchObject({
      amount: 777,
      productsTotal: 413,
      expectedCloseDate: '2027-02-01',
      labelIds: [label.id],
      custom: { source: 'Сайт' },
      products: [
        {
          productId: course.id,
          name: 'Курс',
          quantity: 2.5,
          unitPrice: 100,
          discount: 10,
          discountType: 'amount',
          tax: 20,
          taxMethod: 'exclusive',
          comment: 'Перша група',
          total: 288,
        },
        {
          productId: booking.id,
          unitPrice: 50,
          discount: 50,
          discountType: 'percentage',
          total: 25,
        },
        { productId: course.id, quantity: 1, unitPrice: 100, total: 100 },
      ],
    })
    // Порядок строк — как в запросе — остаётся и при следующем чтении.
    const read = await json<DealView>(await admin.api('GET', `/v1/deals/${deal.id}`, { project }))
    expect(read).toEqual(deal)
    const contact = await json<ContactView>(
      await admin.api('GET', `/v1/contacts/${deal.primaryContactId}`, { project }),
    )
    expect(contact).toMatchObject({
      phones: ['067 000 00 01', '+48 000 00 00 02 дод. 5'],
      emails: ['olena@example.com', 'second@example.com'],
      custom: { city: 'Київ' },
    })
  })

  it('без `products` и с пустым списком — сделка без товаров; цена каталога — в валюте сделки', async () => {
    for (const body of [{}, { products: [] }]) {
      expect(await json<DealView>(await create(body), 201)).toMatchObject({ products: [] })
    }
    const deal = await json<DealView>(
      await create({ currency: 'UAH', products: [{ productId: course.id, quantity: 1 }] }),
      201,
    )
    expect(deal).toMatchObject({ amount: 0, productsTotal: 4200.5 })
  })

  it('сразу выигранная сделка с товарами', async () => {
    const deal = await json<DealView>(
      await create({ status: 'won', products: [{ productId: course.id, quantity: 3 }] }),
      201,
    )
    expect(deal).toMatchObject({ status: 'won', productsTotal: 300 })
  })

  describe('ошибка в одной строке — не создано ничего, отказ называет строку', () => {
    const good = () => ({ productId: course.id, quantity: 1 })
    const cases: [string, () => unknown, number, string, string][] = [
      ['количество 0', () => ({ ...good(), quantity: 0 }), 400, 'INVALID_DEAL', '1.quantity'],
      ['нет количества', () => ({ productId: course.id }), 400, 'INVALID_DEAL', '1.quantity'],
      ['нет товара', () => ({ quantity: 1 }), 400, 'INVALID_DEAL', '1.productId'],
      ['цена строкой', () => ({ ...good(), unitPrice: '5' }), 400, 'INVALID_DEAL', '1.unitPrice'],
      ['скидка 101 %', () => ({ ...good(), discount: 101 }), 400, 'INVALID_DEAL', '1.discount'],
      ['лишнее поле', () => ({ ...good(), total: 5 }), 400, 'INVALID_DEAL', '1.total'],
      ['не объект', () => 'Курс', 400, 'INVALID_DEAL', '1'],
      [
        'скидка суммой больше строки',
        () => ({ ...good(), discount: 100.01, discountType: 'amount' }),
        422,
        'DISCOUNT_TOO_LARGE',
        '1.discount',
      ],
      [
        'нет цены в валюте сделки',
        () => ({ productId: booking.id, quantity: 1 }),
        422,
        'PRICE_REQUIRED',
        '1.unitPrice',
      ],
      [
        'товар в архиве',
        () => ({ productId: archived.id, quantity: 1 }),
        422,
        'PRODUCT_ARCHIVED',
        '1.productId',
      ],
      [
        'товар другого проекта',
        () => ({ productId: alien.id, quantity: 1 }),
        404,
        'PRODUCT_NOT_FOUND',
        '1.productId',
      ],
    ]
    it.each(cases)('%s', async (_label, line, status, code, path) => {
      const before = await counts()
      const res = await create({
        contact: { firstName: 'Зайва', phones: ['067 000 00 09'] },
        products: [good(), line(), good()],
      })
      expect(res.status).toBe(status)
      expect(await problemOf(res)).toEqual(pathError(code, `products.${path}`))
      expect(await counts()).toEqual(before)
    })

    it(`больше ${MAX_NEW_DEAL_LINES} строк и не список`, async () => {
      const before = await counts()
      const many = Array.from({ length: MAX_NEW_DEAL_LINES + 1 }, good)
      for (const products of [many, {}, null]) {
        const res = await create({ products })
        expect(res.status).toBe(400)
        expect(await problemOf(res)).toEqual(pathError('INVALID_DEAL', 'products'))
      }
      expect(await counts()).toEqual(before)
      const deal = await json<DealView>(
        await create({ products: many.slice(0, MAX_NEW_DEAL_LINES) }),
        201,
      )
      expect(deal.products).toHaveLength(MAX_NEW_DEAL_LINES)
    })

    it(`${MAX_NEW_DEAL_LINES} строк с самыми длинными примечаниями проходят, больше предела — 413`, async () => {
      const comment = 'ї'.repeat(MAX_LINE_COMMENT_LENGTH)
      const products = Array.from({ length: MAX_NEW_DEAL_LINES }, () => ({
        ...good(),
        unitPrice: 9_999_999.99,
        discount: 12.5,
        discountType: 'percentage',
        tax: 20,
        taxMethod: 'exclusive',
        comment,
      }))
      // Ключом: каждая буква записана как \\uXXXX — самое длинное тело, какое бывает у такой сделки.
      const body = JSON.stringify({ title: 'Довга', pipelineId: pipeline, products }).replaceAll(
        'ї',
        '\\u0457',
      )
      expect(body.length).toBeGreaterThan(MAX_NEW_DEAL_LINES * MAX_LINE_COMMENT_LENGTH * 6)
      const post = (sent: string) =>
        h.app.request('/v1/deals', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${key.secret}`,
            'content-type': 'application/json',
            'content-length': String(Buffer.byteLength(sent)),
          },
          body: sent,
        })
      const deal = await json<DealView>(await post(body), 201)
      expect(deal.products).toHaveLength(MAX_NEW_DEAL_LINES)
      expect(deal.products.every((row) => row.comment === comment)).toBe(true)

      const before = await counts()
      const over = await post(JSON.stringify({ title: 'x'.repeat(MAX_NEW_DEAL_BODY_BYTES) }))
      expect(over.status).toBe(413)
      expect(await problemOf(over)).toEqual({ code: 'PAYLOAD_TOO_LARGE' })
      expect(await counts()).toEqual(before)
      expect(isDealCreate('POST', '/v1/deals')).toBe(true)
      expect(isDealCreate('PATCH', '/v1/deals')).toBe(false)
      expect(isDealCreate('POST', '/v1/deals/x/products')).toBe(false)
    })

    it('строки верны, а обязательного нет — строк и клиента тоже нет', async () => {
      const before = await counts()
      const res = await create({
        contact: { firstName: 'Зайва' },
        organizationId: randomUUID(),
        products: [good()],
      })
      expect(res.status).toBe(404)
      expect(await counts()).toEqual(before)
    })
  })

  describe('повтор с тем же Idempotency-Key', () => {
    it('вторая сделка, клиент и строки не создаются; одновременно — тоже', async () => {
      const body = {
        contact: { firstName: 'Повтор', phones: ['067 000 00 03'] },
        products: [{ productId: course.id, quantity: 1 }],
      }
      const headers = { 'Idempotency-Key': randomUUID() }
      const [deals, contacts, lines] = await counts()
      const first = await json<DealView>(await create(body, { headers }), 201)
      const again = await create(body, { headers })
      expect(again.headers.get('Idempotent-Replayed')).toBe('true')
      expect(await json<DealView>(again, 201)).toEqual(first)
      expect((await counts()).slice(0, 3)).toEqual([
        Number(deals) + 1,
        Number(contacts) + 1,
        Number(lines) + 1,
      ])
      const other = { headers: { 'Idempotency-Key': randomUUID() } }
      const pair = await Promise.all([create(body, other), create(body, other)])
      const [x, y] = await Promise.all(pair.map((res) => json<DealView>(res, 201)))
      expect(x?.id).toBe(y?.id)
      expect((await counts())[0]).toBe(Number(deals) + 2)
    })
  })

  describe('права', () => {
    const line = () => ({ productId: course.id, quantity: 1 })

    it('без «сделки: изменять» товары — 403, а сделка без них создаётся', async () => {
      const before = await counts()
      const refused = await create({ products: [line()] }, { as: limited })
      expect(refused.status).toBe(403)
      expect(await problemOf(refused)).toEqual({ code: 'PERMISSION_DENIED' })
      expect(await counts()).toEqual(before)
      await json(await create({ products: [] }, { as: limited }), 201)
    })

    it('поле скрытой группы — отказ без его названия, сделки нет', async () => {
      const before = await counts()
      const res = await create({ custom: { [secretCode]: '5' } }, { as: limited })
      expect(res.status).toBe(422)
      const problem = await problemOf(res)
      expect(problem.code).toBe('CUSTOM_FIELD_UNKNOWN')
      expect(JSON.stringify(problem)).not.toContain('Маржа')
      expect(await counts()).toEqual(before)
    })

    it('ключ API: с правом — сделка со строками, без него — 403', async () => {
      const body = { title: 'Ключем', pipelineId: pipeline, products: [line()] }
      const deal = await json<DealView>(await key.api('POST', '/v1/deals', { body }), 201)
      expect(deal).toMatchObject({ ownerId: null, productsTotal: 100 })
      const refused = await createOnlyKey.api('POST', '/v1/deals', { body })
      expect(refused.status).toBe(403)
    })
  })
})
