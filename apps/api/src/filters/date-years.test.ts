import { fullPermissions } from '@alpi/shared'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { toDeal } from '../pipedrive-sync/deals.ts'
import { toTask } from '../pipedrive-sync/tasks.ts'
import { type ApiHarness, type SignedInUser, startApiHarness } from '../testing/api-harness.ts'
import { createApiKey, createRole, type KeyClient } from '../testing/api-key.ts'
import { problemOf } from '../testing/problem.ts'

// Границы года дат записей (тикет crm-pipedrive-look/87): 0026 и 20265 — отказ сессии и ключу
// API, при создании и правке; уже записанная такая дата читается и другой правке не мешает.
// Условия фильтров — bad-dates.test.ts. Названия выдуманные.

const TYPOS = ['0026-04-15', '1799-12-31', '3000-01-01', '20265-04-15']
const EDGES = ['1800-01-01', '1931-07-04', '2999-12-31']
const OLD = '0026-04-15'

describe('год даты вне границ', () => {
  let h: ApiHarness
  let admin: SignedInUser
  let key: KeyClient
  let project: string
  let pipeline: string
  let taskType: string

  type Method = 'GET' | 'POST' | 'PUT' | 'PATCH'
  const contact = { firstName: 'Ірина', lastName: 'Вигадана' }
  const bySession = (method: Method, path: string, body?: unknown) =>
    admin.api(method, path, { project, body })
  const byKey = (method: Method, path: string, body?: unknown) => key.api(method, path, { body })

  async function created(path: string, body: unknown): Promise<string> {
    const res = await bySession('POST', path, body)
    const text = await res.text()
    expect(res.status, text).toBe(201)
    return (JSON.parse(text) as { id: string }).id
  }
  const newDeal = () => created('/v1/deals', { title: 'Угода', pipelineId: pipeline, contact })
  const newTask = (startDate = '2026-12-10') =>
    created('/v1/tasks', { subject: 'Дзвінок', typeId: taskType, startDate })

  beforeAll(async () => {
    h = await startApiHarness('alpi_test_date_years')
    admin = await h.signIn('owner')
    project = (await h.createProject(admin, 'Роки')).id
    key = await createApiKey(h, admin, project, await createRole(h, project, fullPermissions()))
    pipeline = await created('/v1/pipelines', { code: 'main', name: 'Воронка' })
    await created(`/v1/pipelines/${pipeline}/stages`, { name: 'Новий лід' })
    const group = await created('/v1/field-groups', { entity: 'deal', nameUk: 'Група' })
    for (const [code, type] of [
      ['due', 'date'],
      ['period', 'date_range'],
      ['places', 'number'],
    ]) {
      await created('/v1/fields', { groupId: group, nameUk: code, code, type })
    }
    taskType = await created('/v1/task-types', { name: 'Дзвінок клієнту' })
  })

  afterAll(async () => {
    await h?.stop()
  })

  it.each([
    ['сессия', () => bySession],
    ['ключ API', () => byKey],
  ])('%s: дата закрытия, свои поля и дата задачи — отказ; крайние годы приняты', async (_, by) => {
    const send = by()
    const deal = await newDeal()
    const task = await newTask()
    const ownerId = admin.id
    for (const day of TYPOS) {
      const closing = [
        await send('PATCH', `/v1/deals/${deal}`, { expectedCloseDate: day }),
        await send('POST', '/v1/deals', {
          title: 'Угода',
          pipelineId: pipeline,
          ownerId,
          contact,
          expectedCloseDate: day,
        }),
      ]
      for (const res of closing) {
        expect(res.status, day).toBe(400)
        expect(await problemOf(res)).toMatchObject({
          code: 'INVALID_DEAL',
          details: { path: 'expectedCloseDate' },
        })
      }
      for (const custom of [
        { due: day },
        { period: { from: day, to: day } },
        { period: { from: EDGES[0], to: day } },
      ]) {
        const res = await send('PATCH', `/v1/deals/${deal}`, { custom })
        expect(res.status, JSON.stringify(custom)).toBe(422)
        expect(await problemOf(res)).toMatchObject({
          code: 'CUSTOM_FIELD_INVALID',
          // Начало раньше конца проверяется после года.
          details: { reason: 'year' },
        })
      }
      for (const res of [
        await send('POST', '/v1/tasks', {
          subject: 'Дзвінок',
          typeId: taskType,
          ownerId,
          startDate: day,
        }),
        await send('PATCH', `/v1/tasks/${task}`, { startDate: day }),
        await send('PATCH', `/v1/tasks/${task}`, { endDate: day }),
      ]) {
        expect(res.status, day).toBe(400)
        expect(await problemOf(res)).toMatchObject({ code: 'INVALID_TASK' })
      }
    }
    for (const day of EDGES) {
      const body = { expectedCloseDate: day, custom: { due: day, period: { from: day, to: day } } }
      const res = await send('PATCH', `/v1/deals/${deal}`, body)
      expect(res.status, day).toBe(200)
      expect(await res.json()).toMatchObject(body)
      expect((await send('PATCH', `/v1/tasks/${task}`, { startDate: day })).status, day).toBe(200)
    }
  })

  it.each([
    ['сессия', () => bySession],
    ['ключ API', () => byKey],
  ])(
    '%s: день, которого нет, в начале задачи — 400, с концом и без; задача прежняя',
    async (_, by) => {
      const send = by()
      const task = await newTask('2026-12-10')
      for (const startDate of ['2026-13-01', '2026-02-30', '0000-01-01']) {
        for (const body of [
          { startDate },
          { startDate, endDate: '2026-12-11' },
          { startDate, endDate: startDate },
        ]) {
          const res = await send('PATCH', `/v1/tasks/${task}`, body)
          expect(res.status, JSON.stringify(body)).toBe(400)
          expect(await problemOf(res)).toMatchObject({
            code: 'INVALID_TASK',
            details: { path: 'startDate' },
          })
        }
        const created = await send('POST', '/v1/tasks', {
          subject: 'Дзвінок',
          typeId: taskType,
          ownerId: admin.id,
          startDate,
        })
        expect(created.status, startDate).toBe(400)
      }
      const end = await send('PATCH', `/v1/tasks/${task}`, { endDate: '2026-13-01' })
      expect(end.status).toBe(400)
      expect(await problemOf(end)).toMatchObject({ details: { path: 'endDate' } })
      const kept = await bySession('GET', `/v1/tasks/${task}`)
      expect(await kept.json()).toMatchObject({ startDate: '2026-12-10', endDate: '2026-12-10' })
    },
  )

  it('старая сделка с годом 0026 читается; та же дата правке не мешает, другая — отказ', async () => {
    const deal = await newDeal()
    const custom = { due: OLD, period: { from: OLD, to: '2026-01-01' } }
    await h.owner
      .updateTable('deal')
      .set({ expected_close_date: OLD, custom: JSON.stringify(custom) })
      .where('id', '=', deal)
      .execute()
    const read = await byKey('GET', `/v1/deals/${deal}`)
    expect(await read.json()).toMatchObject({ expectedCloseDate: OLD, custom })
    for (const [send, method] of [
      [bySession, 'PUT'],
      [byKey, 'PATCH'],
    ] as const) {
      const title = `Нова назва ${method}`
      expect((await send(method, `/v1/deals/${deal}`, { title })).status).toBe(200)
      const same = await send(method, `/v1/deals/${deal}`, {
        title,
        expectedCloseDate: OLD,
        custom: { ...custom, places: 3 },
      })
      expect(same.status).toBe(200)
      expect(await same.json()).toMatchObject({ title, expectedCloseDate: OLD, custom })
      const other = await send(method, `/v1/deals/${deal}`, {
        title: 'Не збережеться',
        expectedCloseDate: '0026-04-16',
      })
      expect(other.status).toBe(400)
      expect(await problemOf(other)).toMatchObject({ details: { path: 'expectedCloseDate' } })
    }
    const kept = await bySession('GET', `/v1/deals/${deal}`)
    expect(await kept.json()).toMatchObject({ title: 'Нова назва PATCH', expectedCloseDate: OLD })
    const cleared = await bySession('PUT', `/v1/deals/${deal}`, { expectedCloseDate: null })
    expect(cleared.status).toBe(200)
    // Снятую дату вернуть уже нельзя: для записи она новая.
    const back = await bySession('PUT', `/v1/deals/${deal}`, { expectedCloseDate: OLD })
    expect(back.status).toBe(400)
  })

  it('старая задача с годом 0026: другое поле и новая дата сохраняются, другой такой год — нет', async () => {
    const task = await newTask()
    await h.owner
      .updateTable('task')
      .set({ start_date: OLD, end_date: OLD })
      .where('id', '=', task)
      .execute()
    const patch = (body: object) => bySession('PATCH', `/v1/tasks/${task}`, body)
    const note = await patch({ note: 'Нотатка', startDate: OLD, endDate: OLD })
    expect(note.status).toBe(200)
    expect(await note.json()).toMatchObject({ note: 'Нотатка', startDate: OLD, endDate: OLD })
    expect((await patch({ startDate: '0026-04-16' })).status).toBe(400)
    expect((await patch({ endDate: '0026-04-16' })).status).toBe(400)
    const moved = await patch({ startDate: '2026-04-15' })
    expect(moved.status).toBe(200)
    expect(await moved.json()).toMatchObject({ startDate: '2026-04-15', endDate: '2026-04-15' })
  })

  it('Pipedrive: год вне границ не пишется в запись, исходное значение — в pipedrive_unmapped', () => {
    const times = { add_time: '2026-01-01T00:00:00Z', update_time: '2026-01-02T00:00:00Z' }
    const deal = (expected_close_date: string) =>
      toDeal({
        id: 1,
        title: 'Угода',
        value: 0,
        currency: 'UAH',
        status: 'open',
        pipeline_id: 1,
        stage_id: 1,
        owner_id: null,
        creator_user_id: null,
        person_id: null,
        org_id: null,
        expected_close_date,
        ...times,
      })
    const task = (due_date: string) =>
      toTask({ id: 1, subject: 'Дзвінок', type: 'call', done: false, due_date, ...times })
    expect(deal(OLD)).toMatchObject({
      expectedCloseDate: null,
      unmapped: { expected_close_date: OLD },
    })
    expect(task(OLD)).toMatchObject({ dueDate: null, unmapped: { due_date: OLD } })
    expect(deal('1931-07-04')).toMatchObject({ expectedCloseDate: '1931-07-04', unmapped: {} })
    expect(task('1931-07-04')).toMatchObject({ dueDate: '1931-07-04', unmapped: {} })
  })
})
