import { describe, expect, it } from 'vitest'
import { createTaskCalendarApi } from './calendar/calendar-api.ts'
import { createTasksScreenApi, screenQueryParams } from './tasks-screen-api.ts'

// Строка запроса экрана «Задачі»: как «Показати виконані» складывается с сохранённым фильтром
// и с периодом. Без `done` API отдаёт все задачи, и с `filter_id`, и без него; явный `done`
// применяет всегда (решение владельца 2026-12-05, .scratch/crm-filters/spec.md, «API»), поэтому
// умолчание держит экран: `done` в строке запроса всегда, без галочки — `done=false` (тикеты
// crm-filters/35, 39). Условие по `done` в выбранном фильтре — `done=all`, выдачу решает фильтр.

const FILTER = '00000000-0000-4000-9700-000000000001'
const params = (query: Parameters<typeof screenQueryParams>[0]) =>
  Object.fromEntries(screenQueryParams(query))

describe('screenQueryParams: done, filter_id и период', () => {
  it('без сохранённого фильтра: без галочки — только открытые, с галочкой — все', () => {
    expect(params({ types: [], withDone: false })).toEqual({ done: 'false' })
    expect(params({ types: [], withDone: true })).toEqual({ done: 'all' })
  })

  it('с filter_id без галочки — только открытые (`done=false`); с галочкой — `done=all`', () => {
    expect(params({ types: [], withDone: false, filterId: FILTER })).toEqual({
      done: 'false',
      filter_id: FILTER,
    })
    expect(params({ types: [], withDone: true, filterId: FILTER })).toEqual({
      done: 'all',
      filter_id: FILTER,
    })
  })

  it('фильтр с условием по `done` — `done=all` и без галочки, и с ней: выдачу решает фильтр', () => {
    for (const withDone of [false, true]) {
      expect(params({ types: [], withDone, filterId: FILTER, doneByFilter: true })).toEqual({
        done: 'all',
        filter_id: FILTER,
      })
    }
    const done = { and: [{ field: 'done', op: 'eq' as const, value: true }] }
    expect(params({ types: [], withDone: false, filter: done, doneByFilter: true })).toEqual({
      done: 'all',
      filter: JSON.stringify(done),
    })
  })

  it('период и условия меню идут вместе с filter_id; `done` от них не зависит', () => {
    const filter = { and: [{ field: 'owner', op: 'eq' as const, value: 'me' }] }
    expect(
      params({ types: [], withDone: false, period: 'today', filterId: FILTER, filter }),
    ).toEqual({
      period: 'today',
      done: 'false',
      filter_id: FILTER,
      filter: JSON.stringify(filter),
    })
    expect(params({ types: [], withDone: false, period: 'today', filter })).toEqual({
      period: 'today',
      done: 'false',
      filter: JSON.stringify(filter),
    })
  })
})

describe('список экрана: названия связей вместе с задачами (тикет crm-build/24)', () => {
  it('страниц столько, сколько нужно задачам; каждая — с include=names, других запросов нет', async () => {
    const asked: URL[] = []
    const row = { id: 'task', names: { deal: 'Угода', organization: null, contacts: [] } }
    const api = createTasksScreenApi(async (input) => {
      const url = new URL(String(input), 'http://localhost')
      asked.push(url)
      return Response.json({
        data: Array.from({ length: 200 }, () => row),
        next_cursor: asked.length < 3 ? `c${asked.length}` : null,
      })
    })
    const page = await api.list('project-1', { types: [], withDone: false })
    expect(page.tasks).toHaveLength(600)
    expect(page.tasks[0]?.names.deal).toBe('Угода')
    expect(asked.map((url) => url.pathname)).toEqual(Array(3).fill('/api/v1/tasks'))
    expect(asked.map((url) => url.searchParams.get('include'))).toEqual(Array(3).fill('names'))
  })

  it('календарь названий не просит: ни на первой странице, ни на следующих', async () => {
    const asked: URL[] = []
    const api = createTaskCalendarApi(async (input) => {
      asked.push(new URL(String(input), 'http://localhost'))
      return Response.json({ data: [{ id: 'task' }], next_cursor: asked.length < 2 ? 'c1' : null })
    })
    const query = { types: [], withDone: false, from: '2026-12-01', to: '2026-12-31' }
    expect((await api.list('project-1', query)).tasks).toHaveLength(2)
    expect(asked.map((url) => url.searchParams.get('from'))).toEqual(['2026-12-01', '2026-12-01'])
    expect(asked.map((url) => url.searchParams.get('include'))).toEqual([null, null])
  })
})
