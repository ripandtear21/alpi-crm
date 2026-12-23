import { describe, expect, it } from 'vitest'
import { SearchApiError } from './components/search-bar/search-api.ts'
import { TasksApiError } from './components/task-form/tasks-api.ts'
import { isQueryTimeout, retryUnlessTimeout } from './query-timeout.ts'
import { DealsApiError } from './routes/deals/deals-api.ts'
import { ListsApiError } from './routes/deals/list/lists-api.ts'

describe('предел времени запроса у клиента (тикет crm-build/24)', () => {
  it('отказ узнаётся у клиентов списков, сделок, задач и поиска', () => {
    for (const error of [
      new ListsApiError(503, 'QUERY_TIMEOUT'),
      new DealsApiError(503, 'QUERY_TIMEOUT'),
      new TasksApiError(503, 'QUERY_TIMEOUT', null),
      new SearchApiError(503, 'QUERY_TIMEOUT'),
    ]) {
      expect(isQueryTimeout(error)).toBe(true)
      expect(retryUnlessTimeout(0, error)).toBe(false)
    }
  })

  it('остальные отказы повторяются, как раньше, — трижды', () => {
    const error = new ListsApiError(500, 'INTERNAL')
    expect([0, 1, 2, 3].map((n) => retryUnlessTimeout(n, error))).toEqual([true, true, true, false])
    expect(isQueryTimeout(null)).toBe(false)
  })
})
