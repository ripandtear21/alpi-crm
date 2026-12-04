import { describe, expect, it } from 'vitest'
import { screenQueryParams } from './tasks-screen-api.ts'

// Строка запроса экрана «Задачі»: как «Показати виконані» складывается с сохранённым фильтром
// (решение владельца 2026-12-04, .scratch/crm-filters/spec.md, «API»: с `filter_id` умолчания
// «только открытые» нет, явный `done` применяется и с ним) и с периодом.

const FILTER = '00000000-0000-4000-9700-000000000001'
const params = (query: Parameters<typeof screenQueryParams>[0]) =>
  Object.fromEntries(screenQueryParams(query))

describe('screenQueryParams: done, filter_id и период', () => {
  it('без сохранённого фильтра: без галочки — только открытые, с галочкой — все', () => {
    expect(params({ types: [], withDone: false })).toEqual({ done: 'false' })
    expect(params({ types: [], withDone: true })).toEqual({ done: 'all' })
  })

  it('с filter_id без галочки `done` не шлётся; с галочкой — `done=all`', () => {
    expect(params({ types: [], withDone: false, filterId: FILTER })).toEqual({
      filter_id: FILTER,
    })
    expect(params({ types: [], withDone: true, filterId: FILTER })).toEqual({
      done: 'all',
      filter_id: FILTER,
    })
  })

  it('период и условия меню идут вместе с filter_id; `done` от них не зависит', () => {
    const filter = { and: [{ field: 'owner', op: 'eq' as const, value: 'me' }] }
    expect(
      params({ types: [], withDone: false, period: 'today', filterId: FILTER, filter }),
    ).toEqual({ period: 'today', filter_id: FILTER, filter: JSON.stringify(filter) })
    expect(params({ types: [], withDone: false, period: 'today', filter })).toEqual({
      period: 'today',
      done: 'false',
      filter: JSON.stringify(filter),
    })
  })
})
