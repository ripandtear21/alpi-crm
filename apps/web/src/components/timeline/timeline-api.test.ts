import { describe, expect, it } from 'vitest'
import { createTimelineApi } from './timeline-api.ts'

// Запросы «Фокуса» настоящего клиента ленты (тикет crm-tasks/06): какие адреса он зовёт и как
// читает страницы списка задач. Сеть — подставной fetch.

function recordingFetch(responses: unknown[]) {
  const calls: { url: string; method: string }[] = []
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), method: init?.method ?? 'GET' })
    const body = responses.shift()
    return body === undefined
      ? new Response(null, { status: 204 })
      : new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })
  }) as typeof fetch
  return { calls, fetchImpl }
}

describe('клиент ленты: задачи «Фокуса»', () => {
  it.each([
    ['deals', 'deal'],
    ['contacts', 'contact'],
    ['organizations', 'organization'],
  ] as const)(
    '%s: открытые задачи записи — /tasks?%s=…&done=false, все страницы',
    async (entity, param) => {
      const { calls, fetchImpl } = recordingFetch([
        { data: [{ id: 't1' }], next_cursor: 'c2' },
        { data: [{ id: 't2' }], next_cursor: null },
      ])
      const tasks = await createTimelineApi(fetchImpl).openTasks('project-1', entity, 'rec-1')
      expect(tasks.map((task) => task.id)).toEqual(['t1', 't2'])
      const [first, second] = calls.map((call) => new URL(call.url, 'http://x'))
      expect(first?.pathname).toBe('/api/v1/tasks')
      expect(first?.searchParams.get(param)).toBe('rec-1')
      expect(first?.searchParams.get('done')).toBe('false')
      expect(second?.searchParams.get('cursor')).toBe('c2')
    },
  )

  it('ответственные — в охвате чтения (for=filter); удаление — DELETE /tasks/:id', async () => {
    const { calls, fetchImpl } = recordingFetch([[{ id: 'u1', name: 'Олена' }]])
    const api = createTimelineApi(fetchImpl)
    expect(await api.taskOwners('project-1')).toEqual([{ id: 'u1', name: 'Олена' }])
    await api.deleteTask('project-1', 'task-1')
    expect(calls).toEqual([
      { url: '/api/v1/tasks/owners?for=filter', method: 'GET' },
      { url: '/api/v1/tasks/task-1', method: 'DELETE' },
    ])
  })
})

// Числа чипов «Історії» (тикет crm-pipedrive-look/33): API отдаёт их в первой странице ленты,
// клиент передаёт их экрану вместе со строками; у следующих страниц чисел нет.
describe('клиент ленты: числа чипов', () => {
  it('первая страница — строки, курсор и числа; следующая — без чисел', async () => {
    const counts = { note: 2, task: 12, file: 0 }
    const { calls, fetchImpl } = recordingFetch([
      { data: [], next_cursor: 'c2', counts },
      { data: [], next_cursor: null },
    ])
    const api = createTimelineApi(fetchImpl)
    expect(await api.page('project-1', 'deals', 'rec-1')).toEqual({
      items: [],
      nextCursor: 'c2',
      counts,
    })
    const next = await api.page('project-1', 'deals', 'rec-1', { cursor: 'c2' })
    expect(next.counts).toBeUndefined()
    expect(calls.map((call) => call.url)).toEqual([
      '/api/v1/deals/rec-1/timeline',
      '/api/v1/deals/rec-1/timeline?cursor=c2',
    ])
  })
})
