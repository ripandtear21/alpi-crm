import { fullPermissions } from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApp } from '../app.ts'
import type { DealMergeResult } from '../merge/deal-core.ts'
import {
  type ApiHarness,
  type Method,
  type SignedInUser,
  startApiHarness,
} from '../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../testing/api-key.ts'
import { pathError, problemFields, problemOf, requiredErrors } from '../testing/problem.ts'
import type { DealsPage, DealTotals } from './board.ts'
import { FUTURE_TOLERANCE_MS, readMoment } from './dates.ts'
import type { StageDays } from './stage-entries.ts'
import type { StageRequirements } from './stage-requirements.ts'
import type { DealView } from './store.ts'

// Даты создания, выигрыша и проигрыша сделки (тикет crm-deals/28) на настоящем PostgreSQL, API ходит
// ролью приложения: выигрыш и проигрыш задним числом, правка дат, создание сразу закрытой, списки и
// итоги за период, листание, дни на этапах, слияние с отменой, права. Отмена изменений ключа —
// history/key-undo/record-fields.test.ts. Имена — выдуманные.

const DAY = 86_400_000
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString()

describe('readMoment', () => {
  const now = Date.parse('2026-12-24T10:00:00Z')

  it('момент с поясом — в UTC; без пояса, не дата, год вне границ — INVALID_DEAL', () => {
    expect(readMoment('2026-12-23T14:30:00+02:00', 'wonAt', now)).toEqual({
      ok: true,
      value: '2026-12-23T12:30:00.000Z',
    })
    expect(readMoment('1800-01-01T00:00:00Z', 'wonAt', now)).toMatchObject({ ok: true })
    for (const value of [
      null,
      '',
      0,
      '2026-12-23',
      '2026-12-23T14:30:00',
      '2026-02-30T10:00:00Z',
      '2026-12-23T24:00:00Z',
      '1799-12-31T10:00:00Z',
      '0026-12-23T10:00:00Z',
    ]) {
      expect(readMoment(value, 'wonAt', now), String(value)).toMatchObject({
        ok: false,
        status: 400,
        code: 'INVALID_DEAL',
        details: { path: 'wonAt' },
      })
    }
  })

  it('позже «сейчас» — отказ; часы, спешащие в пределах запаса, — нет', () => {
    const at = (ms: number) => new Date(now + ms).toISOString()
    expect(readMoment(at(FUTURE_TOLERANCE_MS), 'lostAt', now)).toMatchObject({ ok: true })
    expect(readMoment(at(FUTURE_TOLERANCE_MS + 1), 'lostAt', now)).toMatchObject({
      ok: false,
      status: 422,
      code: 'DEAL_DATE_IN_FUTURE',
      details: { path: 'lostAt' },
    })
  })
})

describe('даты сделки', () => {
  let h: ApiHarness
  let admin: SignedInUser
  /** Создаёт сделки, но не изменяет. */
  let creator: SignedInUser
  let key: KeyClient
  let project: string
  let counter = 0

  /** Своя воронка каждого теста: списки и итоги видят только его сделки. */
  async function createPipeline(): Promise<{ id: string; stages: string[] }> {
    counter += 1
    const { id } = await h.owner
      .insertInto('pipeline')
      .values({
        project_id: project,
        code: `dd${counter}`,
        name: `Воронка ${counter}`,
        position: counter,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    const stages: string[] = []
    for (const name of ['Новий', 'Рахунок']) {
      const stage = await h.owner
        .insertInto('stage')
        .values({ project_id: project, pipeline_id: id, name, position: stages.length + 1 })
        .returning('id')
        .executeTakeFirstOrThrow()
      stages.push(stage.id)
    }
    return { id, stages }
  }

  let main: { id: string; stages: string[] }

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_deal_dates')
    admin = await h.signIn('owner')
    creator = await h.signIn()
    project = (await h.createProject(admin, 'Дати угод')).id
    main = await createPipeline()
    const limited = fullPermissions()
    limited.actions.deals = ['view', 'create']
    await h.owner
      .insertInto('project_member')
      .values({
        project_id: project,
        user_id: creator.id,
        role_id: await createRole(h, project, limited),
      })
      .execute()
    key = await createApiKey(h, admin, project, await createRole(h, project, fullPermissions()))
  })

  afterAll(async () => {
    await h?.stop()
  })

  const call = (method: Method, path: string, body?: unknown, who = admin) =>
    who.api(method, path, { project, ...(body === undefined ? {} : { body }) })

  async function json<T>(res: Response, status = 200): Promise<T> {
    const text = await res.text()
    expect(res.status, text).toBe(status)
    return JSON.parse(text) as T
  }

  async function refused(res: Response, status: number, problem: unknown) {
    expect(res.status, await res.clone().text()).toBe(status)
    expect(await problemOf(res)).toEqual(problem)
  }

  const create = async (body: Record<string, unknown> = {}) =>
    json<DealView>(
      await call('POST', '/v1/deals', {
        title: `Угода ${++counter}`,
        pipelineId: main.id,
        ...body,
      }),
      201,
    )

  const card = async (id: string) => json<DealView>(await call('GET', `/v1/deals/${id}`))
  const patch = (id: string, body: unknown, who = admin) =>
    call('PATCH', `/v1/deals/${id}`, body, who)
  const act = (id: string, action: string, body: unknown = {}) =>
    call('POST', `/v1/deals/${id}/${action}`, body)

  const events = async (id: string) =>
    (
      await h.owner
        .selectFrom('webhook_event')
        .select(['type'])
        .where('entity_id', '=', id)
        .orderBy('occurred_at')
        .orderBy('id')
        .execute()
    ).map((e) => e.type)

  /** Поле сделки в истории: «было → стало» по порядку. */
  const history = async (id: string, field: string) =>
    (
      await h.owner
        .selectFrom('change_log')
        .select(['before', 'after'])
        .where('entity_id', '=', id)
        .where('field', '=', field)
        .orderBy('recorded_at')
        .execute()
    ).map((r) => [r.before, r.after])

  const nearNow = (iso: string | null) =>
    expect(Math.abs(Date.now() - Date.parse(iso ?? ''))).toBeLessThan(60_000)

  describe('«выиграть» и «проиграть»', () => {
    it('вчерашним числом — человек и ключ; дата в карточке и истории, событие одно, время смены этапа прежнее', async () => {
      for (const [action, field, type] of [
        ['win', 'wonAt', 'deal.won'],
        ['lose', 'lostAt', 'deal.lost'],
      ] as const) {
        const at = ago(1)
        const deal = await create()
        const closed = await json<DealView>(await act(deal.id, action, { [field]: at }))
        expect(closed).toMatchObject({ [field]: at, stageChangedAt: deal.stageChangedAt })
        expect(await history(deal.id, field)).toEqual([[null, at]])
        expect(await events(deal.id)).toEqual(['deal.created', type])

        const byKey = await create()
        // Дата с поясом хранится моментом: +02:00 — на два часа раньше по UTC.
        const res = await key.api('POST', `/v1/deals/${byKey.id}/${action}`, {
          body: { [field]: '2026-11-20T12:30:00+02:00' },
        })
        expect(await json(res)).toMatchObject({ [field]: '2026-11-20T10:30:00.000Z' })
      }
    })

    it('без даты — сейчас, как раньше; и запрос совсем без тела', async () => {
      const won = await create()
      nearNow((await json<DealView>(await act(won.id, 'win'))).wonAt)
      const lost = await create()
      nearNow((await json<DealView>(await key.api('POST', `/v1/deals/${lost.id}/lose`, {}))).lostAt)
    })

    it('уже закрытая: присланная дата меняется, без неё — прежняя; второй раз — deal.updated, а не итог', async () => {
      const [first, second] = [ago(3), ago(2)]
      const won = await create({ status: 'won', wonAt: first })
      expect(await json(await act(won.id, 'win'))).toMatchObject({ wonAt: first })
      expect(await json(await act(won.id, 'win', { wonAt: second }))).toMatchObject({
        wonAt: second,
      })
      expect(await events(won.id)).toEqual(['deal.created', 'deal.won', 'deal.updated'])

      const lost = await create({ status: 'lost', lostAt: first, lostReasonText: 'Дорого' })
      expect(await json(await act(lost.id, 'lose', { lostComment: 'Навесні' }))).toMatchObject({
        lostAt: first,
      })
      expect(await json(await act(lost.id, 'lose', { lostAt: second }))).toMatchObject({
        lostAt: second,
        lostReasonText: 'Дорого',
        lostComment: 'Навесні',
      })
      expect(await events(lost.id)).toEqual([
        'deal.created',
        'deal.lost',
        'deal.updated',
        'deal.updated',
      ])
    })

    it('дата раньше создания сделки — можно', async () => {
      const deal = await create()
      expect(await json(await act(deal.id, 'win', { wonAt: ago(400) }))).toMatchObject({
        status: 'won',
      })
    })

    it('будущее, null, без пояса и чужая дата — отказ, сделка открыта', async () => {
      const deal = await create()
      for (const [action, field] of [
        ['win', 'wonAt'],
        ['lose', 'lostAt'],
      ] as const) {
        await refused(
          await act(deal.id, action, { [field]: ago(-1) }),
          422,
          pathError('DEAL_DATE_IN_FUTURE', field),
        )
        for (const value of [null, '2026-11-20T12:30:00', '1700-01-01T00:00:00Z']) {
          await refused(
            await act(deal.id, action, { [field]: value }),
            400,
            pathError('INVALID_DEAL', field),
          )
        }
        const wrong = field === 'wonAt' ? 'lostAt' : 'wonAt'
        expect((await act(deal.id, action, { [wrong]: ago(1) })).status).toBe(400)
      }
      expect(await card(deal.id)).toMatchObject({ status: 'open', wonAt: null, lostAt: null })
    })
  })

  describe('правка', () => {
    // Дата — поле сделки: deal.updated (тикет crm-integrations-api/32; прежнее «без событий»
    // отменено 2026-12-24, 13.0.5).
    it('каждая дата — у своей сделки; история «было — стало», событие deal.updated; остальное как было', async () => {
      const was = ago(5)
      const at = ago(9)
      const open = await create({ createdAt: was })
      const won = await create({ status: 'won', wonAt: was })
      const lost = await create({ status: 'lost', lostAt: was })
      for (const [deal, field, sent] of [
        [open, 'createdAt', ['deal.created', 'deal.updated']],
        [won, 'createdAt', ['deal.created', 'deal.won', 'deal.updated']],
        [won, 'wonAt', ['deal.created', 'deal.won', 'deal.updated', 'deal.updated']],
        [lost, 'lostAt', ['deal.created', 'deal.lost', 'deal.updated']],
      ] as const) {
        const before = await card(deal.id)
        const after = await json<DealView>(await patch(deal.id, { [field]: at }))
        expect(after).toEqual({ ...before, [field]: at, updatedAt: after.updatedAt })
        expect((await history(deal.id, field)).at(-1)).toEqual([before[field], at])
        expect(await events(deal.id)).toEqual(sent)
      }
    })

    it('то же значение обратно — не правка: в истории пусто', async () => {
      const deal = await create()
      await json(await patch(deal.id, { createdAt: deal.createdAt, title: 'Інша назва' }))
      expect(await history(deal.id, 'createdAt')).toEqual([])
      // Микросекунды базы не срезаны.
      const stored = await h.owner
        .selectFrom('deal')
        .select('id')
        .where('id', '=', deal.id)
        .whereRef('created_at', '=', 'stage_changed_at')
        .execute()
      expect(stored).toHaveLength(1)
    })

    it('дата не того статуса, будущее, очистить — отказ, и остальное из запроса не записано', async () => {
      const open = await create()
      const won = await create({ status: 'won' })
      const lost = await create({ status: 'lost' })
      for (const [deal, field] of [
        [open, 'wonAt'],
        [open, 'lostAt'],
        [won, 'lostAt'],
        [lost, 'wonAt'],
      ] as const) {
        await refused(
          await patch(deal.id, { title: 'Не має записатися', [field]: ago(1) }),
          422,
          pathError('DEAL_DATE_STATUS_MISMATCH', field),
        )
        expect(await card(deal.id)).toEqual(deal)
      }
      for (const [deal, field] of [
        [open, 'createdAt'],
        [won, 'wonAt'],
        [lost, 'lostAt'],
      ] as const) {
        await refused(
          await patch(deal.id, { [field]: ago(-1) }),
          422,
          pathError('DEAL_DATE_IN_FUTURE', field),
        )
        await refused(
          await patch(deal.id, { [field]: null }),
          400,
          pathError('INVALID_DEAL', field),
        )
        expect(await card(deal.id)).toEqual(deal)
      }
    })

    it('права «сделки: изменять» нет — 403: правка, выигрыш, создание закрытой и задним числом; обычное создание — можно', async () => {
      const deal = await create({ status: 'won' })
      const open = await create()
      const denied = async (res: Response) => {
        expect(res.status).toBe(403)
        expect(await problemOf(res)).toMatchObject({ code: 'PERMISSION_DENIED' })
      }
      await denied(await patch(deal.id, { wonAt: ago(1) }, creator))
      await denied(await patch(deal.id, { createdAt: ago(1) }, creator))
      await denied(await call('POST', `/v1/deals/${open.id}/win`, { wonAt: ago(1) }, creator))
      const base = { title: 'Без права', pipelineId: main.id }
      for (const extra of [{ createdAt: ago(1) }, { status: 'won' }, { status: 'lost' }]) {
        await denied(await call('POST', '/v1/deals', { ...base, ...extra }, creator))
      }
      expect(await card(deal.id)).toEqual(deal)
      await json(await call('POST', '/v1/deals', base, creator), 201)
    })
  })

  describe('создание', () => {
    it('задним числом открытая: дата создания своя, вход на этап — сейчас', async () => {
      const at = ago(40)
      const deal = await create({ createdAt: at, status: 'open' })
      expect(deal).toMatchObject({ status: 'open', createdAt: at, wonAt: null, lostAt: null })
      nearNow(deal.stageChangedAt)
      expect(await events(deal.id)).toEqual(['deal.created'])
      expect(await history(deal.id, 'createdAt')).toEqual([])
    })

    it('сразу выигранная и проигранная: событие создания, затем итога; история итога', async () => {
      const [createdAt, closedAt] = [ago(10), ago(4)]
      const won = await create({ createdAt, status: 'won', wonAt: closedAt })
      expect(won).toMatchObject({ status: 'won', createdAt, wonAt: closedAt, lostAt: null })
      expect(await events(won.id)).toEqual(['deal.created', 'deal.won'])
      expect(await history(won.id, 'status')).toEqual([['open', 'won']])
      expect(await card(won.id)).toEqual(won)

      const lost = await create({
        createdAt,
        status: 'lost',
        lostAt: closedAt,
        lostReasonText: 'Переїхав',
        lostComment: 'Навесні',
      })
      expect(lost).toMatchObject({
        status: 'lost',
        createdAt,
        lostAt: closedAt,
        wonAt: null,
        lostReasonText: 'Переїхав',
        lostComment: 'Навесні',
      })
      expect(await events(lost.id)).toEqual(['deal.created', 'deal.lost'])
      nearNow((await create({ status: 'won' })).wonAt)

      const byKey = await key.api('POST', '/v1/deals', {
        body: { title: 'Ключ', pipelineId: main.id, status: 'won', wonAt: closedAt },
      })
      expect(await json(byKey, 201)).toMatchObject({ status: 'won', wonAt: closedAt })
    })

    it('правила выигрыша и обязательной причины — те же; отказ не оставляет сделки', async () => {
      const count = async () =>
        Number(
          (
            await h.owner
              .selectFrom('deal')
              .select((eb) => eb.fn.countAll().as('n'))
              .executeTakeFirstOrThrow()
          ).n,
        )
      const before = await count()
      const requirements: StageRequirements = {
        missingFields: async (_viewer, target) => ({
          fields: 'won' in target ? [{ code: 'contract', nameUk: 'Договір', nameRu: null }] : [],
          hiddenCount: 0,
        }),
      }
      const strict = createApp({ auth: h.auth, db: h.appDb, stageRequirements: requirements })
      const body = { title: 'Без договору', pipelineId: main.id, status: 'won' }
      const res = await admin.call(strict, 'POST', '/v1/deals', { project, body })
      expect(problemFields(await json(res, 422), 422)).toMatchObject({
        code: 'STAGE_REQUIREMENTS_MISSING',
        errors: requiredErrors('contract'),
      })

      await json(await call('PUT', '/project/settings', { lostReasonRequired: true }))
      await refused(
        await call('POST', '/v1/deals', { ...body, status: 'lost' }),
        422,
        pathError('LOST_REASON_REQUIRED', 'lostReasonId'),
      )
      await json(await call('PUT', '/project/settings', { lostReasonRequired: false }))
      expect(await count()).toBe(before)
    })

    it('дата или причина не того статуса, будущее, незнакомый статус — отказ', async () => {
      const post = (body: Record<string, unknown>) =>
        call('POST', '/v1/deals', { title: 'Ні', pipelineId: main.id, ...body })
      for (const [body, field] of [
        [{ wonAt: ago(1) }, 'wonAt'],
        [{ status: 'open', lostAt: ago(1) }, 'lostAt'],
        [{ status: 'won', lostAt: ago(1) }, 'lostAt'],
        [{ status: 'lost', wonAt: ago(1) }, 'wonAt'],
      ] as const) {
        await refused(await post(body), 422, pathError('DEAL_DATE_STATUS_MISMATCH', field))
      }
      for (const [body, field] of [
        [{ status: 'closed' }, 'status'],
        [{ status: null }, 'status'],
        [{ lostReasonText: 'Дорого' }, 'lostReasonText'],
        [{ status: 'won', lostComment: 'Навесні' }, 'lostComment'],
        [{ createdAt: null }, 'createdAt'],
      ] as const) {
        await refused(await post(body), 400, pathError('INVALID_DEAL', field))
      }
      await refused(
        await post({ createdAt: ago(-1) }),
        422,
        pathError('DEAL_DATE_IN_FUTURE', 'createdAt'),
      )
    })
  })

  describe('списки, итоги и дни на этапах', () => {
    const list = async (query: Record<string, string>) =>
      json<DealsPage>(await call('GET', `/v1/deals?${new URLSearchParams(query)}`))
    const idsOf = async (query: Record<string, string>) =>
      (await list(query)).data.map((deal) => deal.id)

    it('порядок списка, фильтр по дате выигрыша, число и итог за период берут новую дату', async () => {
      const pipeline = await createPipeline()
      const make = (days: number, amount: number) =>
        create({
          pipelineId: pipeline.id,
          amount,
          currency: 'UAH',
          createdAt: ago(days),
          status: 'won',
          wonAt: ago(days),
        })
      const [a, b, c] = [await make(1, 100), await make(2, 200), await make(3, 400)]
      const period = {
        pipeline: pipeline.id,
        status: 'won',
        filter: JSON.stringify({
          and: [
            { field: 'wonAt', op: 'gte', value: ago(5) },
            { field: 'wonAt', op: 'lt', value: ago(0) },
          ],
        }),
      }
      const byWon = { ...period, sort: 'wonAt:desc' }
      const byCreated = { ...period, sort: 'createdAt:desc' }
      const total = async (path: string) =>
        json<DealTotals>(await call('GET', `/v1/deals/${path}?${new URLSearchParams(period)}`))
      expect(await idsOf(byWon)).toEqual([a.id, b.id, c.id])
      expect(await idsOf(byCreated)).toEqual([a.id, b.id, c.id])
      expect(await total('totals')).toMatchObject({ count: 3, sums: { UAH: 700 } })

      // Дата выигрыша «a» — раньше периода, «c» — самая новая; дата создания «b» — самая старая.
      await json(await patch(a.id, { wonAt: ago(30) }))
      await json(await patch(c.id, { wonAt: ago(0.5) }))
      await json(await patch(b.id, { createdAt: ago(50) }))
      expect(await idsOf(byWon)).toEqual([c.id, b.id])
      expect(await idsOf(byCreated)).toEqual([c.id, b.id])
      expect(await total('totals')).toMatchObject({ count: 2, sums: { UAH: 600 } })
      expect(await total('count')).toMatchObject({ count: 2 })
    })

    it('листание по дате создания: дату меняют между страницами — остальные строки ровно по разу', async () => {
      const pipeline = await createPipeline()
      const same = ago(20)
      const ids: string[] = []
      // Равные даты в середине: порядок среди них — по id.
      for (const createdAt of [ago(10), ago(11), same, same, same, ago(21), ago(22)]) {
        ids.push((await create({ pipelineId: pipeline.id, createdAt })).id)
      }
      for (const moved of [ago(1), ago(20.5), ago(90)]) {
        const query = { pipeline: pipeline.id, sort: 'createdAt:desc', limit: '3' }
        const first = await list(query)
        const seen = first.data.map((deal) => deal.id)
        // Последняя строка страницы — та, на которой стоит курсор.
        const last = first.data.at(-1)?.id ?? ''
        const back = (await card(last)).createdAt
        await json(await patch(last, { createdAt: moved }))
        let cursor = first.next_cursor
        while (cursor) {
          const page = await list({ ...query, cursor })
          seen.push(...page.data.map((deal) => deal.id))
          cursor = page.next_cursor
        }
        const others = seen.filter((id) => id !== last)
        expect([...others].sort(), moved).toEqual(ids.filter((id) => id !== last).sort())
        await json(await patch(last, { createdAt: back }))
      }
    })

    it('дни на этапах правка даты закрытия не меняет; возврат в открытые и новый выигрыш — новый отсчёт', async () => {
      const deal = await create()
      const enter = (days: number) =>
        h.owner
          .updateTable('deal_stage_entry')
          .set({ entered_at: ago(days) })
          .where('deal_id', '=', deal.id)
          .execute()
      const days = async () =>
        (await json<StageDays[]>(await call('GET', `/v1/deals/${deal.id}/stage-entries`)))[0]?.days
      await enter(20.5)
      await json(await act(deal.id, 'win', { wonAt: ago(10) }))
      expect(await days()).toBe(10)
      await json(await patch(deal.id, { wonAt: ago(15) }))
      await json(await patch(deal.id, { wonAt: ago(2) }))
      expect(await days()).toBe(10)
      await json(await patch(deal.id, { createdAt: ago(100) }))
      expect(await days()).toBe(10)

      await json(await act(deal.id, 'reopen'))
      expect(await days()).toBe(20)
      await json(await act(deal.id, 'lose', { lostAt: ago(5) }))
      await json(await patch(deal.id, { lostAt: ago(8) }))
      expect(await days()).toBe(15)
    })

    it('дату после правок записал Pipedrive, мимо истории правок, — дни считаются до неё', async () => {
      const deal = await create()
      await h.owner
        .updateTable('deal_stage_entry')
        .set({ entered_at: ago(20.5) })
        .where('deal_id', '=', deal.id)
        .execute()
      const days = async () =>
        (await json<StageDays[]>(await call('GET', `/v1/deals/${deal.id}/stage-entries`)))[0]?.days
      await json(await act(deal.id, 'win', { wonAt: ago(10) }))
      await json(await patch(deal.id, { wonAt: ago(15) }))
      expect(await days()).toBe(10)
      await h.owner
        .updateTable('deal')
        .set({ won_at: ago(1) })
        .where('id', '=', deal.id)
        .execute()
      expect(await days()).toBe(19)
      // Проект снова рабочий, дату правят дальше: отсчёт — от даты Pipedrive, не от прежних правок.
      await json(await patch(deal.id, { wonAt: ago(4) }))
      expect(await days()).toBe(19)
    })
  })

  it('слияние и его откат: правленые даты у обеих сделок те же', async () => {
    const survivor = await create({ createdAt: ago(30), status: 'won', wonAt: ago(9) })
    const merged = await create({ createdAt: ago(40), status: 'lost', lostAt: ago(8) })
    await json(await patch(survivor.id, { wonAt: ago(7), createdAt: ago(33) }))
    await json(await patch(merged.id, { lostAt: ago(6), createdAt: ago(44) }))
    const datesOf = async (id: string) => {
      const { createdAt, wonAt, lostAt, status } = await card(id)
      return { createdAt, wonAt, lostAt, status }
    }
    const before = [await datesOf(survivor.id), await datesOf(merged.id)]
    const { merge } = await json<DealMergeResult>(
      await call('POST', `/v1/deals/${survivor.id}/merge`, { merge_deal_id: merged.id }),
    )
    expect(await datesOf(survivor.id)).toEqual(before[0])
    await json(await call('POST', `/v1/merges/${merge.id}/undo`))
    expect([await datesOf(survivor.id), await datesOf(merged.id)]).toEqual(before)
  })
})
