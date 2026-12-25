import { randomUUID } from 'node:crypto'
import { setPipedriveMirror, withProject } from '@alpi/db'
import {
  type FieldGroupSummary,
  fullPermissions,
  type IntakeSourceSummary,
  type IntakeSourceWithKey,
  type ProductSummary,
  type ProjectCurrency,
} from '@alpi/shared'
import { sql } from 'kysely'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp } from '../app.ts'
import { DEAL_CHANGE_REGISTRY } from '../deals/bulk-change.ts'
import type { DealView } from '../deals/store.ts'
import { addDays, NBU_TIMEZONE, todayIn } from '../rates/dates.ts'
import {
  type ApiHarness,
  type Method,
  ORIGIN,
  type RequestOptions,
  type SignedInUser,
  startApiHarness,
} from '../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../testing/api-key.ts'
import { bulkOperations } from '../testing/bulk.ts'
import { pathError, problemOf } from '../testing/problem.ts'
import { checkCurrency, projectCurrencies } from './store.ts'

// Валюты проекта (тикет crm-build/38) на настоящем PostgreSQL, API ходит ролью приложения: список,
// права, ключ API, зеркало; архивная, чужая и незнакомая валюта у сделки, своего поля, фильтра,
// заявки, копии, слияния и отмены; добавление и проверка курса у подставного НБУ (тикет crm-build/40).
// Миграция — packages/db/src/project-currencies.test.ts, переезд между проектами —
// pipedrive-sync/deals.test.ts. Там, где добавление не проверяется, валюты встают в список служебной
// ролью. Имена — выдуманные.

describe('валюты проекта', () => {
  let h: ApiHarness
  let admin: SignedInUser
  /** Роль видит всё, но настроек проекта не меняет. */
  let viewer: SignedInUser
  let project: string
  let other: string
  let pipeline: { id: string; stages: string[] }
  let upsell: { id: string; stages: string[] }
  let foreignPipeline: { id: string; stages: string[] }
  let ops: ReturnType<typeof bulkOperations>
  let counter = 0

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_currencies_api')
    admin = await h.signIn('owner')
    project = (await h.createProject(admin, 'Валюти А')).id
    other = (await h.createProject(admin, 'Валюти Б')).id
    pipeline = await createPipeline(project)
    upsell = await createPipeline(project, true)
    foreignPipeline = await createPipeline(other)
    ops = bulkOperations(h, DEAL_CHANGE_REGISTRY, project)
    const plain = fullPermissions()
    plain.standalone = []
    viewer = await h.signIn()
    await h.owner
      .insertInto('project_member')
      .values({
        project_id: project,
        user_id: viewer.id,
        role_id: await createRole(h, project, plain),
      })
      .execute()
    const { id: groupId } = await send<FieldGroupSummary>('/field-groups', {
      entity: 'deal',
      nameUk: 'Гроші',
    })
    await send('/fields', { groupId, nameUk: 'Бюджет', code: 'budget', type: 'money' })
  })

  afterAll(async () => {
    await h?.stop()
  })

  /** Перед каждым тестом у проекта А — EUR (по умолчанию), UAH, действующий PLN и архивный USD. */
  beforeEach(async () => {
    await sql`
      insert into project_currency (project_id, code, position) values (${project}::uuid, 'PLN', 4)
      on conflict (project_id, code) do nothing
    `.execute(h.owner)
    await sql`
      update project_currency set is_default = false where project_id = ${project}::uuid
    `.execute(h.owner)
    await sql`
      update project_currency set is_default = code = 'EUR', position = array_position(
          array['EUR', 'UAH', 'USD', 'PLN'], code
        ), archived_at = case when code = 'USD' then now() end
      where project_id = ${project}::uuid
    `.execute(h.owner)
  })

  // ---- Запросы --------------------------------------------------------------------------------

  const call = (
    who: SignedInUser,
    method: Method,
    path: string,
    body?: unknown,
    options: RequestOptions = {},
  ) =>
    who.api(method, `/v1${path}`, { project, ...(body === undefined ? {} : { body }), ...options })

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return (text === '' ? undefined : JSON.parse(text)) as T
  }

  const send = async <T>(path: string, body: unknown) =>
    json<T>(await call(admin, 'POST', path, body), 201)

  /** Отказ: статус и код (и поле). */
  async function refused(res: Response, status: number, expected: object) {
    expect(res.status).toBe(status)
    expect(await problemOf(res)).toEqual(expected)
  }

  const all = async (inProject = project) =>
    json<ProjectCurrency[]>(
      await call(admin, 'GET', '/currencies?archived=true', undefined, { project: inProject }),
    )
  const find = async (code: string) => (await all()).find((currency) => currency.code === code)

  async function createPipeline(projectId: string, isUpsell = false) {
    counter += 1
    const { id } = await h.owner
      .insertInto('pipeline')
      .values({
        project_id: projectId,
        code: `cur${counter}`,
        name: `Воронка ${counter}`,
        position: counter,
        is_upsell: isUpsell,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stages: string[] = []
    for (const position of [1, 2]) {
      const stage = await h.owner
        .insertInto('stage')
        .values({ project_id: projectId, pipeline_id: id, name: `Етап ${position}`, position })
        .returning('id')
        .executeTakeFirstOrThrow()
      stages.push(stage.id)
    }
    return { id, stages }
  }

  const createDeal = (body: Record<string, unknown> = {}, who = admin) =>
    call(who, 'POST', '/deals', { title: `Угода ${++counter}`, pipelineId: pipeline.id, ...body })
  const newDeal = async (body: Record<string, unknown> = {}) =>
    json<DealView>(await createDeal(body), 201)
  const patchDeal = (id: string, body: Record<string, unknown>) =>
    call(admin, 'PATCH', `/deals/${id}`, body)
  const read = async (id: string) => json<DealView>(await call(admin, 'GET', `/deals/${id}`))

  /** Сделка с суммой и своим полем в валюте `code`, хотя бы и архивной: записана служебной ролью. */
  async function oldDeal(code = 'USD', extra: Record<string, unknown> = {}): Promise<string> {
    const { id } = await h.owner
      .insertInto('deal')
      .values({
        project_id: project,
        title: `Стара ${++counter}`,
        pipeline_id: pipeline.id,
        stage_id: pipeline.stages[0] ?? '',
        owner_id: admin.id,
        amount: 100.5,
        amount_entered: true,
        currency: code,
        custom: JSON.stringify({ budget: { amount: 7, currency: code } }),
        ...extra,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    return id
  }

  const ARCHIVED = pathError('CURRENCY_ARCHIVED', 'currency')
  const UNKNOWN = pathError('INVALID_DEAL', 'currency')
  const moneyProblem = (reason: string) => ({ field: 'budget', reason })

  const newKey = async (permissions = fullPermissions()): Promise<KeyClient> =>
    createApiKey(h, admin, project, await createRole(h, project, permissions))

  const audit = () =>
    h.owner
      .selectFrom('audit_log')
      .select(['action', 'entity_id', 'details'])
      .where('project_id', '=', project)
      .where('action', 'like', 'currency.%')
      .orderBy('occurred_at')
      .execute()

  /** Ждёт, пока `count` запросов API не встанут на блокировку: иначе порядок их не доказан. */
  async function waitForLock(count = 1): Promise<void> {
    for (let i = 0; i < 250; i++) {
      const { rows } = await sql<{ n: number }>`
        select count(*)::int as n from pg_stat_activity
        where wait_event_type = 'Lock' and datname = current_database()
      `.execute(h.owner)
      if ((rows[0]?.n ?? 0) >= count) return
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    throw new Error('запрос не встал на блокировку')
  }

  /** Первая транзакция делает `first` и ждёт, пока `second` встанет за ней; ответ — после фиксации. */
  async function whileOpen(
    first: (trx: ApiHarness['owner']) => Promise<unknown>,
    second: () => Promise<Response>,
  ): Promise<Response> {
    const { answer } = await h.owner.transaction().execute(async (trx) => {
      await first(trx)
      const sent = { answer: second() }
      await waitForLock()
      return sent
    })
    return answer
  }

  // ---- Список ---------------------------------------------------------------------------------

  describe('список', () => {
    it('начальный — EUR, UAH, USD, по умолчанию EUR; архивные — только с ?archived=true', async () => {
      const starter = await all(other)
      expect(starter).toEqual(
        ['EUR', 'UAH', 'USD'].map((code, index) => ({
          code,
          position: index + 1,
          isDefault: code === 'EUR',
          archivedAt: null,
          used: false,
        })),
      )
      const active = await json<ProjectCurrency[]>(await call(admin, 'GET', '/currencies'))
      expect(active.map((currency) => currency.code)).toEqual(['EUR', 'UAH', 'PLN'])
      expect((await all()).map((currency) => currency.code)).toEqual(['EUR', 'UAH', 'USD', 'PLN'])
    })

    it('порядок — все валюты вместе с архивными; не все, повтор или чужие — 400', async () => {
      const ordered = await json<ProjectCurrency[]>(
        await call(admin, 'PUT', '/currencies/order', { codes: ['PLN', 'USD', 'EUR', 'UAH'] }),
      )
      expect(ordered.map(({ code, position }) => [code, position])).toEqual([
        ['PLN', 1],
        ['USD', 2],
        ['EUR', 3],
        ['UAH', 4],
      ])
      expect(await all()).toEqual(ordered)
      for (const codes of [
        ['PLN', 'USD', 'EUR'],
        ['PLN', 'USD', 'EUR', 'EUR'],
        ['PLN', 'USD', 'EUR', 'GBP'],
      ]) {
        await refused(await call(admin, 'PUT', '/currencies/order', { codes }), 400, {
          code: 'INVALID_ORDER',
        })
      }
      await refused(
        await call(admin, 'PUT', '/currencies/order', { codes: ['pln'] }),
        400,
        pathError('INVALID_INPUT', 'codes'),
      )
      expect((await audit()).at(-1)).toMatchObject({
        action: 'currency.reordered',
        details: { after: { codes: ['PLN', 'USD', 'EUR', 'UAH'] } },
      })
    })

    it('валюта по умолчанию: одна, в архив не уходит и не удаляется; архивную не назначить', async () => {
      const chosen = await json<ProjectCurrency>(
        await call(admin, 'PUT', '/currencies/UAH', { isDefault: true }),
      )
      expect(chosen).toMatchObject({ code: 'UAH', isDefault: true })
      expect((await all()).filter((currency) => currency.isDefault)).toEqual([chosen])
      expect((await audit()).at(-1)).toMatchObject({
        action: 'currency.updated',
        entity_id: 'UAH',
        details: { name: 'UAH', before: { default: 'EUR' }, after: { default: 'UAH' } },
      })
      await refused(await call(admin, 'PUT', '/currencies/UAH', { archived: true }), 409, {
        code: 'CURRENCY_DEFAULT',
      })
      await refused(await call(admin, 'DELETE', '/currencies/UAH'), 409, {
        code: 'CURRENCY_DEFAULT',
      })
      await refused(await call(admin, 'PUT', '/currencies/USD', { isDefault: true }), 409, {
        code: 'CURRENCY_ARCHIVED',
      })
      // Вернуть и назначить — одним запросом.
      expect(
        await json(
          await call(admin, 'PUT', '/currencies/USD', { archived: false, isDefault: true }),
        ),
      ).toMatchObject({ isDefault: true, archivedAt: null })
      // Сделка и допродажа без валюты получают валюту по умолчанию.
      const deal = await newDeal()
      expect(deal.currency).toBe('USD')
      const { currency } = await json<DealView>(
        await call(admin, 'POST', `/deals/${deal.id}/upsell`, {}),
        201,
      )
      expect(currency).toBe('USD')
      await refused(
        await call(admin, 'PUT', '/currencies/EUR', { isDefault: false }),
        400,
        pathError('INVALID_INPUT', 'isDefault'),
      )
      await refused(
        await call(admin, 'PUT', '/currencies/EUR', { code: 'GBP' }),
        400,
        pathError('INVALID_INPUT', 'code'),
      )
    })

    it('архив и возврат: повтор ничего не меняет и в журнал не пишет', async () => {
      const archived = await json<ProjectCurrency>(
        await call(admin, 'PUT', '/currencies/PLN', { archived: true }),
      )
      expect(archived.archivedAt).not.toBeNull()
      const written = await audit()
      expect(written.at(-1)).toMatchObject({
        action: 'currency.updated',
        entity_id: 'PLN',
        details: { name: 'PLN', before: { archived: false }, after: { archived: true } },
      })
      expect(await json(await call(admin, 'PUT', '/currencies/PLN', { archived: true }))).toEqual(
        archived,
      )
      expect(await audit()).toEqual(written)
      expect(
        await json(await call(admin, 'PUT', '/currencies/PLN', { archived: false })),
      ).toMatchObject({ archivedAt: null })
      await refused(await call(admin, 'PUT', '/currencies/GBP', { archived: true }), 404, {
        code: 'NOT_FOUND',
      })
    })

    it('неиспользованная удаляется, использованная — 409, даже если её уже сменили или стёрли сделку', async () => {
      const add = (code: string) =>
        sql`
          insert into project_currency (project_id, code, position)
          values (${project}::uuid, ${code}, 9)
        `.execute(h.owner)
      await add('CZK')
      expect((await call(admin, 'DELETE', '/currencies/CZK')).status).toBe(204)
      expect(await find('CZK')).toBeUndefined()
      expect((await audit()).at(-1)).toMatchObject({
        action: 'currency.deleted',
        entity_id: 'CZK',
        details: { name: 'CZK' },
      })
      await refused(await call(admin, 'DELETE', '/currencies/CZK'), 404, { code: 'NOT_FOUND' })

      const source = await intakeSource()
      const uses: [string, () => Promise<unknown>][] = [
        [
          'CHF',
          async () => {
            const deal = await newDeal({ amount: 5, currency: 'CHF' })
            await json(await patchDeal(deal.id, { currency: 'EUR' }))
          },
        ],
        [
          'GBP',
          async () => {
            const custom = { budget: { amount: 5, currency: 'GBP' } }
            const deal = await newDeal({ custom })
            await json(await patchDeal(deal.id, { custom: { budget: null } }))
          },
        ],
        [
          'HUF',
          async () => {
            const { id } = await send<ProductSummary>('/products', {
              name: 'Ціна у форинтах',
              prices: { HUF: 5 },
            })
            await json(await call(admin, 'PUT', `/products/${id}`, { prices: { HUF: null } }))
          },
        ],
        ['RON', () => setFields(source.source, [{ key: 'a', target: 'amount', currency: 'RON' }])],
      ]
      for (const [code, use] of uses) {
        await add(code)
        expect(await find(code), code).toMatchObject({ used: false })
        await use()
        await refused(await call(admin, 'DELETE', `/currencies/${code}`), 409, {
          code: 'CURRENCY_IN_USE',
        })
        expect(await find(code), code).toMatchObject({ used: true })
        await sql`
          delete from deal where project_id = ${project}::uuid and currency = ${code}
        `.execute(h.owner)
      }
      // Список возвращается к четырём валютам: остальные тесты считают от них.
      await setFields((await sourceView(source.source.id)) as IntakeSourceSummary, [])
      await sql`
        delete from project_currency
        where project_id = ${project}::uuid and code in ('CHF', 'GBP', 'HUF', 'RON')
      `.execute(h.owner)
    })

    it('две транзакции: валюту ставят, пока её удаляют, — 409; пока убирают в архив — архив проходит', async () => {
      const put = (code: string, id: string) => (trx: ApiHarness['owner']) =>
        sql`update deal set currency = ${code} where id = ${id}`.execute(trx)
      await sql`
        insert into project_currency (project_id, code, position) values (${project}::uuid, 'SEK', 8)
      `.execute(h.owner)
      const { id } = await newDeal({ amount: 1 })
      await refused(
        await whileOpen(put('SEK', id), () => call(admin, 'DELETE', '/currencies/SEK')),
        409,
        { code: 'CURRENCY_IN_USE' },
      )
      const archived = await json<ProjectCurrency>(
        await whileOpen(put('PLN', id), () =>
          call(admin, 'PUT', '/currencies/PLN', { archived: true }),
        ),
      )
      expect(archived.archivedAt).not.toBeNull()
      expect((await read(id)).currency).toBe('PLN')
      await sql`
        delete from project_currency where project_id = ${project}::uuid and code = 'SEK'
      `.execute(h.owner)
    })

    it('две транзакции: валюту убирают в архив, пока её ставят сделке и своему полю, — запись отказана', async () => {
      const { id } = await newDeal({ amount: 1 })
      const archive = async (trx: ApiHarness['owner']) => {
        // Как в API (lockCurrencies): сначала строка под FOR UPDATE, потом правка.
        await sql`
          select code from project_currency
          where project_id = ${project}::uuid and code = 'PLN' for update
        `.execute(trx)
        await sql`
          update project_currency set archived_at = now()
          where project_id = ${project}::uuid and code = 'PLN'
        `.execute(trx)
      }
      await refused(
        await whileOpen(archive, () => patchDeal(id, { currency: 'PLN' })),
        422,
        ARCHIVED,
      )
      await sql`
        update project_currency set archived_at = null
        where project_id = ${project}::uuid and code = 'PLN'
      `.execute(h.owner)
      const custom = { budget: { amount: 1, currency: 'PLN' } }
      const res = await whileOpen(archive, () => patchDeal(id, { custom }))
      expect(res.status).toBe(422)
      expect(await problemOf(res)).toMatchObject({
        code: 'CUSTOM_FIELD_INVALID',
        details: moneyProblem('archived_currency'),
      })
      expect(await read(id)).toMatchObject({ currency: 'EUR', custom: {} })
    })

    it.each([
      ['архив', { archived: true }],
      ['по умолчанию', { isDefault: true }],
    ])('правка (%s) ждёт валюту сделки, та берёт весь список: обе проходят', async (_, body) => {
      // Порядок сделки: валюта суммы (currencyUsable), потом список для денег своего поля
      // (fields/values.ts). Правка, взявшая EUR раньше UAH, дала бы взаимную блокировку.
      const { answer, listed } = await withProject(h.appDb, project, async (trx) => {
        expect(await checkCurrency(trx, 'UAH')).toBeNull()
        const sent = { answer: call(admin, 'PUT', '/currencies/UAH', body) }
        await waitForLock()
        return { ...sent, listed: await projectCurrencies(trx, { lock: true }) }
      })
      expect(listed.get('UAH')).toEqual({ archived: false })
      await json(await answer)
      const saved = await find('UAH')
      expect([saved?.archivedAt != null, saved?.isDefault]).toEqual([
        'archived' in body,
        'isDefault' in body,
      ])
    })

    it('две смены валюты по умолчанию сразу: обе проходят по очереди, по умолчанию — одна', async () => {
      const answers = await h.owner.transaction().execute(async (trx) => {
        await sql`
          select code from project_currency
          where project_id = ${project}::uuid and code = 'EUR' for update
        `.execute(trx)
        const sent = ['UAH', 'PLN'].map((code) =>
          call(admin, 'PUT', `/currencies/${code}`, { isDefault: true }),
        )
        await waitForLock(2)
        return { sent }
      })
      for (const answer of answers.sent) await json(await answer)
      expect((await all()).filter((currency) => currency.isDefault)).toHaveLength(1)
    })
  })

  // ---- Добавление -----------------------------------------------------------------------------

  describe('добавление (тикет crm-build/40)', () => {
    type Added = { currency: ProjectCurrency; outcome: string; rate: string }

    afterEach(async () => {
      await sql`
        delete from project_currency where code not in ('EUR', 'UAH', 'USD', 'PLN')
      `.execute(h.owner)
      await sql`delete from exchange_rate`.execute(h.owner)
    })

    /** Приложение с подставным НБУ: есть курс, курса нет, отказ 502, молчание. */
    function withNbu(
      answer: 'rate' | 'empty' | 'down' | 'silent',
      onAsk: () => Promise<unknown> = async () => {},
    ) {
      const asked: string[] = []
      const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const { searchParams } = new URL(String(input))
        const cc = searchParams.get('valcode') ?? ''
        const day = searchParams.get('date') ?? ''
        asked.push(cc)
        await onAsk()
        if (answer === 'silent') {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('оборвано')))
          })
        }
        if (answer === 'down') return new Response('', { status: 502 })
        if (answer === 'empty') return new Response('[]')
        const exchangedate = `${day.slice(6)}.${day.slice(4, 6)}.${day.slice(0, 4)}`
        return new Response(JSON.stringify([{ rate: 4.5, cc, exchangedate }]))
      }) as typeof globalThis.fetch
      const app = createApp({ auth: h.auth, db: h.appDb, rates: { fetch, timeoutMs: 400 } })
      const add = (
        code: unknown,
        { who = admin, ...options }: RequestOptions & { who?: SignedInUser } = {},
      ) => who.call(app, 'POST', '/v1/currencies', { project, body: { code }, ...options })
      return { add, asked }
    }
    const savedRates = async () =>
      h.owner
        .selectFrom('exchange_rate')
        .select([
          sql<string>`to_char(rate_date, 'YYYY-MM-DD')`.as('day'),
          'currency',
          'rate',
          'source',
        ])
        .orderBy('rate_date', 'desc')
        .execute()

    it('новая — в конец списка, с записью в журнале; курс сохранён, и итоги его увидят сразу', async () => {
      const { add } = withNbu('rate')
      const added = await json<Added>(await add('SEK'), 201)
      expect(added).toEqual({
        currency: { code: 'SEK', position: 5, isDefault: false, archivedAt: null, used: false },
        outcome: 'added',
        rate: 'published',
      })
      expect((await all()).at(-1)).toEqual(added.currency)
      expect((await audit()).at(-1)).toMatchObject({
        action: 'currency.created',
        entity_id: 'SEK',
        details: { name: 'SEK' },
      })
      const today = todayIn(NBU_TIMEZONE)
      const rate = { currency: 'SEK', rate: '4.500000', source: 'nbu' }
      // И за день до сегодня: на западе от Киева проект ещё живёт вчерашним днём.
      expect(await savedRates()).toEqual([
        { day: today, ...rate },
        { day: addDays(today, -1), ...rate },
      ])
      // Новую валюту сразу можно поставить сделке, а использованную — уже не удалить.
      const deal = await newDeal({ amount: 5, currency: 'SEK' })
      await refused(await call(admin, 'DELETE', '/currencies/SEK'), 409, {
        code: 'CURRENCY_IN_USE',
      })
      await h.owner.deleteFrom('deal').where('id', '=', deal.id).execute()
    })

    it('проект в самом западном поясе: сумма в добавленной валюте сразу в итоге, а не «без курсу»', async () => {
      await h.owner
        .insertInto('exchange_rate')
        .values(
          (['EUR', 'USD'] as const).map((currency) => ({
            rate_date: '2026-01-05',
            currency,
            rate: 40,
          })),
        )
        .execute()
      await h.owner
        .updateTable('project')
        .set({ timezone: 'Pacific/Pago_Pago' })
        .where('id', '=', project)
        .execute()
      // В Киеве 15 июня, 08:00, в проекте — ещё 14 июня, 18:00. Подменяются только часы Date.
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(new Date('2026-06-15T05:00:00Z'))
      try {
        const { add } = withNbu('rate')
        await json(await add('SEK'), 201)
        expect((await savedRates()).map(({ day }) => day).slice(0, 2)).toEqual([
          '2026-06-15',
          '2026-06-14',
        ])
        await newDeal({ amount: 10, currency: 'SEK' })
        const totals = await json<object>(
          await call(admin, 'GET', `/deals/totals?filter=${filterOf('in', ['SEK'])}`),
        )
        expect(totals).toMatchObject({ sums: { SEK: 10 }, totalUah: 45 })
        expect(totals).not.toHaveProperty('unrated')
      } finally {
        vi.useRealTimers()
        await h.owner.deleteFrom('deal').where('currency', '=', 'SEK').execute()
        await h.owner
          .updateTable('project')
          .set({ timezone: 'Europe/Kyiv' })
          .where('id', '=', project)
          .execute()
      }
    })

    it('НБУ не публикует и НБУ не ответил — разные ответы, а валюта добавлена', async () => {
      const cases = [
        ['CZK', 'empty', 'not_published'],
        ['HUF', 'down', 'unavailable'],
        ['RON', 'silent', 'unavailable'],
      ] as const
      for (const [code, answer, rate] of cases) {
        const { add } = withNbu(answer)
        const started = Date.now()
        expect(await json<Added>(await add(code), 201)).toMatchObject({ outcome: 'added', rate })
        // Молчащий НБУ не держит человека дольше общего предела (здесь — 0,4 с).
        expect(Date.now() - started, code).toBeLessThan(3_000)
        expect(await find(code), code).toMatchObject({ code, archivedAt: null })
      }
      expect(await savedRates()).toEqual([])
      // Приложение без НБУ — то же «неизвестно».
      expect(
        await json<Added>(await call(admin, 'POST', '/currencies', { code: 'ISK' }), 201),
      ).toMatchObject({ rate: 'unavailable' })
    })

    it('НБУ спрашивают после фиксации: валюта уже видна другим, транзакций приложение не держит', async () => {
      const seen: unknown[] = []
      const { add } = withNbu('rate', async () => {
        const { rows } = await sql<{ added: number; open: number }>`
          select
            (select count(*)::int from project_currency
              where project_id = ${project}::uuid and code = 'NOK') as added,
            (select count(*)::int from pg_stat_activity
              where usename = 'alpi_test_currencies_api' and state like 'idle in transaction%'
            ) as open
        `.execute(h.owner)
        seen.push(rows[0])
      })
      await json(await add('NOK'), 201)
      expect(seen).toEqual([
        { added: 1, open: 0 },
        { added: 1, open: 0 },
      ])
    })

    it('повтор — «уже есть», архивная — возврат, удалённая — снова новая; дублей нет', async () => {
      const { add, asked } = withNbu('rate')
      const before = await all()
      const written = await audit()
      expect(await json<Added>(await add('PLN'))).toMatchObject({ outcome: 'exists' })
      expect(await all()).toEqual(before)
      expect(await audit()).toEqual(written)
      expect(new Set(asked)).toEqual(new Set(['PLN']))

      const usd = await json<Added>(await add('USD'))
      expect(usd).toMatchObject({
        outcome: 'restored',
        currency: { code: 'USD', position: 3, isDefault: false, archivedAt: null },
      })
      expect((await audit()).at(-1)).toMatchObject({
        action: 'currency.updated',
        entity_id: 'USD',
        details: { name: 'USD', before: { archived: true }, after: { archived: false } },
      })

      await json(await add('SEK'), 201)
      expect((await call(admin, 'DELETE', '/currencies/SEK')).status).toBe(204)
      expect(await json<Added>(await add('SEK'), 201)).toMatchObject({ outcome: 'added' })
      expect((await all()).map(({ code }) => code)).toEqual(['EUR', 'UAH', 'USD', 'PLN', 'SEK'])
    })

    it('два одинаковых добавления сразу: одна строка, одна запись в журнале', async () => {
      const { add } = withNbu('empty')
      const count = (await audit()).length
      const answers = await Promise.all([add('SEK'), add('SEK'), add('NOK')])
      const outcomes = await Promise.all(answers.map(async (res) => (await res.json()) as Added))
      const [first, second, third] = outcomes.map(({ outcome }) => outcome)
      expect([first, second].sort()).toEqual(['added', 'exists'])
      expect(third).toBe('added')
      const tail = (await all()).slice(4)
      expect(tail.map(({ code }) => code).sort()).toEqual(['NOK', 'SEK'])
      expect(tail.map(({ position }) => position)).toEqual([5, 6])
      expect((await audit()).slice(count).map(({ action }) => action)).toEqual([
        'currency.created',
        'currency.created',
      ])
      // Порядок доказан: второе добавление стоит за первым и находит его валюту.
      const res = await whileOpen(
        (trx) =>
          sql`
            insert into project_currency (project_id, code, position)
            values (${project}::uuid, 'DKK', 9)
          `.execute(trx),
        () => add('DKK'),
      )
      expect(await json<Added>(res)).toMatchObject({ outcome: 'exists' })
    })

    it('не код валюты — 400, и НБУ не спрашивают; без права — 403, и тоже не спрашивают', async () => {
      const { add, asked } = withNbu('rate')
      const before = await all()
      for (const code of ['sek', 'EURO', '', 'S1K', null, 5, undefined]) {
        await refused(await add(code), 400, pathError('INVALID_INPUT', 'code'))
      }
      await refused(
        await add('SEK', { body: { code: 'SEK', isDefault: true } }),
        400,
        pathError('INVALID_INPUT', 'isDefault'),
      )
      expect((await add('SEK', { who: viewer })).status).toBe(403)
      expect(asked).toEqual([])
      expect(await all()).toEqual(before)
    })

    it('другой проект: списки раздельны, а ответ не выдаёт, что валюта у кого-то уже есть', async () => {
      const { add, asked } = withNbu('rate')
      const mine = await json<Added>(await add('SEK'), 201)
      const theirs = await json<Added>(await add('SEK', { project: other }), 201)
      expect(theirs).toEqual({ ...mine, currency: { ...mine.currency, position: 4 } })
      // Курс уже в базе, но НБУ спрошен и во второй раз — теми же двумя запросами.
      expect(asked).toEqual(['SEK', 'SEK', 'SEK', 'SEK'])
      expect((await call(admin, 'DELETE', '/currencies/SEK')).status).toBe(204)
      expect((await all(other)).map(({ code }) => code)).toContain('SEK')
    })

    it('EUR и USD проверка не записывает: их курс и время — только от загрузки; UAH не спрашивают', async () => {
      const { add, asked } = withNbu('rate')
      for (const code of ['EUR', 'USD', 'UAH']) {
        expect(await json<Added>(await add(code)), code).toMatchObject({ rate: 'published' })
      }
      expect(asked).toEqual(['EUR', 'USD'])
      expect(await savedRates()).toEqual([])
    })

    it('повтор по Idempotency-Key: прежний ответ с заголовком, второй записи нет', async () => {
      const { add } = withNbu('rate')
      const headers = { 'idempotency-key': randomUUID() }
      const first = await json<Added>(await add('SEK', { headers }), 201)
      const again = await add('SEK', { headers })
      expect(again.headers.get('idempotent-replayed')).toBe('true')
      expect(again.headers.get('content-type')).toMatch(/^application\/json/)
      expect(await json<Added>(again, 201)).toEqual(first)
    })
  })

  // ---- Права ----------------------------------------------------------------------------------

  describe('права', () => {
    const CHANGES: [Method, string, unknown][] = [
      ['POST', '', { code: 'GBP' }],
      ['PUT', '/PLN', { archived: true }],
      ['PUT', '/order', { codes: ['PLN', 'USD', 'EUR', 'UAH'] }],
      ['DELETE', '/PLN', undefined],
    ]

    it('читает любой участник; меняет только право «настройки проекта»', async () => {
      const before = await all()
      expect(await json(await call(viewer, 'GET', '/currencies?archived=true'))).toEqual(before)
      for (const [method, path, body] of CHANGES) {
        const res = await call(viewer, method, `/currencies${path}`, body)
        expect(res.status, `${method} ${path}`).toBe(403)
        expect((await problemOf(res)).code).toBe('PERMISSION_DENIED')
      }
      const outsider = await h.signIn()
      expect((await call(outsider, 'GET', '/currencies')).status).toBeGreaterThanOrEqual(403)
      expect(await all()).toEqual(before)
    })

    it('ключ API любой роли читает, но не меняет даже с правом на настройки', async () => {
      const before = await all()
      const none = fullPermissions()
      none.standalone = []
      for (const entity of ['deals', 'contacts', 'tasks'] as const) none.actions[entity] = []
      const reader = await newKey(none)
      expect(await json(await reader.api('GET', '/v1/currencies?archived=true'))).toEqual(before)
      const key = await newKey()
      for (const [method, path, body] of CHANGES) {
        await refused(
          await key.api(method, `/v1/currencies${path}`, body === undefined ? {} : { body }),
          403,
          { code: 'API_KEY_NOT_ALLOWED' },
        )
      }
      expect(await all()).toEqual(before)
    })

    it('в проекте-зеркале список настраивают, как другие справочники', async () => {
      await setPipedriveMirror(h.owner, project, true)
      try {
        await json(await call(admin, 'PUT', '/currencies/PLN', { archived: true }))
        await json(
          await call(admin, 'PUT', '/currencies/order', { codes: ['UAH', 'EUR', 'USD', 'PLN'] }),
        )
        expect((await find('PLN'))?.archivedAt).not.toBeNull()
        await json(await call(admin, 'POST', '/currencies', { code: 'CZK' }), 201)
        expect((await call(admin, 'DELETE', '/currencies/CZK')).status).toBe(204)
        await refused(await createDeal({ currency: 'EUR' }), 409, {
          code: 'PROJECT_MIRROR_READ_ONLY',
        })
      } finally {
        await setPipedriveMirror(h.owner, project, false)
      }
    })

    it('другой проект: его валюту не видно, она не меняется и сделке не ставится', async () => {
      const from = { project: other }
      const before = await all()
      expect((await all(other)).some(({ code }) => code === 'PLN')).toBe(false)
      for (const [method, body] of [
        ['PUT', { archived: true }],
        ['DELETE', undefined],
      ] as const) {
        await refused(await call(admin, method, '/currencies/PLN', body, from), 404, {
          code: 'NOT_FOUND',
        })
      }
      const body = { title: 'Чужа валюта', pipelineId: foreignPipeline.id, currency: 'PLN' }
      await refused(await call(admin, 'POST', '/deals', body, from), 400, UNKNOWN)
      expect(await all()).toEqual(before)
      // Архив проекта А соседа не трогает: там USD действует.
      const usd = { ...body, currency: 'USD' }
      expect(
        (await json<DealView>(await call(admin, 'POST', '/deals', usd, from), 201)).currency,
      ).toBe('USD')
    })
  })

  // ---- Сделки ---------------------------------------------------------------------------------

  describe('сделка', () => {
    it('новая сумма: архивная — 422, не из списка — 400, действующая годится; ключу — то же', async () => {
      const key = await newKey()
      const ways: ((currency: string) => Promise<Response>)[] = [
        (currency) => createDeal({ amount: 5, currency }),
        (currency) =>
          key.api('POST', '/v1/deals', {
            body: { title: 'Від ключа', pipelineId: pipeline.id, amount: 5, currency },
          }),
      ]
      for (const create of ways) {
        await refused(await create('USD'), 422, ARCHIVED)
        await refused(await create('GBP'), 400, UNKNOWN)
        await refused(await create('pln'), 400, UNKNOWN)
        const deal = await json<DealView>(await create('PLN'), 201)
        expect(deal).toMatchObject({ amount: 5, currency: 'PLN' })
        await refused(await patchDeal(deal.id, { currency: 'USD' }), 422, ARCHIVED)
        await refused(await patchDeal(deal.id, { currency: 'GBP' }), 400, UNKNOWN)
        expect((await read(deal.id)).currency).toBe('PLN')
      }
    })

    it('своя архивная валюта у сделки остаётся: читается, сумма правится, отбор и выгрузка её видят', async () => {
      const id = await oldDeal()
      expect(await read(id)).toMatchObject({
        amount: 100.5,
        currency: 'USD',
        custom: { budget: { amount: 7, currency: 'USD' } },
      })
      const patched = await json<DealView>(await patchDeal(id, { amount: 200, currency: 'USD' }))
      expect(patched).toMatchObject({ amount: 200, currency: 'USD' })
      const budget = { amount: 8, currency: 'USD' }
      expect((await json<DealView>(await patchDeal(id, { custom: { budget } }))).custom).toEqual({
        budget,
      })
      const byUsd = filterOf('eq', 'USD')
      const page = await json<{ data: DealView[] }>(
        await call(admin, 'GET', `/deals?filter=${byUsd}`),
      )
      expect(page.data.map((deal) => deal.id)).toContain(id)
      expect(page.data.every((deal) => deal.currency === 'USD')).toBe(true)
      const csv = await call(
        admin,
        'GET',
        `/deals/export.csv?columns=amount,currency&lang=uk&filter=${byUsd}`,
      )
      expect(await csv.text()).toContain('USD')
      // Ушла с архивной — обратно её уже не выбрать.
      await json(await patchDeal(id, { currency: 'UAH' }))
      await refused(await patchDeal(id, { currency: 'USD' }), 422, ARCHIVED)
    })

    it('копия и допродажа с товарами сохраняют архивную валюту исходной сделки', async () => {
      // Цену в долларах поставили, пока он действовал; потом его убрали в архив.
      const setArchived = async (archived: boolean) =>
        json(await call(admin, 'PUT', '/currencies/USD', { archived }))
      await setArchived(false)
      const product = await send<ProductSummary>('/products', {
        name: `Курс ${++counter}`,
        prices: { USD: 40 },
      })
      await setArchived(true)
      const id = await oldDeal()
      const line = { productId: product.id, quantity: 1 }
      await json(await call(admin, 'POST', `/deals/${id}/products`, line), 201)
      const copy = await json<DealView>(
        await call(admin, 'POST', `/deals/${id}/duplicate`, {}),
        201,
      )
      expect(copy).toMatchObject({
        amount: 100.5,
        currency: 'USD',
        custom: { budget: { amount: 7, currency: 'USD' } },
      })
      const more = { pipelineId: upsell.id }
      const withProducts = await json<DealView>(
        await call(admin, 'POST', `/deals/${id}/upsell`, { ...more, withProducts: true }),
        201,
      )
      expect(withProducts.currency).toBe('USD')
      const plain = await json<DealView>(
        await call(admin, 'POST', `/deals/${id}/upsell`, more),
        201,
      )
      expect(plain.currency).toBe('EUR')
    })

    it('валюта без курса и цены каталога: цену строки вводят, в итоге её сумма стоит отдельно', async () => {
      const today = new Date().toISOString().slice(0, 10)
      await h.owner
        .insertInto('exchange_rate')
        .values([
          { rate_date: today, currency: 'EUR', rate: 50 },
          { rate_date: today, currency: 'USD', rate: 40 },
        ])
        .execute()
      const product = await send<ProductSummary>('/products', {
        name: `Курс ${++counter}`,
        prices: { EUR: 40 },
      })
      const { id } = await newDeal({ amount: 5, currency: 'PLN' })
      const line = { productId: product.id, quantity: 1 }
      const priceless = await call(admin, 'POST', `/deals/${id}/products`, line)
      expect(priceless.status).toBe(422)
      expect((await problemOf(priceless)).code).toBe('PRICE_REQUIRED')
      const priced = { ...line, unitPrice: 7 }
      await json(await call(admin, 'POST', `/deals/${id}/products`, priced), 201)

      await newDeal({ amount: 2, currency: 'EUR' })
      const totals = async (codes: string[]) =>
        json<{ sums: Record<string, number>; totalUah?: number; unrated?: object }>(
          await call(admin, 'GET', `/deals/totals?filter=${filterOf('in', codes)}`),
        )
      const eur = await totals(['EUR'])
      expect(eur.totalUah).toBe((eur.sums.EUR ?? 0) * 50)
      expect(eur).not.toHaveProperty('unrated')
      const both = await totals(['EUR', 'PLN'])
      expect(both.sums.PLN).toBeGreaterThanOrEqual(5)
      expect(both.totalUah).toBe(eur.totalUah)
      expect(both.unrated).toEqual({ PLN: both.sums.PLN })
    })

    it('слияние переносит сумму в архивной валюте, отмена слияния возвращает прежнее', async () => {
      const survivor = await newDeal({ currency: 'PLN' })
      const merged = await oldDeal()
      const { merge } = await json<{ merge: { id: string } }>(
        await call(admin, 'POST', `/deals/${survivor.id}/merge`, { merge_deal_id: merged }),
      )
      expect(await read(survivor.id)).toMatchObject({ amount: 100.5, currency: 'USD' })
      await json(await call(admin, 'POST', `/merges/${merge.id}/undo`))
      expect(await read(survivor.id)).toMatchObject({ amount: 0, currency: 'PLN' })
      expect(await read(merged)).toMatchObject({ amount: 100.5, currency: 'USD' })
    })

    it('массовая сумма и заполнение при переносе: архивная и не из списка — отказ до запуска', async () => {
      const id = await oldDeal('EUR')
      const params: [string, (currency: string) => Record<string, unknown>][] = [
        ['deals.amount', (currency) => ({ amount: 5, currency })],
        [
          'deals.move',
          (currency) => ({
            pipelineId: pipeline.id,
            stageId: pipeline.stages[1],
            fill: { amount: 5, currency },
          }),
        ],
      ]
      for (const [action, of] of params) {
        for (const [currency, code] of [
          ['USD', 'CURRENCY_ARCHIVED'],
          ['GBP', 'INVALID_DEAL'],
        ] as const) {
          const res = await ops.launch(admin, action, [id], of(currency))
          expect(res.status, `${action} ${currency}`).toBe(400)
          expect(await problemOf(res)).toMatchObject({ code: 'INVALID_PARAMS', details: { code } })
        }
      }
      expect(await read(id)).toMatchObject({ amount: 100.5, currency: 'EUR' })
      const done = await ops.bulk(admin, 'deals.amount', [id], { amount: 5, currency: 'PLN' })
      expect(done.errors).toEqual([])
      expect(await read(id)).toMatchObject({ amount: 5, currency: 'PLN' })
    })

    it('отмена массовой правки и правок ключа возвращает архивную валюту сделке и своему полю', async () => {
      const id = await oldDeal()
      const job = await ops.bulk(admin, 'deals.amount', [id], { amount: 5, currency: 'PLN' })
      expect(await read(id)).toMatchObject({ amount: 5, currency: 'PLN' })
      await ops.undo(admin, job.id)
      expect(await read(id)).toMatchObject({ amount: 100.5, currency: 'USD' })

      const key = await newKey()
      const from = new Date(Date.now() - 1000)
      const res = await key.call(ops.app, 'PATCH', `/v1/deals/${id}`, {
        body: {
          amount: 6,
          currency: 'PLN',
          custom: { budget: { amount: 6, currency: 'PLN' } },
        },
      })
      expect(res.status).toBe(200)
      const started = await json<{ bulkJobId: string }>(
        await admin.call(ops.app, 'POST', `/v1/api-keys/${key.id}/undo`, {
          project,
          body: { from: from.toISOString(), to: new Date(Date.now() + 60_000).toISOString() },
        }),
        202,
      )
      await ops.run(started.bulkJobId)
      expect(await read(id)).toMatchObject({
        amount: 100.5,
        currency: 'USD',
        custom: { budget: { amount: 7, currency: 'USD' } },
      })
    })
  })

  // ---- Своё поле «деньги» ---------------------------------------------------------------------

  it('своё поле: архивная и незнакомая валюта — 422 с причиной, действующая и своя прежняя годятся', async () => {
    const budget = (currency: string) => ({ custom: { budget: { amount: 3, currency } } })
    for (const [currency, reason] of [
      ['USD', 'archived_currency'],
      ['GBP', 'currency'],
    ] as const) {
      const res = await createDeal(budget(currency))
      expect(res.status).toBe(422)
      expect(await problemOf(res)).toMatchObject({
        code: 'CUSTOM_FIELD_INVALID',
        details: moneyProblem(reason),
      })
    }
    const deal = await newDeal(budget('PLN'))
    expect(deal.custom).toEqual(budget('PLN').custom)
    const old = await oldDeal()
    expect((await json<DealView>(await patchDeal(old, budget('USD')))).custom).toEqual(
      budget('USD').custom,
    )
  })

  // ---- Фильтры --------------------------------------------------------------------------------

  const filterOf = (op: string, value: unknown) =>
    encodeURIComponent(JSON.stringify({ and: [{ field: 'currency', op, value }] }))

  it('фильтр: архивная годится, валюта не из списка — 400 с путём; сохранённый читается и после удаления', async () => {
    const deal = await newDeal({ currency: 'PLN' })
    const found = async (query: string) =>
      (await json<{ data: DealView[] }>(await call(admin, 'GET', `/deals?${query}`))).data.map(
        ({ id }) => id,
      )
    expect(await found(`filter=${filterOf('in', ['PLN', 'USD'])}`)).toContain(deal.id)
    for (const path of ['/deals', '/deals/totals', '/deals/count']) {
      const res = await call(admin, 'GET', `${path}?filter=${filterOf('in', ['EUR', 'GBP'])}`)
      expect(res.status, path).toBe(400)
      expect((await problemOf(res)).details).toMatchObject({ path: 'filter.and.0.value' })
    }
    const save = (value: string) =>
      call(admin, 'POST', '/filters', {
        type: 'deals',
        name: `Валюта ${++counter}`,
        visibility: 'personal',
        conditions: { and: [{ field: 'currency', op: 'eq', value }] },
      })
    const unknown = await save('GBP')
    expect(unknown.status).toBe(400)
    expect((await problemOf(unknown)).details).toMatchObject({ path: 'conditions.and.0.value' })
    expect((await save('USD')).status).toBe(201)

    await sql`
      insert into project_currency (project_id, code, position) values (${project}::uuid, 'NOK', 7)
    `.execute(h.owner)
    const { id } = await json<{ id: string }>(await save('NOK'), 201)
    expect((await call(admin, 'DELETE', '/currencies/NOK')).status).toBe(204)
    expect(await found(`filter_id=${id}`)).toEqual([])
  })

  it('фильтр: вложенное условие и валюта сделки у задач, контактов и организаций — по тому же списку', async () => {
    const nested = (field: string, value: string) => ({
      and: [
        {
          or: [
            { field, op: 'eq', value: 'EUR' },
            { field, op: 'in', value: [value] },
          ],
        },
      ],
    })
    for (const [path, field] of [
      ['/deals', 'currency'],
      ['/tasks', 'deal.currency'],
      ['/contacts/list', 'deal.currency'],
      ['/organizations/list', 'deal.currency'],
    ] as const) {
      const get = (filter: unknown) =>
        call(admin, 'GET', `${path}?filter=${encodeURIComponent(JSON.stringify(filter))}`)
      expect((await get(nested(field, 'USD'))).status, path).toBe(200)
      const res = await get(nested(field, 'GBP'))
      expect(res.status, path).toBe(400)
      expect((await problemOf(res)).details, path).toMatchObject({
        path: 'filter.and.0.or.1.value',
      })
    }
  })

  it('массовая операция по фильтру: валюта не из списка — отказ до запуска, архивная годится', async () => {
    const launch = (value: string) =>
      admin.call(ops.app, 'POST', '/v1/bulk-jobs', {
        project,
        body: {
          action: 'deals.amount',
          selection: { filter: { and: [{ field: 'currency', op: 'eq', value }] } },
          params: { amount: 5, currency: 'PLN' },
        },
      })
    await refused(await launch('GBP'), 400, {
      code: 'INVALID_PARAMS',
      detail: 'фильтр: .and.0.value — такой валюты в проекте нет',
    })
    // Только запуск: сама операция здесь не выполняется.
    expect((await launch('USD')).status).toBe(202)
  })

  // ---- Заявки ---------------------------------------------------------------------------------

  async function intakeSource(): Promise<IntakeSourceWithKey> {
    return send('/intake-sources', { name: `Форма ${++counter}`, pipelineId: pipeline.id })
  }

  const sourceView = async (id: string) =>
    (await json<IntakeSourceSummary[]>(await call(admin, 'GET', '/intake-sources'))).find(
      (source) => source.id === id,
    )

  const setFields = (source: IntakeSourceSummary, fields: unknown[]) =>
    call(admin, 'PATCH', `/intake-sources/${source.id}`, {
      fieldsBefore: source.fields.map((field) => field.id),
      fields,
    })

  it('заявка: валюта источника и названная в значении — из списка проекта; архивная — причина в журнал', async () => {
    const created = await intakeSource()
    const target = (currency: string) => [{ key: 'budget', target: 'amount', currency }]
    await refused(
      await setFields(created.source, target('GBP')),
      400,
      pathError('INVALID_INTAKE_SOURCE', 'fields'),
    )
    await refused(await setFields(created.source, target('USD')), 422, {
      code: 'CURRENCY_ARCHIVED',
    })
    const source = await json<IntakeSourceSummary>(await setFields(created.source, target('PLN')))
    expect(source.fields[0]).toMatchObject({ target: 'amount', currency: 'PLN' })

    const register = async (budget: string) => {
      counter += 1
      const answer = await json<{ deal_id: string }>(
        await h.app.request(`${ORIGIN}/intake/registrations`, {
          method: 'POST',
          headers: { origin: ORIGIN, authorization: `Bearer ${created.key}` },
          body: JSON.stringify({
            event_id: randomUUID(),
            phone: `+38050${String(1_000_000 + counter)}`,
            budget,
          }),
        }),
        201,
      )
      return read(answer.deal_id)
    }
    const reason = async () => {
      const page = await json<{ data: { fieldIssues: { reason: string }[] }[] }>(
        await call(admin, 'GET', `/intake-sources/${created.source.id}/requests`),
      )
      return page.data[0]?.fieldIssues.map((issue) => issue.reason)
    }
    expect(await register('1500')).toMatchObject({ amount: 1500, currency: 'PLN' })
    expect(await register('20 pln')).toMatchObject({ amount: 20, currency: 'PLN' })
    expect(await register('20 грн')).toMatchObject({ amount: 20, currency: 'UAH' })
    // Заявка принимается и без суммы; у сделки — валюта по умолчанию.
    expect(await register('20 $')).toMatchObject({ amount: 0, currency: 'EUR' })
    expect(await reason()).toEqual(['archived_currency'])
    expect(await register('20 gbp')).toMatchObject({ amount: 0, currency: 'EUR' })
    expect(await reason()).toEqual(['currency'])
    // Валюту источника убрали в архив позже: сохранённое соответствие остаётся, сумма не пишется.
    await json(await call(admin, 'PUT', '/currencies/PLN', { archived: true }))
    expect(await register('1500')).toMatchObject({ amount: 0, currency: 'EUR' })
    expect(await reason()).toEqual(['archived_currency'])
    const [kept] = source.fields
    expect((await setFields(source, [{ id: kept?.id }])).status).toBe(200)
    // Правят ключ, а не валюту: архивная остаётся. Другую архивную и новую строку с нею не выбрать.
    const renamed = await json<IntakeSourceSummary>(
      await setFields(source, [{ key: 'budget2', target: 'amount', currency: 'PLN' }]),
    )
    expect(renamed.fields).toMatchObject([{ key: 'budget2', currency: 'PLN' }])
    const [row] = renamed.fields
    const second = { key: 'budget3', target: 'amount', currency: 'PLN' }
    for (const fields of [target('USD'), [{ id: row?.id }, second], [...target('PLN'), second]]) {
      await refused(await setFields(renamed, fields), 422, { code: 'CURRENCY_ARCHIVED' })
    }
  })

  // ---- Описание API ---------------------------------------------------------------------------

  it('описание OpenAPI: ключу — только чтение списка; валюта сделки — строка, а не перечисление', async () => {
    const doc = await json<{
      paths: Record<string, Record<string, unknown>>
      components: { schemas: Record<string, { properties: Record<string, object> }> }
    }>(await h.request('GET', '/v1/openapi.json'))
    expect(Object.keys(doc.paths['/currencies'] ?? {})).toEqual(['get'])
    expect(Object.keys(doc.paths).filter((path) => path.startsWith('/currencies/'))).toEqual([])
    const property = JSON.stringify(doc.components.schemas.Deal?.properties.currency)
    expect(property).toContain('Список может пополняться')
    expect(property).not.toContain('"enum"')
  })
})
