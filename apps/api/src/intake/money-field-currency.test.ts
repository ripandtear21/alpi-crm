import { randomInt } from 'node:crypto'
import {
  type FieldDefinitionSummary,
  type FieldGroupSummary,
  type FieldType,
  fullPermissions,
  type InboundRequestView,
  type IntakeSourceSummary,
  type IntakeSourceWithKey,
  type Page,
  type RegistrationAccepted,
  type RolePermissions,
} from '@alpi/shared'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { DealView } from '../deals/store.ts'
import {
  type ApiHarness,
  ORIGIN,
  type SignedInUser,
  startApiHarness,
} from '../testing/api-harness.ts'
import { createApiKey, createRole } from '../testing/api-key.ts'
import { pathError, problemOf } from '../testing/problem.ts'

// Валюта для числа без валюты у своего денежного поля источника (тикет crm-build/42) на настоящем
// PostgreSQL ролью приложения. То же у суммы сделки — deal-targets.test.ts и currencies.test.ts,
// миграция — packages/db/src/intake-money-field-currency.test.ts. Данные — выдуманные.

let counter = 0

describe('валюта своего денежного поля источника', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let project: string
  let other: string
  let pipeline: string
  let group: string

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return (text === '' ? undefined : JSON.parse(text)) as T
  }

  const call = (
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    path: string,
    body?: unknown,
    user = admin,
    inside = project,
  ) => user.api(method, `/v1${path}`, { project: inside, ...(body === undefined ? {} : { body }) })

  async function refused(res: Response, status: number, expected: object) {
    expect(res.status).toBe(status)
    expect(await problemOf(res)).toEqual(expected)
  }
  const INVALID = pathError('INVALID_INTAKE_SOURCE', 'fields')
  const ARCHIVED = { code: 'CURRENCY_ARCHIVED' }

  const createGroup = async (inside = project) =>
    (
      await json<FieldGroupSummary>(
        await call(
          'POST',
          '/field-groups',
          { entity: 'deal', nameUk: `Група ${++counter}` },
          admin,
          inside,
        ),
        201,
      )
    ).id

  const createField = async (type: FieldType = 'money', groupId = group, inside = project) => {
    const n = ++counter
    return json<FieldDefinitionSummary>(
      await call(
        'POST',
        '/fields',
        { groupId, nameUk: `Поле ${n}`, code: `own_${n}`, type },
        admin,
        inside,
      ),
      201,
    )
  }

  const list = (code: string, projectId = project) =>
    h.owner
      .insertInto('project_currency')
      .values({ project_id: projectId, code, position: ++counter })
      .execute()
  const archive = async (code: string, archived = true) =>
    json(await call('PUT', `/currencies/${code}`, { archived }))

  const setFields = (source: IntakeSourceSummary, fields: unknown[], user = admin) =>
    call(
      'PATCH',
      `/intake-sources/${source.id}`,
      { fieldsBefore: source.fields.map(({ id }) => id), fields },
      user,
    )

  async function createSource(fields: unknown[] = []): Promise<IntakeSourceWithKey> {
    const created = await json<IntakeSourceWithKey>(
      await call('POST', '/intake-sources', { name: `Форма ${++counter}`, pipelineId: pipeline }),
      201,
    )
    if (fields.length === 0) return created
    return { ...created, source: await json(await setFields(created.source, fields)) }
  }

  const sourceOf = async (id: string, user = admin) => {
    const sources = await json<IntakeSourceSummary[]>(
      await call('GET', '/intake-sources', undefined, user),
    )
    const found = sources.find((source) => source.id === id)
    if (!found) throw new Error('источника нет')
    return found
  }

  /** Заявка: свои поля сделки и причины отказов из журнала источника. */
  async function sent(
    source: IntakeSourceWithKey,
    body: Record<string, unknown>,
    phone = `+38067${randomInt(1_000_000, 9_999_999)}`,
  ) {
    const answer = await json<RegistrationAccepted>(
      await h.app.request(`${ORIGIN}/intake/registrations`, {
        method: 'POST',
        headers: { origin: ORIGIN, authorization: `Bearer ${source.key}` },
        body: JSON.stringify({ event_id: `money-${++counter}`, phone, ...body }),
      }),
      201,
    )
    const deal = await json<DealView>(await call('GET', `/deals/${answer.deal_id}`))
    const journal = await json<Page<InboundRequestView>>(
      await call('GET', `/intake-sources/${source.source.id}/requests`),
    )
    const reasons = journal.data[0]?.fieldIssues.map((issue) => issue.reason)
    expect(answer.warnings).toEqual(reasons?.length === 0 ? [] : ['DEAL_FIELDS_SKIPPED'])
    return { custom: deal.custom, reasons }
  }

  /** Ждёт, пока запрос API не встанет на блокировку: иначе порядок блокировок не доказан. */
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

  async function memberWith(change: (permissions: RolePermissions) => void) {
    const permissions = fullPermissions()
    change(permissions)
    const user = await h.signIn()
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

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_intake_money_field')
    admin = await h.signIn('owner')
    project = (await h.createProject(admin, 'Валюта поля А')).id
    other = (await h.createProject(admin, 'Валюта поля Б')).id
    const { id } = await h.owner
      .insertInto('pipeline')
      .values({ project_id: project, code: 'money', name: 'Заявки', position: 100 })
      .returning('id')
      .executeTakeFirstOrThrow()
    pipeline = id
    await h.owner
      .insertInto('stage')
      .values({ project_id: project, pipeline_id: id, name: 'Новий', position: 1 })
      .execute()
    group = await createGroup()
    for (const code of ['PLN', 'CZK', 'HUF', 'CAD']) await list(code)
    await list('GBP', other)
  })

  afterAll(async () => {
    await h?.stop()
  })

  describe('значение заявки', () => {
    it('число без валюты — в выбранной; названная в значении важнее; неузнанная — отказ, а не выбранная', async () => {
      const field = await createField()
      const source = await createSource([{ key: 'fee', fieldId: field.id, currency: 'UAH' }])
      const written = (amount: number, currency: string) => ({
        custom: { [field.code]: { amount, currency } },
        reasons: [],
      })
      for (const [value, amount, currency] of [
        ['1500', 1500, 'UAH'],
        [1500, 1500, 'UAH'],
        ['1 500,50', 1500.5, 'UAH'],
        [{ amount: 10 }, 10, 'UAH'],
        [{ amount: 10, currency: '' }, 10, 'UAH'],
        ['20 EUR', 20, 'EUR'],
        ['100 zł', 100, 'PLN'],
        [{ amount: 30, currency: 'PLN' }, 30, 'PLN'],
      ] as const) {
        expect(await sent(source, { fee: value }), JSON.stringify(value)).toEqual(
          written(amount, currency),
        )
      }
      for (const [value, reason] of [
        ['100 kr', 'currency'],
        ['100 злотих', 'currency'],
        // У проекта есть и USD, и CAD.
        ['$ 100', 'currency'],
        ['100 GBP', 'currency'],
        [{ amount: 10, currency: 'GBP' }, 'currency'],
        ['1.500', 'type'],
        ['багато', 'type'],
      ] as const) {
        expect(await sent(source, { fee: value }), JSON.stringify(value)).toEqual({
          custom: {},
          reasons: [reason],
        })
      }
    })

    it('валюту не выбрали — как раньше: число без валюты не записывается, с валютой — записывается', async () => {
      const field = await createField()
      const source = await createSource([{ key: 'fee', fieldId: field.id }])
      expect(source.source.fields).toEqual([
        {
          id: expect.any(String),
          key: 'fee',
          field: { id: field.id, nameUk: field.nameUk, nameRu: null, type: 'money' },
          hidden: false,
          problem: null,
        },
      ])
      expect(await sent(source, { fee: '1500' })).toEqual({ custom: {}, reasons: ['currency'] })
      expect(await sent(source, { fee: { amount: 10 } })).toEqual({ custom: {}, reasons: ['type'] })
      expect(await sent(source, { fee: '1500 UAH' })).toEqual({
        custom: { [field.code]: { amount: 1500, currency: 'UAH' } },
        reasons: [],
      })
    })

    it('у каждого соответствия своя валюта; заполненное поле открытой сделки не меняется', async () => {
      const [first, second] = [await createField(), await createField()]
      const source = await createSource([
        { key: 'a', fieldId: first.id, currency: 'UAH' },
        { key: 'b', fieldId: first.id, currency: 'PLN' },
        { key: 'c', fieldId: second.id, currency: 'EUR' },
        { key: 'sum', target: 'amount', currency: 'USD' },
      ])
      const phone = `+38067${randomInt(1_000_000, 9_999_999)}`
      const values = {
        [first.code]: { amount: 5, currency: 'PLN' },
        [second.code]: { amount: 7, currency: 'EUR' },
      }
      // Первое соответствие не подошло — поле берёт валюту второго.
      expect(await sent(source, { a: 'дорого', b: '5', c: '7', sum: '9' }, phone)).toEqual({
        custom: values,
        reasons: ['type'],
      })
      expect(await sent(source, { a: '100', c: '200' }, phone)).toEqual({
        custom: values,
        reasons: [],
      })
    })
  })

  describe('список валют проекта', () => {
    it('архивную, чужую и незнакомую не выбрать; убрали в архив потом — число без валюты не пишется', async () => {
      const field = await createField()
      const mapping = (currency: unknown) => ({ key: 'fee', fieldId: field.id, currency })
      const empty = await createSource()
      // GBP есть только у другого проекта.
      for (const wrong of ['GBP', 'XXX', 'uah', '', null, 5]) {
        await refused(await setFields(empty.source, [mapping(wrong)]), 400, INVALID)
      }
      await archive('CZK')
      await refused(await setFields(empty.source, [mapping('CZK')]), 422, ARCHIVED)
      await archive('CZK', false)

      const source = await createSource([mapping('CZK')])
      expect(await sent(source, { fee: '50' })).toEqual({
        custom: { [field.code]: { amount: 50, currency: 'CZK' } },
        reasons: [],
      })
      await archive('CZK')
      expect(await sent(source, { fee: '50' })).toEqual({
        custom: {},
        reasons: ['archived_currency'],
      })
      // Названная в значении действующая валюта — по-прежнему.
      expect(await sent(source, { fee: '50 EUR' })).toEqual({
        custom: { [field.code]: { amount: 50, currency: 'EUR' } },
        reasons: [],
      })
      const [kept] = source.source.fields
      expect(await json(await setFields(source.source, [{ id: kept?.id }]))).toMatchObject({
        fields: [{ id: kept?.id, currency: 'CZK' }],
      })
      // Правят ключ того же поля — архивная остаётся; к другому полю и к сумме она не переходит.
      const next = await createField()
      for (const moved of [
        { key: 'fee', fieldId: next.id, currency: 'CZK' },
        { key: 'fee', target: 'amount', currency: 'CZK' },
      ]) {
        await refused(await setFields(source.source, [moved]), 422, ARCHIVED)
      }
      const renamed = await json<IntakeSourceSummary>(
        await setFields(source.source, [{ ...mapping('CZK'), key: 'fee2' }]),
      )
      expect(renamed.fields).toMatchObject([{ key: 'fee2', currency: 'CZK' }])
      // Вторая строка с нею — уже выбор.
      await refused(
        await setFields(renamed, [{ id: renamed.fields[0]?.id }, mapping('CZK')]),
        422,
        ARCHIVED,
      )
      // Валюту сняли — соответствие осталось.
      const cleared = await json<IntakeSourceSummary>(
        await setFields(renamed, [{ key: 'fee2', fieldId: field.id }]),
      )
      expect(cleared.fields[0]).not.toHaveProperty('currency')
    })

    it('выбранная валюта использована: не удаляется, даже если заявок ещё не было', async () => {
      const field = await createField()
      await createSource([{ key: 'fee', fieldId: field.id, currency: 'HUF' }])
      await refused(await call('DELETE', '/currencies/HUF'), 409, { code: 'CURRENCY_IN_USE' })
    })

    it('плохих валют несколько — отвечает первая по порядку строк, а не по коду', async () => {
      const field = await createField()
      const mapping = (currency: string) => ({ key: currency, fieldId: field.id, currency })
      const { source } = await createSource()
      await archive('CZK')
      await refused(await setFields(source, [mapping('XXX'), mapping('CZK')]), 400, INVALID)
      await refused(await setFields(source, [mapping('CZK'), mapping('AAA')]), 422, ARCHIVED)
      await archive('CZK', false)
    })

    it('валюты блокируются по коду, как у архива и удаления, а не по порядку строк', async () => {
      const [first, second] = [await createField(), await createField()]
      const mappings = (key: string) => [
        { key: `${key}1`, fieldId: first.id, currency: 'UAH' },
        { key: `${key}2`, fieldId: second.id, currency: 'EUR' },
      ]
      const row = (code: string) =>
        sql`select from project_currency where project_id = ${project}::uuid and code = ${code}`
      let { source } = await createSource()
      // Сначала валюты выбирают, потом правят ключи тех же полей: тогда их строки берёт внешний ключ.
      for (const key of ['a', 'b']) {
        const { answer } = await h.owner.transaction().execute(async (trx) => {
          await sql`${row('EUR')} for update`.execute(trx)
          const pending = { answer: setFields(source, mappings(key)) }
          await waitForLock()
          // Запрос ждёт EUR, а UAH ещё не взял. Взял бы — архив, который держит EUR, ждал бы его.
          await sql`${row('UAH')} for update nowait`.execute(trx)
          return pending
        })
        source = await json<IntakeSourceSummary>(await answer)
      }
      expect(source.fields).toMatchObject([
        { key: 'b1', currency: 'UAH' },
        { key: 'b2', currency: 'EUR' },
      ])
    })
  })

  describe('поле', () => {
    it('другого типа валюту не принимает; прежний запрос без валюты — принимает', async () => {
      const { source } = await createSource()
      for (const type of ['number', 'text', 'date'] as const) {
        const field = await createField(type)
        const mapping = { key: 'fee', fieldId: field.id }
        await refused(await setFields(source, [{ ...mapping, currency: 'EUR' }]), 400, INVALID)
      }
      expect((await sourceOf(source.id)).fields).toEqual([])
      const plain = await createField('number')
      const saved = await json<IntakeSourceSummary>(
        await setFields(source, [{ key: 'fee', fieldId: plain.id }]),
      )
      expect(saved.fields[0]).not.toHaveProperty('currency')
    })

    it('сменило тип или удалено — причина прежняя, валюта не мешает и не показана', async () => {
      const [retyped, deleted] = [await createField(), await createField()]
      const source = await createSource([
        { key: 'a', fieldId: retyped.id, currency: 'UAH' },
        { key: 'b', fieldId: deleted.id, currency: 'UAH' },
      ])
      await json(await call('PUT', `/fields/${retyped.id}`, { type: 'text' }))
      await json(await call('DELETE', `/fields/${deleted.id}`), 204)
      const shown = await sourceOf(source.source.id)
      expect(shown.fields.map(({ problem }) => problem)).toEqual([
        'field_type_changed',
        'field_deleted',
      ])
      for (const field of shown.fields) expect(field).not.toHaveProperty('currency')
      const answer = await sent(source, { a: '100', b: '200' })
      expect(answer.custom).toEqual({})
      expect(answer.reasons?.sort()).toEqual(['field_deleted', 'field_type_changed'])
      // Нетронутые сохраняются по id; тип вернули — соответствие работает снова, с той же валютой.
      const kept = shown.fields.map(({ id }) => ({ id }))
      await json(await setFields(shown, kept))
      await json(await call('PUT', `/fields/${retyped.id}`, { type: 'money' }))
      expect(await sent(source, { a: '100' })).toEqual({
        custom: { [retyped.code]: { amount: 100, currency: 'UAH' } },
        reasons: [],
      })
    })
  })

  describe('права, проекты и журнал', () => {
    it('скрытое поле: ни валюта, ни отказ не говорят, что оно денежное; «только чтение» — отказ', async () => {
      const closed = await createGroup()
      const [money, text] = [await createField('money', closed), await createField('text', closed)]
      const source = await createSource([{ key: 'fee', fieldId: money.id, currency: 'UAH' }])
      const blind = await memberWith((permissions) => {
        permissions.fieldGroups[closed] = 'hidden'
      })
      const shown = await sourceOf(source.source.id, blind)
      expect(shown.fields).toEqual([
        { id: expect.any(String), key: 'fee', field: null, hidden: true, problem: null },
      ])
      for (const { id: fieldId } of [money, text]) {
        await refused(
          await setFields(source.source, [{ key: 'x', fieldId, currency: 'UAH' }], blind),
          422,
          { code: 'FIELD_NOT_FOUND', details: { fieldId } },
        )
      }
      // Прежнее соответствие с валютой такая роль сохраняет по id.
      await json(await setFields(shown, [{ id: shown.fields[0]?.id }], blind))
      expect(await sourceOf(source.source.id)).toEqual(source.source)

      const reader = await memberWith((permissions) => {
        permissions.fieldGroups[closed] = 'read'
      })
      await refused(
        await setFields(source.source, [{ key: 'x', fieldId: money.id, currency: 'UAH' }], reader),
        403,
        { code: 'PERMISSION_DENIED' },
      )
    })

    it('без «интеграции: изменять», ключом API и с полем другого проекта валюту не выбрать', async () => {
      const field = await createField()
      const { source } = await createSource([{ key: 'fee', fieldId: field.id, currency: 'UAH' }])
      const changed = [{ key: 'fee', fieldId: field.id, currency: 'EUR' }]
      const viewer = await memberWith((permissions) => {
        permissions.actions.integrations = ['view']
      })
      expect((await setFields(source, changed, viewer)).status).toBe(403)
      const key = await createApiKey(
        h,
        admin,
        project,
        await createRole(h, project, fullPermissions()),
      )
      const byKey = await key.api('PATCH', `/v1/intake-sources/${source.id}`, {
        body: { fieldsBefore: source.fields.map(({ id }) => id), fields: changed },
      })
      await refused(byKey, 403, { code: 'API_KEY_NOT_ALLOWED' })
      const theirs = await createField('money', await createGroup(other), other)
      await refused(
        await setFields(source, [{ key: 'fee', fieldId: theirs.id, currency: 'EUR' }]),
        422,
        { code: 'FIELD_NOT_FOUND', details: { fieldId: theirs.id } },
      )
      expect(await sourceOf(source.id)).toEqual(source)
    })

    it('журнал проекта: смена одной только валюты — запись «было — стало»', async () => {
      const field = await createField()
      const mapping = { key: 'fee', fieldId: field.id }
      const { source } = await createSource([mapping])
      const chosen = await json<IntakeSourceSummary>(
        await setFields(source, [{ ...mapping, currency: 'UAH' }]),
      )
      await json(await setFields(chosen, [{ ...mapping, currency: 'EUR' }]))
      const entries = await h.owner
        .selectFrom('audit_log')
        .select('details')
        .where('entity_id', '=', source.id)
        .where('action', '=', 'intake_source.updated')
        .orderBy('occurred_at')
        .execute()
      const states = entries.map(({ details }) => {
        const { before, after } = details as Record<'before' | 'after', { fields: unknown }>
        return [before.fields, after.fields]
      })
      expect(states).toEqual([
        [[], [mapping]],
        [[mapping], [{ ...mapping, currency: 'UAH' }]],
        [[{ ...mapping, currency: 'UAH' }], [{ ...mapping, currency: 'EUR' }]],
      ])
    })
  })
})
