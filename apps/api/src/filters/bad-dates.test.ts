import { fullPermissions } from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { archiveDeals } from '../deals/bulk.ts'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { problemOf } from '../testing/problem.ts'

// Даты, которых нет в календаре, и пояса, которых не примет PostgreSQL (тикет
// crm-integrations-api/28): отказ 4xx с путём, а не ошибка базы (500). Условия фильтров — при
// применении, счётчике, сохранении и в уже сохранённом фильтре; даты в полях записей. Названия
// выдуманные.

const BAD = [
  '2026-02-30T00:00:00Z',
  '2026-02-29T00:00:00Z',
  '2026-04-31T10:00:00+02:00',
  '2026-11-01T00:00:00+23:00',
  '2026-11-01T00:00:00-16:00',
  // Год вне границ (тикет crm-pipedrive-look/87).
  '0026-04-15T00:00:00Z',
  '9999-12-31T23:59:59Z',
]
/** Крайние значения, которые фильтр принимает. */
const GOOD = [
  '2028-02-29T00:00:00Z',
  '2026-11-01T00:00:00+15:59',
  '2026-11-01T00:00:00-15:59',
  '2026-10-31T24:00:00Z',
  '1800-01-01T00:00:00+14:00',
  '2999-12-31T23:59:59.999999-12:00',
]

describe('неверные даты', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let project: string
  let stage: string
  let deal: string
  let pipeline: string
  let option: string
  let taskType: string

  const send = (method: 'GET' | 'POST' | 'PUT' | 'PATCH', path: string, body?: unknown) =>
    admin.api(method, path, { project, body })

  async function created(path: string, body: unknown): Promise<string> {
    const res = await send('POST', path, body)
    const text = await res.text()
    expect(res.status, text).toBe(201)
    return (JSON.parse(text) as { id: string }).id
  }

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_bad_dates')
    admin = await h.signIn('owner')
    project = (await h.createProject(admin, 'Дати')).id
    pipeline = await created('/v1/pipelines', { code: 'main', name: 'Воронка' })
    stage = await created(`/v1/pipelines/${pipeline}/stages`, { name: 'Новий лід' })
    const group = await created('/v1/field-groups', { entity: 'deal', nameUk: 'Група' })
    for (const [code, type] of [
      ['due', 'date'],
      ['period', 'date_range'],
      ['cost', 'money'],
      ['places', 'number'],
    ]) {
      await created('/v1/fields', { groupId: group, nameUk: code, code, type })
    }
    const tags = { groupId: group, nameUk: 'tags', code: 'tags', type: 'multi_option' }
    const res = await send('POST', '/v1/fields', { ...tags, options: [{ nameUk: 'Перший' }] })
    option = ((await res.json()) as { options: { id: string }[] }).options[0]?.id ?? ''
    taskType = await created('/v1/task-types', { name: 'Дзвінок клієнту' })
    deal = await created('/v1/deals', {
      title: 'Угода',
      pipelineId: pipeline,
      contact: { firstName: 'Ірина', lastName: 'Вигадана' },
    })
  })

  afterAll(async () => {
    await h?.stop()
  })

  const later = (value: string) => ({ and: [{ field: 'createdAt', op: 'gt', value }] })
  const query = (filter: object) => encodeURIComponent(JSON.stringify(filter))

  it.each([
    '/v1/deals',
    '/v1/deals/count',
    '/v1/contacts/list',
    '/v1/contacts/count',
    '/v1/organizations/list',
    '/v1/organizations/count',
    '/v1/tasks',
  ])('%s: такой момент в условии — 400 с путём, существующий — 200', async (path) => {
    for (const value of BAD) {
      const res = await send('GET', `${path}?filter=${query(later(value))}`)
      expect(res.status, value).toBe(400)
      expect(await problemOf(res)).toMatchObject({ details: { path: 'filter.and.0.value' } })
    }
    for (const value of GOOD) {
      expect((await send('GET', `${path}?filter=${query(later(value))}`)).status, value).toBe(200)
    }
  })

  it('свои поля «дата» и «период»: день вне календаря — 400, существующий — 200', async () => {
    for (const [field, op] of [
      ['custom.due', 'gte'],
      ['custom.period.start', 'gte'],
      ['custom.period', 'includes'],
    ]) {
      const status = async (value: string) => {
        const filter = query({ and: [{ field, op, value }] })
        return (await send('GET', `/v1/deals?filter=${filter}`)).status
      }
      expect(await status('0000-01-01'), field).toBe(400)
      expect(await status('2026-02-30'), field).toBe(400)
      expect(await status('0026-04-15'), field).toBe(400)
      expect(await status('1800-01-01'), field).toBe(200)
    }
  })

  it('«увійшов на етап»: момент входа — по тому же правилу', async () => {
    const entered = (at: string) => ({
      and: [{ field: 'stageEntered', op: 'gt', value: { stage, at } }],
    })
    for (const at of BAD) {
      const res = await send('GET', `/v1/deals?filter=${query(entered(at))}`)
      expect(res.status, at).toBe(400)
      expect(await problemOf(res)).toMatchObject({ details: { path: 'filter.and.0.value.at' } })
    }
    for (const at of GOOD) {
      expect((await send('GET', `/v1/deals?filter=${query(entered(at))}`)).status, at).toBe(200)
    }
  })

  it('сохранение: создание и правка фильтра — 400 с путём условия', async () => {
    const body = { type: 'deals', visibility: 'personal', name: 'Дати' }
    const id = await created('/v1/filters', { ...body, conditions: later(GOOD[0] ?? '') })
    for (const value of BAD) {
      for (const res of [
        await send('POST', '/v1/filters', { ...body, conditions: later(value) }),
        await send('PATCH', `/v1/filters/${id}`, { conditions: later(value) }),
      ]) {
        expect(res.status, value).toBe(400)
        expect(await problemOf(res)).toMatchObject({
          code: 'INVALID_FILTER',
          details: { path: 'conditions.and.0.value' },
        })
      }
    }
  })

  it('массовая операция по условиям: проверка запуска называет условие', async () => {
    const problem = (value: string) =>
      archiveDeals.validate?.({
        params: {},
        filter: later(value),
        db: h.appDb,
        projectId: '',
        permissions: fullPermissions(),
      })
    for (const value of BAD) expect(await problem(value), value).toContain('.and.0.value')
    for (const value of GOOD) expect(await problem(value), value).toBeNull()
  })

  describe('фильтр, сохранённый до проверки', () => {
    const LISTS = [
      ['deals', '/v1/deals'],
      ['deals', '/v1/deals/count'],
      ['contacts', '/v1/contacts'],
      ['contacts', '/v1/contacts/list'],
      ['organizations', '/v1/organizations/list'],
      ['tasks', '/v1/tasks'],
    ] as const

    async function stored(entity: (typeof LISTS)[number][0], filter: object): Promise<string> {
      const { id } = await h.owner
        .insertInto('saved_filter')
        .values({
          project_id: project,
          entity,
          name: `Старий ${entity}`,
          visibility: 'personal',
          team_id: null,
          owner_id: admin.id,
          filter: JSON.stringify(filter),
        })
        .returning('id')
        .executeTakeFirstOrThrow()
      return id
    }

    it.each(LISTS)('%s, %s: отказ 400 с путём условия', async (entity, path) => {
      const id = await stored(entity, {
        and: [...later(GOOD[0] ?? '').and, ...later(BAD[0] ?? '').and],
      })
      const res = await send('GET', `${path}?filter_id=${id}`)
      expect(res.status).toBe(400)
      expect(await problemOf(res)).toMatchObject({ details: { path: 'filter_id.and.1.value' } })
    })

    it('условие по недоступному полю убрано — номера сдвинуты, путь только filter_id', async () => {
      const id = await stored('deals', {
        and: [{ field: 'custom.nemaie_polia', op: 'not_empty' }, ...later(BAD[0] ?? '').and],
      })
      const res = await send('GET', `/v1/deals?filter_id=${id}`)
      expect(res.status).toBe(400)
      expect(await problemOf(res)).toMatchObject({ details: { path: 'filter_id' } })
    })

    it('список фильтров и сам фильтр читаются, исправленный фильтр применяется', async () => {
      const id = await stored('deals', later(BAD[3] ?? ''))
      const list = await send('GET', '/v1/filters?type=deals')
      expect(list.status).toBe(200)
      expect(((await list.json()) as { id: string }[]).map((f) => f.id)).toContain(id)
      const one = await send('GET', `/v1/filters/${id}`)
      expect(one.status).toBe(200)
      expect(await one.json()).toMatchObject({ conditions: later(BAD[3] ?? '') })
      // Название меняется и без правки условий.
      expect((await send('PATCH', `/v1/filters/${id}`, { name: 'Нова назва' })).status).toBe(200)
      const fixed = await send('PATCH', `/v1/filters/${id}`, { conditions: later(GOOD[0] ?? '') })
      expect(fixed.status).toBe(200)
      expect((await send('GET', `/v1/deals?filter_id=${id}`)).status).toBe(200)
    })
  })

  it('ожидаемая дата закрытия: год 0000 и 30 февраля — 400, год 1800 и null — приняты', async () => {
    for (const method of ['PUT', 'PATCH'] as const) {
      const statuses: number[] = []
      for (const expectedCloseDate of [
        '0000-01-01',
        '0000-02-29',
        '2026-02-30',
        '1800-01-01',
        null,
      ]) {
        statuses.push((await send(method, `/v1/deals/${deal}`, { expectedCloseDate })).status)
      }
      expect(statuses, method).toEqual([400, 400, 400, 200, 200])
    }
  })

  it('свои поля «дата» и «период»: год 0000 — 422 format, год 1800 — принят', async () => {
    const save = (custom: object) => send('PATCH', `/v1/deals/${deal}`, { custom })
    for (const custom of [
      { due: '0000-01-01' },
      { due: '2026-02-30' },
      { period: { from: '0000-01-01', to: '2026-01-01' } },
      { period: { from: '0000-01-01', to: '0000-01-02' } },
    ]) {
      const res = await save(custom)
      expect(res.status, JSON.stringify(custom)).toBe(422)
      expect(await problemOf(res)).toMatchObject({
        code: 'CUSTOM_FIELD_INVALID',
        details: { reason: 'format' },
      })
    }
    const good = { due: '1800-01-01', period: { from: '1800-01-01', to: '2028-02-29' } }
    const res = await save(good)
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ custom: good })
  })

  it('старое значение с годом 0000: неизменённое не мешает другой правке, новое — 422', async () => {
    const old = { due: '0000-01-01', period: { from: '0000-01-01', to: '2026-01-01' } }
    await h.owner
      .updateTable('deal')
      .set({ custom: JSON.stringify(old) })
      .where('id', '=', deal)
      .execute()
    const cost = { amount: 5, currency: 'UAH' }
    // Ключи периода — в другом порядке: значение то же.
    const same = { due: old.due, period: { to: old.period.to, from: old.period.from } }
    const res = await send('PATCH', `/v1/deals/${deal}`, { custom: { ...same, cost } })
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ custom: { ...old, cost } })
    for (const custom of [
      { due: '0000-01-02' },
      { period: { from: '0000-01-01', to: '2026-01-02' } },
      // Прежнее значение другого поля — не прежнее значение этого.
      { due: old.period.from.replace('01-01', '03-01') },
    ]) {
      const bad = await send('PATCH', `/v1/deals/${deal}`, { custom })
      expect(bad.status, JSON.stringify(custom)).toBe(422)
    }
    expect((await send('PATCH', `/v1/deals/${deal}`, { custom: { due: null } })).status).toBe(200)
  })

  it('число вне диапазона (1e999) в своём поле — 422 type: и в пустом, и в заполненном', async () => {
    // JSON.parse читает 1e999 как Infinity; JSON.stringify такое число не запишет.
    const { rawJSON } = JSON as unknown as { rawJSON(text: string): unknown }
    const huge = rawJSON('1e999')
    const BAD_VALUES = [
      { places: huge },
      { places: rawJSON('-1e999') },
      { due: huge },
      { cost: { amount: huge, currency: 'UAH' } },
      { period: { from: huge, to: '2026-01-01' } },
      { tags: [huge] },
      { tags: [option, huge] },
    ]
    const title = 'Число'
    const contact = { firstName: 'Ірина', lastName: 'Вигадана' }
    const good = {
      places: 5,
      due: '2026-01-01',
      cost: { amount: 5, currency: 'UAH' },
      period: { from: '2025-01-01', to: '2026-01-01' },
      tags: [option],
    }
    const empty = await created('/v1/deals', { title, pipelineId: pipeline, contact })
    const full = await created('/v1/deals', { title, pipelineId: pipeline, contact, custom: good })
    for (const custom of BAD_VALUES) {
      for (const res of [
        await send('PATCH', `/v1/deals/${empty}`, { custom }),
        await send('PATCH', `/v1/deals/${full}`, { custom }),
        await send('POST', '/v1/deals', { title, pipelineId: pipeline, contact, custom }),
      ]) {
        expect(res.status, JSON.stringify(custom)).toBe(422)
        expect(await problemOf(res)).toMatchObject({
          code: 'CUSTOM_FIELD_INVALID',
          details: { field: Object.keys(custom)[0] },
        })
      }
    }
    expect(await (await send('GET', `/v1/deals/${full}`)).json()).toMatchObject({ custom: good })
    // Пустое в пустом поле — по-прежнему не ошибка.
    expect((await send('PATCH', `/v1/deals/${empty}`, { custom: { places: null } })).status).toBe(
      200,
    )
  })

  it('задача: год 0000 в датах — 400', async () => {
    const task = (startDate: string) =>
      send('POST', '/v1/tasks', { subject: 'Дзвінок', typeId: taskType, startDate })
    expect((await task('0000-01-01')).status).toBe(400)
    expect((await task('2026-02-30')).status).toBe(400)
    expect((await task('2026-12-10')).status).toBe(201)
  })

  it('своё поле «деньги»: меньше копейки — 422 precision, прежняя сумма цела', async () => {
    const save = (amount: number) =>
      send('PATCH', `/v1/deals/${deal}`, { custom: { cost: { amount, currency: 'UAH' } } })
    expect((await save(0.01)).status).toBe(200)
    for (const amount of [0.000000001, 0.001, 0.0049999]) {
      const res = await save(amount)
      expect(res.status, String(amount)).toBe(422)
      expect(await problemOf(res)).toMatchObject({
        code: 'CUSTOM_FIELD_INVALID',
        details: { field: 'cost', reason: 'precision' },
      })
    }
    const kept = await send('GET', `/v1/deals/${deal}`)
    expect(await kept.json()).toMatchObject({ custom: { cost: { amount: 0.01, currency: 'UAH' } } })
    expect((await save(0)).status).toBe(200)
  })
})
