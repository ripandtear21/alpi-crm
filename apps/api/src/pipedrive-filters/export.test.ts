import { describe, expect, it } from 'vitest'
import type { PipedriveClient } from './client.ts'
import {
  DICTIONARY_PATHS,
  exportFilters,
  FILTER_TYPES,
  type FilterListItem,
  parseIdList,
  selectFilters,
  usageBucket,
} from './export.ts'

// Выбор и выгрузка фильтров Pipedrive (тикет crm-filters/20). Фильтры и ответы — выдуманные;
// клиент подменён, сеть не ходит.

const NOW = new Date('2026-12-03T12:00:00Z')
const DAY_MS = 24 * 60 * 60 * 1000

/** `last_used_time` в формате API v1 Pipedrive («ГГГГ-ММ-ДД ЧЧ:ММ:СС», UTC) — `days` дней назад. */
const daysAgo = (days: number) =>
  new Date(NOW.getTime() - days * DAY_MS).toISOString().slice(0, 19).replace('T', ' ')

const filter = (id: number, lastUsed: string | null, type = 'deals'): FilterListItem => ({
  id,
  type,
  last_used_time: lastUsed,
})

const SAMPLE = [
  filter(1, daysAgo(3)),
  filter(2, daysAgo(29)),
  filter(3, daysAgo(31)),
  filter(4, null),
]

describe('selectFilters', () => {
  it('по умолчанию 30 дней: 3 и 29 дней назад выбираются, 31 день и «ни разу» — нет', () => {
    expect(selectFilters(SAMPLE, { usedWithinDays: 30 }, NOW).map((f) => f.id)).toEqual([1, 2])
  })

  it('--used-within-days 7 — только фильтр трёхдневной давности', () => {
    expect(selectFilters(SAMPLE, { usedWithinDays: 7 }, NOW).map((f) => f.id)).toEqual([1])
  })

  it('граница — ровно N дней назад ещё выбирается, на секунду раньше — уже нет', () => {
    const edge = [
      filter(5, daysAgo(30)),
      filter(6, new Date(NOW.getTime() - 30 * DAY_MS - 1000).toISOString()),
    ]
    expect(selectFilters(edge, { usedWithinDays: 30 }, NOW).map((f) => f.id)).toEqual([5])
  })

  it('--only — ровно перечисленные id, без правила дней', () => {
    expect(selectFilters(SAMPLE, { only: new Set([4, 3]) }, NOW).map((f) => f.id)).toEqual([3, 4])
    expect(selectFilters(SAMPLE, { only: new Set([2]) }, NOW).map((f) => f.id)).toEqual([2])
  })
})

describe('usageBucket', () => {
  it('за 7 дней, 8–30, 31–90, старше, ни разу; непонятная дата — отдельно', () => {
    expect(usageBucket(daysAgo(0), NOW)).toBe('within7')
    expect(usageBucket(daysAgo(7), NOW)).toBe('within7')
    expect(usageBucket(daysAgo(8), NOW)).toBe('days8to30')
    expect(usageBucket(daysAgo(30), NOW)).toBe('days8to30')
    expect(usageBucket(daysAgo(31), NOW)).toBe('days31to90')
    expect(usageBucket(daysAgo(90), NOW)).toBe('days31to90')
    expect(usageBucket(daysAgo(91), NOW)).toBe('older')
    expect(usageBucket(null, NOW)).toBe('never')
    expect(usageBucket('вчора', NOW)).toBe('unreadable')
  })
})

describe('parseIdList', () => {
  it('id через пробелы, запятые и переводы строк; повторы схлопываются', () => {
    expect(parseIdList('12, 7\n7\n  40\r\n')).toEqual([12, 7, 40])
  })

  it('не число, ноль, дробь, пустой список — ошибка', () => {
    for (const text of ['12 abc', '0', '1.5', '-3', '', '  \n ']) {
      expect(() => parseIdList(text)).toThrow()
    }
  })
})

/** Подставной клиент: ответы по пути, запоминает пути запросов. */
function fakeClient(lists: Record<string, unknown[]>, details: Record<number, unknown>) {
  const paths: string[] = []
  const client: PipedriveClient = {
    async get(path, query) {
      paths.push(query ? `${path}?${new URLSearchParams(query as Record<string, string>)}` : path)
      if (path === '/filters') return lists[String(query?.type)] ?? []
      if (path === '/filters/helpers') return { operators: { date: [] }, relativeDates: ['today'] }
      const id = Number(path.split('/')[2])
      if (path.startsWith('/filters/') && id in details) return details[id]
      throw new Error(`неожиданный запрос ${path}`)
    },
    async getAll(path) {
      paths.push(path)
      return [{ id: 1, from: path }]
    },
  }
  return { client, paths }
}

describe('exportFilters', () => {
  const lists = {
    deals: [
      { ...filter(1, daysAgo(3)), name: 'Відкриті' },
      { ...filter(2, daysAgo(29)), name: 'Нові' },
      { ...filter(3, daysAgo(31)), name: 'Старі' },
      { ...filter(4, null), name: 'Ніколи' },
    ],
    people: [{ ...filter(10, daysAgo(100), 'people'), name: 'Контакти' }],
    org: [],
    activity: [{ ...filter(20, daysAgo(10), 'activity'), name: 'Задачі' }],
  }
  const details = {
    1: { id: 1, conditions: { glue: 'and' } },
    2: { id: 2, conditions: { glue: 'and' } },
    3: { id: 3, conditions: { glue: 'or' } },
    20: { id: 20, conditions: { glue: 'and' } },
  }

  it('списки всех сущностей, условия только выбранных, справочники и helpers; сводка по сущностям', async () => {
    const { client, paths } = fakeClient(lists, details)

    const result = await exportFilters(client, { selection: { usedWithinDays: 30 }, now: NOW })

    expect(paths.filter((p) => p.startsWith('/filters?'))).toEqual(
      FILTER_TYPES.map((type) => `/filters?type=${type}`),
    )
    expect(paths.filter((p) => /^\/filters\/\d+$/.test(p))).toEqual([
      '/filters/1',
      '/filters/2',
      '/filters/20',
    ])
    expect(paths).toContain('/filters/helpers')
    for (const path of Object.values(DICTIONARY_PATHS)) expect(paths).toContain(path)

    expect(result.exportedAt).toBe(NOW.toISOString())
    expect(result.selection).toEqual({ usedWithinDays: 30 })
    expect(result.filters).toEqual([details[1], details[2], details[20]])
    expect(result.helpers).toEqual({ operators: { date: [] }, relativeDates: ['today'] })
    expect(result.dictionaries.stages).toEqual([{ id: 1, from: '/stages' }])
    expect(result.summary.deals).toEqual({
      total: 4,
      selected: 2,
      lastUsed: { within7: 1, days8to30: 1, days31to90: 1, older: 0, never: 1, unreadable: 0 },
    })
    expect(result.summary.people).toEqual({
      total: 1,
      selected: 0,
      lastUsed: { within7: 0, days8to30: 0, days31to90: 0, older: 1, never: 0, unreadable: 0 },
    })
    expect(result.summary.org.total).toBe(0)
    expect(result.summary.activity.selected).toBe(1)
  })

  it('--only: ровно эти id; id, которого нет ни в одном списке, — в notFound, без запроса', async () => {
    const { client, paths } = fakeClient(lists, details)

    const result = await exportFilters(client, { selection: { only: new Set([3, 99]) }, now: NOW })

    expect(paths.filter((p) => /^\/filters\/\d+$/.test(p))).toEqual(['/filters/3'])
    expect(result.filters).toEqual([details[3]])
    expect(result.selection).toEqual({ only: [3, 99], notFound: [99] })
    expect(result.summary.deals.selected).toBe(1)
  })

  it('id фильтра из ответа — не целое положительное число: ошибка, а не запрос по чужому пути', async () => {
    const { client, paths } = fakeClient(
      { deals: [{ id: '1/../../users', type: 'deals', last_used_time: daysAgo(1) }] },
      {},
    )
    await expect(
      exportFilters(client, { selection: { usedWithinDays: 30 }, now: NOW }),
    ).rejects.toThrow()
    expect(paths.some((p) => p.includes('..'))).toBe(false)
  })
})
