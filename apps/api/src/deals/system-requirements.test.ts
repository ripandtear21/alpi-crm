import { randomInt, randomUUID } from 'node:crypto'
import {
  fullPermissions,
  type IntakeSourceWithKey,
  type MissingSystemField,
  type RequirableSystemField,
  type RequiredFieldsMissing,
  type RolePermissions,
  type SystemFieldRule,
} from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { ContactView } from '../contacts/contacts.ts'
import type { UndoStarted } from '../history/undo/engine.ts'
import {
  type ApiHarness,
  ORIGIN,
  type SignedInUser,
  startApiHarness,
} from '../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../testing/api-key.ts'
import { bulkOperations } from '../testing/bulk.ts'
import { problemFields } from '../testing/problem.ts'
import { DEAL_BULK_REGISTRY } from './bulk.ts'
import { DEAL_CHANGE_REGISTRY } from './bulk-change.ts'
import type { DealView } from './store.ts'

// Обязательные системные поля сделки (тикет crm-fields/11) — на настоящем PostgreSQL, API ходит ролью
// приложения: каждое поле, каждый путь на этап, непроверяемые пути, права и «всё или ничего». Имена,
// телефоны и email — выдуманные.

const phone = () => `+38050${randomInt(1_000_000, 9_999_999)}`
const email = () => `klient-${randomUUID().slice(0, 8)}@example.com`

interface Place {
  id: string
  /** «Новий», «Рішення», «Оплата». */
  stages: [string, string, string]
}

interface Refusal {
  code: string
  details: RequiredFieldsMissing & Record<string, unknown>
  errors: { field: string; code: string }[]
}

describe('обязательные системные поля сделки', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let project: string
  let ops: ReturnType<typeof bulkOperations>
  let product: string
  let organization: string
  let counter = 0

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_system_requirements')
    admin = await h.signIn('owner')
    project = (await h.createProject(admin, 'Системні поля')).id
    ops = bulkOperations(h, [...DEAL_BULK_REGISTRY, ...DEAL_CHANGE_REGISTRY], project)
    product = (
      await h.owner
        .insertInto('product')
        .values({ project_id: project, name: 'Курс вигаданий', price_eur: 50 })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id
    organization = (
      await h.owner
        .insertInto('organization')
        .values({ project_id: project, name: 'ТОВ Вигадана' })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id
  })

  afterAll(async () => {
    await h?.stop()
  })

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return (text === '' ? undefined : JSON.parse(text)) as T
  }

  type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  const as =
    (who: Pick<SignedInUser, 'call'>) =>
    (method: Method, path: string, body?: unknown): Promise<Response> =>
      who.call(ops.app, method, `/v1${path}`, {
        project,
        ...(body === undefined ? {} : { body }),
      })
  const call = (method: Method, path: string, body?: unknown) => as(admin)(method, path, body)

  const refusal = async (answer: Response | Promise<Response>) =>
    problemFields(await json(await answer, 422), 422) as unknown as Refusal

  /** Отказ называет ровно эти системные поля — и в `details`, и в `errors`. */
  async function refused(answer: Response | Promise<Response>, ...missing: MissingSystemField[]) {
    expect(await refusal(answer)).toEqual({
      code: 'STAGE_REQUIREMENTS_MISSING',
      details: { fields: [], names: [], hiddenCount: 0, system: missing },
      errors: missing.map(({ code }) => ({
        field: code,
        code: 'REQUIRED',
        message: 'Field is required',
      })),
    })
  }
  const can = (code: RequirableSystemField): MissingSystemField => ({ code, fillable: true })
  const cannot = (code: RequirableSystemField): MissingSystemField => ({ code, fillable: false })

  /** Воронка из трёх этапов; `fields` обязательны с «Рішення». */
  async function place(...fields: RequirableSystemField[]): Promise<Place> {
    const n = ++counter
    const { id } = await h.owner
      .insertInto('pipeline')
      .values({ project_id: project, code: `sys${n}`, name: `Воронка ${n}`, position: 100 + n })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stages: string[] = []
    for (const [index, name] of ['Новий', 'Рішення', 'Оплата'].entries()) {
      const stage = await h.owner
        .insertInto('stage')
        .values({ project_id: project, pipeline_id: id, name, position: index + 1 })
        .returning('id')
        .executeTakeFirstOrThrow()
      stages.push(stage.id)
    }
    const at: Place = { id, stages: stages as Place['stages'] }
    if (fields.length > 0) {
      await setRules(
        at,
        fields.map((field) => ({ field, stageId: at.stages[1] })),
      )
    }
    return at
  }

  const setRules = async (at: Place, rules: SystemFieldRule[]) =>
    json(await call('PUT', `/pipelines/${at.id}/required-fields`, { rules }))

  async function contact(body: Record<string, unknown> = {}) {
    counter += 1
    return (
      await json<ContactView>(
        await call('POST', '/contacts', { firstName: `Клієнт ${counter}`, ...body }),
        201,
      )
    ).id
  }

  interface Seed {
    amount?: number
    amount_entered?: boolean
    expected_close_date?: string
    organization_id?: string
    primary_contact_id?: string
    owner_id?: string
  }

  /** Сделка на первом этапе в обход API: незаполненная, кроме `values`. */
  async function deal(at: Place, values: Seed = {}, stage = at.stages[0]): Promise<string> {
    counter += 1
    return (
      await h.owner
        .insertInto('deal')
        .values({
          project_id: project,
          title: `Угода ${counter}`,
          pipeline_id: at.id,
          stage_id: stage,
          created_by: admin.id,
          ...values,
        })
        .returning('id')
        .executeTakeFirstOrThrow()
    ).id
  }

  const stored = (id: string) =>
    h.owner
      .selectFrom('deal')
      .select([
        'stage_id',
        'pipeline_id',
        'status',
        'amount',
        'amount_entered',
        'organization_id',
        'primary_contact_id',
        'owner_id',
      ])
      .where('id', '=', id)
      .executeTakeFirstOrThrow()

  const historyOf = async (id: string) =>
    (await h.owner.selectFrom('change_log').select('field').where('entity_id', '=', id).execute())
      .map((row) => row.field)
      .sort()

  const eventsOf = async (id: string) =>
    (await h.owner.selectFrom('webhook_event').select('type').where('entity_id', '=', id).execute())
      .map((row) => row.type)
      .sort()

  const phonesOf = async (id: string) =>
    (await json<ContactView>(await call('GET', `/contacts/${id}`))).phones

  const toStage = (id: string, stageId: string, body: Record<string, unknown> = {}) =>
    call('POST', `/deals/${id}/stage`, { stageId, ...body })

  /** Участник с правами `change` от полных. */
  async function member(change: (permissions: RolePermissions) => void): Promise<SignedInUser> {
    const user = await h.signIn()
    const permissions = fullPermissions()
    change(permissions)
    await h.owner
      .insertInto('project_member')
      .values({
        project_id: project,
        user_id: user.id,
        role_id: await createRole(h, project, permissions),
      })
      .execute()
    return user
  }

  const without = (list: string[], value: string) => list.splice(list.indexOf(value), 1)

  describe('каждое поле: пусто — отказ, заполнено — переход', () => {
    const cases: {
      field: RequirableSystemField
      /** Чем заполнить сделку заранее. */
      seed: () => Promise<Seed>
      /** Чем заполнить вместе с переходом. */
      fill: () => unknown
    }[] = [
      { field: 'amount', seed: async () => ({ amount: 10 }), fill: () => 0 },
      {
        field: 'expectedCloseDate',
        seed: async () => ({ expected_close_date: '2026-12-31' }),
        fill: () => '2026-12-31',
      },
      {
        field: 'organizationId',
        seed: async () => ({ organization_id: organization }),
        fill: () => organization,
      },
      {
        field: 'ownerId',
        seed: async () => ({ owner_id: admin.id }),
        fill: () => admin.id,
      },
      {
        field: 'contactPhone',
        seed: async () => ({ primary_contact_id: await contact({ phones: [phone()] }) }),
        fill: phone,
      },
      {
        field: 'contactEmail',
        seed: async () => ({ primary_contact_id: await contact({ emails: [email()] }) }),
        fill: email,
      },
    ]

    it.each(cases)('$field', async ({ field, seed, fill }) => {
      const at = await place(field)
      // У сделки контакт без телефона и email: пусто только проверяемое.
      const empty = await deal(at, { primary_contact_id: await contact() })
      await refused(toStage(empty, at.stages[1]), can(field))
      // Правило «с этапа X» — и на этапах после него.
      await refused(toStage(empty, at.stages[2]), can(field))
      expect((await stored(empty)).stage_id).toBe(at.stages[0])

      await json(await toStage(await deal(at, await seed()), at.stages[1]))
      await json(await toStage(empty, at.stages[1], { fill: { [field]: fill() } }))
      expect((await stored(empty)).stage_id).toBe(at.stages[1])
      // Значение записано: на следующий этап — уже без него.
      await json(await toStage(empty, at.stages[2]))
    })

    it('контакт: нет — не заполнены контакт, телефон и email; выбранный с телефоном закрывает все три', async () => {
      const at = await place('primaryContactId', 'contactPhone', 'contactEmail')
      const id = await deal(at)
      await refused(
        toStage(id, at.stages[1]),
        can('primaryContactId'),
        can('contactPhone'),
        can('contactEmail'),
      )
      const silent = await contact()
      await refused(
        toStage(id, at.stages[1], { fill: { primaryContactId: silent } }),
        can('contactPhone'),
        can('contactEmail'),
      )
      expect((await stored(id)).primary_contact_id).toBeNull()

      // Новый контакт, телефон и email — ему же, одним запросом.
      const number = phone()
      await json(
        await toStage(id, at.stages[1], {
          fill: { primaryContactId: silent, contactPhone: number, contactEmail: email() },
        }),
      )
      expect((await stored(id)).primary_contact_id).toBe(silent)
      expect(await phonesOf(silent)).toEqual([number])
    })

    it('телефон без контакта — отказ о поле, ничего не записано', async () => {
      const at = await place('contactPhone')
      const id = await deal(at)
      const res = await toStage(id, at.stages[1], { fill: { contactPhone: phone() } })
      expect(problemFields(await json(res, 400), 400)).toMatchObject({
        code: 'INVALID_DEAL',
        details: { path: 'fill.contactPhone' },
      })
      expect((await stored(id)).stage_id).toBe(at.stages[0])
    })

    it('товары: хотя бы одна строка; прежние строки остаются', async () => {
      const at = await place('products')
      const id = await deal(at)
      await refused(toStage(id, at.stages[1]), can('products'))
      await refused(toStage(id, at.stages[1], { fill: { products: [] } }), can('products'))
      const line = { productId: product, quantity: 2, unitPrice: 100 }
      const moved = await json<DealView>(
        await toStage(id, at.stages[1], { fill: { products: [line] } }),
      )
      expect(moved.products).toMatchObject([line])
      // Сумму товары не меняют (ADR 0003).
      expect(await stored(id)).toMatchObject({ amount: '0.00', amount_entered: false })
      const more = await json<DealView>(
        await toStage(id, at.stages[2], { fill: { products: [{ ...line, quantity: 1 }] } }),
      )
      expect(more.products).toHaveLength(2)
    })

    it('сумма: 0 по умолчанию — пусто; указанный 0 — заполнено, без строки истории и события; «Підставити» отметки не ставит', async () => {
      const at = await place('amount')
      const id = await deal(at)
      await refused(toStage(id, at.stages[1]), can('amount'))
      await json(await call('PATCH', `/deals/${id}`, { title: 'Інша назва' }))
      await h.owner
        .insertInto('deal_product')
        .values({
          project_id: project,
          deal_id: id,
          product_id: product,
          quantity: 1,
          unit_price: 0,
        })
        .execute()
      await json(await call('POST', `/deals/${id}/apply-products-total`))
      expect((await stored(id)).amount_entered).toBe(false)
      await refused(toStage(id, at.stages[1]), can('amount'))

      const history = await historyOf(id)
      const events = await eventsOf(id)
      await json(await call('PATCH', `/deals/${id}`, { amount: 0 }))
      expect((await stored(id)).amount_entered).toBe(true)
      expect(await historyOf(id)).toEqual(history)
      expect(await eventsOf(id)).toEqual(events)
      await json(await toStage(id, at.stages[1]))
    })

    it('стёртая сумма (null) — не указана: 0 в ответе, этап её снова требует; введённый 0 — заполнена', async () => {
      const at = await place('amount')
      const id = await deal(at, { amount: 40, amount_entered: true })
      const patch = async (amount: number | null) =>
        json<DealView>(await call('PATCH', `/deals/${id}`, { amount }))
      expect((await patch(null)).amount).toBe(0)
      expect(await stored(id)).toMatchObject({ amount: '0.00', amount_entered: false })
      expect(await historyOf(id)).toEqual(['amount'])
      expect(await eventsOf(id)).toEqual(['deal.updated'])
      await refused(toStage(id, at.stages[1]), can('amount'))

      expect((await patch(0)).amount).toBe(0)
      await json(await toStage(id, at.stages[1]))

      // На самом этапе стереть можно: проверяет переход. Отметка ушла, а сумма та же — ни строки
      // истории, ни события.
      const [history, events] = [await historyOf(id), await eventsOf(id)]
      await patch(null)
      expect(await stored(id)).toMatchObject({ stage_id: at.stages[1], amount_entered: false })
      expect(await historyOf(id)).toEqual(history)
      expect(await eventsOf(id)).toEqual(events)
      await refused(toStage(id, at.stages[2]), can('amount'))
    })

    it('сумма null в `fill` ничего не заполняет и прежнюю сумму не стирает', async () => {
      const at = await place('amount')
      const empty = await deal(at)
      await refused(toStage(empty, at.stages[1], { fill: { amount: null } }), can('amount'))
      const known = await deal(at, { amount: 40, amount_entered: true })
      await json(await toStage(known, at.stages[1], { fill: { amount: null } }))
      expect(await stored(known)).toMatchObject({
        stage_id: at.stages[1],
        amount: '40.00',
        amount_entered: true,
      })
    })

    it('«лише при виграші» на этапах не требуется; «с этапа X» требуется и при выигрыше', async () => {
      const at = await place()
      await setRules(at, [
        { field: 'amount', stageId: null },
        { field: 'expectedCloseDate', stageId: at.stages[2] },
      ])
      const id = await deal(at)
      await json(await toStage(id, at.stages[1]))
      await refused(call('POST', `/deals/${id}/win`), can('amount'), can('expectedCloseDate'))
      const won = await json<DealView>(
        await call('POST', `/deals/${id}/win`, {
          fill: { amount: 300, expectedCloseDate: '2026-12-30' },
        }),
      )
      expect(won).toMatchObject({ status: 'won', amount: 300, expectedCloseDate: '2026-12-30' })
    })
  })

  describe('пути на этап', () => {
    it('перенос в другую воронку — правила новой; с `fill` проходит', async () => {
      const from = await place()
      const to = await place('amount')
      const id = await deal(from)
      const move = (body: Record<string, unknown> = {}) =>
        call('POST', `/deals/${id}/move`, { pipelineId: to.id, stageId: to.stages[1], ...body })
      await refused(move(), can('amount'))
      expect((await stored(id)).pipeline_id).toBe(from.id)
      await json(await move({ fill: { amount: 5 } }))
      expect(await stored(id)).toMatchObject({ pipeline_id: to.id, stage_id: to.stages[1] })
    })

    it('массовые смена этапа, перенос и выигрыш: пустая — в журнале ошибок с кодом поля, заполненная переходит', async () => {
      const at = await place('amount', 'contactPhone')
      const from = await place()
      const values = async () => ({
        amount: 1,
        primary_contact_id: await contact({ phones: [phone()] }),
      })
      for (const { action, start, params } of [
        { action: 'deals.stage', start: at, params: { stageId: at.stages[1] } },
        {
          action: 'deals.move',
          start: from,
          params: { pipelineId: at.id, stageId: at.stages[1] },
        },
        { action: 'deals.win', start: at, params: {} },
      ]) {
        const empty = await deal(start)
        const filled = await deal(start, await values())
        const before = await stored(empty)
        const job = await ops.bulk(admin, action, [empty, filled], params)
        expect(job.errors, action).toMatchObject([
          { recordId: empty, code: 'STAGE_REQUIREMENTS_MISSING' },
        ])
        expect(job.errors[0]?.message).toContain('amount, contactPhone')
        expect(await stored(empty)).toEqual(before)
        expect(await stored(filled)).toMatchObject(
          action === 'deals.win' ? { status: 'won' } : { stage_id: at.stages[1] },
        )
      }
    })

    it('массовая правка суммы ставит отметку и нулём', async () => {
      const at = await place('amount')
      const id = await deal(at)
      const job = await ops.bulk(admin, 'deals.amount', [id], { amount: 0, currency: 'EUR' })
      expect(job.errors).toEqual([])
      expect((await stored(id)).amount_entered).toBe(true)
      await json(await toStage(id, at.stages[1]))

      const erased = await ops.bulk(admin, 'deals.amount', [id], { amount: null, currency: 'EUR' })
      expect(erased.errors).toEqual([])
      expect((await stored(id)).amount_entered).toBe(false)
      await refused(toStage(id, at.stages[2]), can('amount'))
    })

    it('создание сразу на этапе: поля — в самом теле, новый контакт с телефоном считается', async () => {
      const at = await place('amount', 'products', 'contactPhone')
      const create = (body: Record<string, unknown> = {}) =>
        call('POST', '/deals', {
          title: 'Нова',
          pipelineId: at.id,
          stageId: at.stages[1],
          ...body,
        })
      await refused(create(), can('amount'), can('products'), can('contactPhone'))
      const filled = {
        amount: 0,
        products: [{ productId: product, quantity: 1, unitPrice: 5 }],
        contact: { firstName: 'Марта', phones: [phone()] },
      }
      const created = await json<DealView>(await create(filled), 201)
      expect(created.stageId).toBe(at.stages[1])
      expect((await stored(created.id)).amount_entered).toBe(true)

      // Отказ не оставляет и нового контакта.
      const people = () => h.owner.selectFrom('contact').select('id').execute()
      const before = (await people()).length
      const { amount: _amount, ...noAmount } = filled
      await refused(
        create({ ...noAmount, contact: { firstName: 'Зайва', phones: [phone()] } }),
        can('amount'),
      )
      // Сумма null — как не переданная.
      await refused(
        create({ ...filled, amount: null, contact: { firstName: 'Зайва', phones: [phone()] } }),
        can('amount'),
      )
      expect(await people()).toHaveLength(before)
    })

    it('допродажа на этапе с правилами — с `fill`; отказ не оставляет ни сделки, ни телефона', async () => {
      const from = await place()
      const at = await place('amount', 'contactPhone')
      const client = await contact()
      const source = await deal(from, { primary_contact_id: client })
      const upsell = (body: Record<string, unknown> = {}) =>
        call('POST', `/deals/${source}/upsell`, {
          pipelineId: at.id,
          stageId: at.stages[1],
          ...body,
        })
      await refused(upsell(), can('amount'), can('contactPhone'))
      await refused(upsell({ fill: { contactPhone: phone() } }), can('amount'))
      expect(await phonesOf(client)).toEqual([])
      const number = phone()
      const created = await json<DealView>(
        await upsell({ fill: { amount: 700, contactPhone: number } }),
        201,
      )
      expect(created).toMatchObject({ amount: 700, stageId: at.stages[1] })
      expect(await phonesOf(client)).toEqual([number])
    })

    it('ключ API: тот же отказ с кодами полей; значения — в `fill`', async () => {
      const at = await place('amount', 'contactEmail')
      const key = await createApiKey(
        h,
        admin,
        project,
        await createRole(h, project, fullPermissions()),
      )
      const id = await deal(at, { primary_contact_id: await contact() })
      await refused(
        as(key)('POST', `/deals/${id}/stage`, { stageId: at.stages[1] }),
        can('amount'),
        can('contactEmail'),
      )
      await json(
        await as(key)('POST', `/deals/${id}/stage`, {
          stageId: at.stages[1],
          fill: { amount: 12.5, contactEmail: email() },
        }),
      )
      expect(await stored(id)).toMatchObject({ stage_id: at.stages[1], amount: '12.50' })
    })

    // Экран шлёт ключ из формы обязательных полей (apps/web, fill-attempt.ts): ответ потерян, повтор.
    it.each([
      ['ключ API', false],
      ['пользователь', true],
    ])(
      '%s: повтор с тем же Idempotency-Key после успеха — тот же ответ, строки не задваиваются',
      async (_name, session) => {
        const at = await place('products')
        const who = session
          ? admin
          : await createApiKey(h, admin, project, await createRole(h, project, fullPermissions()))
        const id = await deal(at)
        const headers = { 'Idempotency-Key': randomUUID() }
        const send = async () =>
          json<DealView>(
            await who.call(ops.app, 'POST', `/v1/deals/${id}/stage`, {
              project,
              headers,
              body: {
                stageId: at.stages[1],
                fill: { products: [{ productId: product, quantity: 2, unitPrice: 5 }] },
              },
            }),
          )
        const first = await send()
        expect(first.products).toHaveLength(1)
        expect(await send()).toEqual(first)
        const lines = await h.owner
          .selectFrom('deal_product')
          .select('quantity')
          .where('deal_id', '=', id)
          .execute()
        expect(lines).toHaveLength(1)
      },
    )
  })

  describe('не проверяется', () => {
    it('сделка уже на этапе: правка, повторное открытие, проигрыш, архив и копия', async () => {
      const at = await place('amount', 'primaryContactId')
      const id = await deal(at, {}, at.stages[1])
      await json(await call('PATCH', `/deals/${id}`, { title: 'Правимо далі' }))
      await json(await toStage(id, at.stages[1]))
      // Назад, до этапа правила, — свободно.
      await json(await toStage(id, at.stages[0]))
      const other = await deal(at, {}, at.stages[1])
      await json(await call('POST', `/deals/${other}/lose`, {}))
      await json(await call('POST', `/deals/${other}/reopen`))
      await json(await call('POST', `/deals/${other}/archive`))
      await json(await call('POST', `/deals/${other}/unarchive`))
      const copy = await json<DealView>(await call('POST', `/deals/${other}/duplicate`), 201)
      expect(copy.stageId).toBe(at.stages[1])
      expect((await stored(copy.id)).amount_entered).toBe(false)
    })

    it('копия переносит отметку «сумму указали»', async () => {
      const at = await place('amount')
      const source = await deal(at, { amount_entered: true })
      const copy = await json<DealView>(await call('POST', `/deals/${source}/duplicate`), 201)
      expect((await stored(copy.id)).amount_entered).toBe(true)
    })

    it('приём заявок создаёт сделку на этапе с незаполненными полями; сумма — не указана', async () => {
      const at = await place()
      const fields = ['amount', 'expectedCloseDate', 'organizationId', 'contactEmail'] as const
      await setRules(
        at,
        fields.map((field) => ({ field, stageId: at.stages[0] })),
      )
      const source = await json<IntakeSourceWithKey>(
        await call('POST', '/intake-sources', {
          name: 'Лендінг',
          pipelineId: at.id,
          dealMode: 'new_deal',
        }),
        201,
      )
      const res = await h.app.request(`${ORIGIN}/intake/registrations`, {
        method: 'POST',
        headers: {
          origin: ORIGIN,
          'content-type': 'application/json',
          authorization: `Bearer ${source.key}`,
        },
        body: JSON.stringify({ event_id: randomUUID(), phone: phone(), name: 'Олена Вигадана' }),
      })
      const { deal_id } = await json<{ deal_id: string }>(res, 201)
      expect(await stored(deal_id)).toMatchObject({
        stage_id: at.stages[0],
        amount_entered: false,
      })
    })
  })

  describe('права', () => {
    it('нет права на организации, контакты и правку контакта — «заполнить не может», без значений и записей', async () => {
      const at = await place('organizationId', 'primaryContactId', 'contactPhone')
      const user = await member((permissions) => {
        permissions.actions.organizations = []
        permissions.actions.contacts = []
      })
      const id = await deal(at, { owner_id: user.id })
      const res = await as(user)('POST', `/deals/${id}/stage`, { stageId: at.stages[1] })
      await refused(
        res,
        cannot('organizationId'),
        cannot('primaryContactId'),
        cannot('contactPhone'),
      )
      // `fill` прав не прибавляет.
      const forced = await as(user)('POST', `/deals/${id}/stage`, {
        stageId: at.stages[1],
        fill: { organizationId: organization },
      })
      expect(forced.status).toBeGreaterThanOrEqual(400)
      expect(await stored(id)).toMatchObject({ stage_id: at.stages[0], organization_id: null })
    })

    it('контакты только смотреть: телефон заполнить нельзя, запрос с ним — отказ, у контакта ничего нового', async () => {
      const at = await place('contactPhone')
      const user = await member((permissions) => without(permissions.actions.contacts, 'edit'))
      const client = await contact()
      const id = await deal(at, { owner_id: user.id, primary_contact_id: client })
      await refused(
        as(user)('POST', `/deals/${id}/stage`, { stageId: at.stages[1] }),
        cannot('contactPhone'),
      )
      const forced = await as(user)('POST', `/deals/${id}/stage`, {
        stageId: at.stages[1],
        fill: { contactPhone: phone() },
      })
      expect(await json(forced, 403)).toMatchObject({ code: 'PERMISSION_DENIED' })
      expect(await phonesOf(client)).toEqual([])
      expect((await stored(id)).stage_id).toBe(at.stages[0])
    })

    it('контакт вне охвата изменения: заполнить нельзя, и ответ его не называет', async () => {
      const at = await place('contactPhone')
      const user = await member((permissions) => {
        permissions.scopes.contacts = { read: 'own', write: 'own' }
        permissions.scopes.deals = { read: 'all', write: 'all' }
      })
      const client = await contact({ firstName: 'Прихована' })
      const id = await deal(at, { owner_id: admin.id, primary_contact_id: client })
      const res = await as(user)('POST', `/deals/${id}/stage`, { stageId: at.stages[1] })
      expect(await res.clone().text()).not.toContain('Прихована')
      await refused(res, cannot('contactPhone'))
      const forced = await as(user)('POST', `/deals/${id}/stage`, {
        stageId: at.stages[1],
        fill: { contactPhone: phone() },
      })
      expect([403, 404]).toContain(forced.status)
      expect(await phonesOf(client)).toEqual([])
      expect((await stored(id)).stage_id).toBe(at.stages[0])
    })

    it('товары без права их видеть: заполнить нельзя — выбрать их не из чего', async () => {
      const at = await place('products')
      const user = await member((permissions) => {
        permissions.actions.products = []
      })
      const id = await deal(at, { owner_id: user.id })
      await refused(
        as(user)('POST', `/deals/${id}/stage`, { stageId: at.stages[1] }),
        cannot('products'),
      )
    })

    it('ключ без «передачи сделок» ответственного не ставит; человек ставит себя', async () => {
      const at = await place('ownerId')
      const permissions = fullPermissions()
      without(permissions.standalone, 'transfer_deals')
      const key = await createApiKey(h, admin, project, await createRole(h, project, permissions))
      const id = await deal(at)
      await refused(
        as(key)('POST', `/deals/${id}/stage`, { stageId: at.stages[1] }),
        cannot('ownerId'),
      )
      const forced = await as(key)('POST', `/deals/${id}/stage`, {
        stageId: at.stages[1],
        fill: { ownerId: admin.id },
      })
      expect(forced.status).toBe(403)

      const user = await member((given) => without(given.standalone, 'transfer_deals'))
      const move = (ownerId: string) =>
        as(user)('POST', `/deals/${id}/stage`, { stageId: at.stages[1], fill: { ownerId } })
      expect((await move(admin.id)).status).toBe(403)
      await json(await move(user.id))
      expect((await stored(id)).owner_id).toBe(user.id)
    })

    it('скрытая группа своих полей рядом с системным полем — по-прежнему только числом', async () => {
      const at = await place('amount')
      const group = await json<{ id: string }>(
        await call('POST', '/field-groups', { entity: 'deal', nameUk: 'Таємна' }),
        201,
      )
      await json(
        await call('POST', '/fields', {
          groupId: group.id,
          nameUk: 'Таємне поле',
          code: 'secret_margin',
          type: 'text',
          required: { mode: 'stages', stages: [{ pipelineId: at.id, stageId: at.stages[1] }] },
        }),
        201,
      )
      const user = await member((permissions) => {
        permissions.fieldGroups[group.id] = 'hidden'
      })
      const id = await deal(at, { owner_id: user.id })
      const res = await as(user)('POST', `/deals/${id}/stage`, { stageId: at.stages[1] })
      expect(await res.clone().text()).not.toContain('secret')
      expect((await refusal(res)).details).toEqual({
        fields: [],
        names: [],
        hiddenCount: 1,
        system: [can('amount')],
      })
    })
  })

  describe('всё или ничего', () => {
    it('отказ любой части не оставляет ни телефона, ни товара, ни суммы, ни истории, ни событий', async () => {
      const at = await place('amount', 'products', 'contactPhone', 'organizationId')
      const client = await contact()
      const id = await deal(at, { primary_contact_id: client })
      const [before, history, events, clientEvents] = [
        await stored(id),
        await historyOf(id),
        await eventsOf(id),
        await eventsOf(client),
      ]
      const good = {
        amount: 90,
        contactPhone: phone(),
        organizationId: organization,
        products: [{ productId: product, quantity: 1, unitPrice: 5 }],
      }
      const attempts: Record<string, unknown>[] = [
        { ...good, organizationId: randomUUID() },
        { ...good, products: [{ productId: randomUUID(), quantity: 1, unitPrice: 5 }] },
        { ...good, contactPhone: 'немає цифр' },
        { ...good, amount: -1 },
        { ...good, amount: null },
        { ...good, title: 'Чуже поле' },
        // Всё верно, но одного поля не хватает: отказ этапа.
        { contactPhone: phone(), products: good.products, amount: 1 },
      ]
      for (const fill of attempts) {
        const res = await toStage(id, at.stages[1], { fill })
        expect(res.status, JSON.stringify(fill)).toBeGreaterThanOrEqual(400)
        expect(await stored(id)).toEqual(before)
        expect(await phonesOf(client)).toEqual([])
        expect(await historyOf(id)).toEqual(history)
      }
      expect(await eventsOf(id)).toEqual(events)
      expect(await eventsOf(client)).toEqual(clientEvents)
      const lines = await h.owner
        .selectFrom('deal_product')
        .select('id')
        .where('deal_id', '=', id)
        .execute()
      expect(lines).toEqual([])

      await json(await toStage(id, at.stages[1], { fill: good }))
    })

    it('успех: история сделки и контакта, по одному событию каждого вида', async () => {
      const at = await place('amount', 'contactPhone')
      const client = await contact()
      const id = await deal(at, { primary_contact_id: client })
      const clientHistory = await historyOf(client)
      const clientEvents = await eventsOf(client)
      await json(await toStage(id, at.stages[1], { fill: { amount: 90, contactPhone: phone() } }))
      expect(await historyOf(id)).toEqual(['amount', 'stageId'])
      expect(await historyOf(client)).toEqual([...clientHistory, 'phones'].sort())
      expect(await eventsOf(id)).toEqual(['deal.stage_changed', 'deal.updated'])
      expect(await eventsOf(client)).toEqual([...clientEvents, 'contact.updated'].sort())
    })
  })

  describe('отмена', () => {
    async function undoKey(key: KeyClient, from: Date) {
      const started = await json<UndoStarted>(
        await call('POST', `/api-keys/${key.id}/undo`, {
          from: from.toISOString(),
          to: new Date(Date.now() + 60_000).toISOString(),
        }),
        202,
      )
      await ops.run(started.bulkJobId, { batchSize: 10 })
    }

    it('возвращает этап, сумму с прежней отметкой и телефон', async () => {
      const at = await place('amount', 'contactPhone')
      const key = await createApiKey(
        h,
        admin,
        project,
        await createRole(h, project, fullPermissions()),
      )
      const client = await contact()
      const empty = await deal(at, { primary_contact_id: client })
      const entered = await deal(at, { amount_entered: true })
      const from = new Date(Date.now() - 1000)
      await json(
        await as(key)('POST', `/deals/${empty}/stage`, {
          stageId: at.stages[1],
          fill: { amount: 700, contactPhone: phone() },
        }),
      )
      await json(await as(key)('PATCH', `/deals/${entered}`, { amount: 5 }))
      const erased = await deal(at, { amount: 40, amount_entered: true })
      await json(await as(key)('PATCH', `/deals/${erased}`, { amount: null }))
      expect(await stored(erased)).toMatchObject({ amount: '0.00', amount_entered: false })
      await undoKey(key, from)
      expect(await stored(erased)).toMatchObject({ amount: '40.00', amount_entered: true })
      expect(await stored(empty)).toMatchObject({
        stage_id: at.stages[0],
        amount: '0.00',
        amount_entered: false,
      })
      expect(await stored(entered)).toMatchObject({ amount: '0.00', amount_entered: true })
      expect(await phonesOf(client)).toEqual([])
      // Сумма снова пустая: этап её опять требует.
      await refused(toStage(empty, at.stages[1]), can('amount'), can('contactPhone'))
    })
  })

  describe('настройка воронки', () => {
    const path = (at: Place) => `/pipelines/${at.id}/required-fields`
    /** Ответ настройки без правил на своих полях контакта и организации (тикет crm-fields/12). */
    const rulesOnly = (rules: unknown[]) => ({ rules, custom: [], hiddenStages: [] })

    it('пусто по умолчанию; заменяется целиком; каждое изменение — в журнале проекта, повтор — нет', async () => {
      const at = await place()
      expect(await json(await call('GET', path(at)))).toEqual(rulesOnly([]))
      // Без настройки всё как раньше.
      const free = await deal(at)
      await json(await toStage(free, at.stages[2]))
      await json(await call('POST', `/deals/${free}/win`))

      const rules = [
        { field: 'amount', stageId: at.stages[1] },
        { field: 'products', stageId: null },
      ]
      const saved = await json(await call('PUT', path(at), { rules: [...rules].reverse() }))
      expect(saved).toEqual(rulesOnly(rules))
      await json(await call('PUT', path(at), { rules }))
      await json(await call('PUT', path(at), { rules: [] }))
      const audit = await h.owner
        .selectFrom('audit_log')
        .select(['action', 'details'])
        .where('entity_id', '=', at.id)
        .orderBy('occurred_at')
        .execute()
      expect(audit).toMatchObject([
        {
          action: 'pipeline.updated',
          details: { before: { requiredFields: [] }, after: { requiredFields: rules } },
        },
        {
          action: 'pipeline.updated',
          details: { before: { requiredFields: rules }, after: { requiredFields: [] } },
        },
      ])
    })

    it('неверное тело — 400 с путём; чужой этап — 400, чужая воронка — 404; менеджер читает, но не меняет', async () => {
      const at = await place()
      const other = await place()
      const [stageId] = at.stages
      for (const [body, wrong] of [
        [{}, 'rules'],
        [{ rules: [], more: 1 }, 'rules'],
        [{ rules: [{ field: 'title', stageId }] }, 'rules.0.field'],
        [
          {
            rules: [
              { field: 'amount', stageId },
              { field: 'amount', stageId: null },
            ],
          },
          'rules.1.field',
        ],
        [{ rules: [{ field: 'amount' }] }, 'rules.0.stageId'],
        [{ rules: [{ field: 'amount', stageId: other.stages[0] }] }, 'stageId'],
      ] as const) {
        const res = await call('PUT', path(at), body)
        expect(problemFields(await json(res, 400), 400)).toMatchObject({
          code: 'INVALID_INPUT',
          details: { path: wrong },
        })
      }
      expect((await call('PUT', path({ ...at, id: randomUUID() }), { rules: [] })).status).toBe(404)
      const foreign = (await h.createProject(admin, 'Чужий')).id
      const res = await admin.call(ops.app, 'GET', `/v1${path(at)}`, { project: foreign })
      expect(res.status).toBe(404)

      const manager = await h.signIn()
      await h.addMember(project, manager.id, 'manager')
      expect(await json(await as(manager)('GET', path(at)))).toEqual(rulesOnly([]))
      expect((await as(manager)('PUT', path(at), { rules: [] })).status).toBe(403)
    })

    it('удалили этап — правило переходит на следующий; последнего нет — остаётся «при выигрыше»', async () => {
      const at = await place('amount')
      const remove = async (stageId: string) => {
        const res = await call('DELETE', `/pipelines/${at.id}/stages/${stageId}`)
        expect(res.status, await res.text()).toBeLessThan(300)
      }
      await remove(at.stages[1])
      expect(await json(await call('GET', path(at)))).toEqual(
        rulesOnly([{ field: 'amount', stageId: at.stages[2] }]),
      )
      await remove(at.stages[2])
      expect(await json(await call('GET', path(at)))).toEqual(
        rulesOnly([{ field: 'amount', stageId: null }]),
      )
      const id = await deal(at)
      await refused(call('POST', `/deals/${id}/win`), can('amount'))
    })
  })
})
