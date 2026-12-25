import type { FilterGroup, PipelineSummary } from '@alpi/shared'
import { describe, expect, it, vi } from 'vitest'
import { selectedPipelines } from './selected-pipelines.ts'

// Воронки выбранных сделок для окна выигрыша (тикет crm-deals/35).

const pipeline = (id: string): PipelineSummary => ({
  id,
  code: id,
  name: id,
  position: 1,
  isUpsell: false,
  archivedAt: null,
  stages: [],
})
const [a, b, c] = [pipeline('a'), pipeline('b'), pipeline('c')]
const pipelines = [a, b, c]
const rows = [
  { id: '1', pipelineId: 'a' },
  { id: '2', pipelineId: 'c' },
]

/** Счётчик, где сделки есть в воронках `held`; `broken` — отказ. */
const counter = (held: string[], broken: string[] = []) =>
  vi.fn(async (_project: string, _entity: string, { filter }: { filter: FilterGroup }) => {
    const nodes = 'and' in filter ? filter.and : []
    const within = nodes.at(-1) as { value: string }
    if (broken.includes(within.value)) throw new Error('нет ответа')
    return { count: held.includes(within.value) ? 3 : 0, approximate: false }
  })

const select = (
  selection: Parameters<typeof selectedPipelines>[0]['selection'],
  count = counter([]),
  all = pipelines,
) =>
  selectedPipelines({
    api: { count, pipelines: async () => pipelines },
    projectId: 'p',
    pipelines: all,
    rows,
    selection,
  })

describe('воронки выбранных сделок', () => {
  it('отмеченные строки — воронки этих строк, без запросов', async () => {
    const count = counter([])
    expect(await select({ ids: ['1', '2'] }, count).read()).toEqual([a, c])
    expect(await select({ ids: ['2'] }, count).read()).toEqual([c])
    expect(count).not.toHaveBeenCalled()
  })

  it('строки среди загруженных нет — все воронки', async () => {
    expect(await select({ ids: ['1', 'нет'] }).read()).toEqual(pipelines)
  })

  it('по фильтру — воронки, где счётчик нашёл сделки; не ответил — воронка остаётся', async () => {
    const count = counter(['b'], ['c'])
    const title = { field: 'title', op: 'contains', value: 'x' } as const
    expect(await select({ filter: { and: [title] } }, count).read()).toEqual([b, c])
    expect(count).toHaveBeenCalledWith('p', 'deals', {
      filter: { and: [title, { field: 'pipeline', op: 'eq', value: 'a' }] },
      closed: true,
    })
  })

  it('фильтр «любое из» — условие воронки поверх него', async () => {
    const count = counter(['a'])
    const filter: FilterGroup = { or: [{ field: 'title', op: 'contains', value: 'x' }] }
    expect(await select({ filter }, count).read()).toEqual([a])
    expect(count.mock.calls[0]?.[2].filter).toEqual({
      and: [filter, { field: 'pipeline', op: 'eq', value: 'a' }],
    })
  })

  it('воронка одна — считать нечего', async () => {
    const count = counter([])
    expect(await select({ filter: { and: [] } }, count, [a]).read()).toEqual([a])
    expect(count).not.toHaveBeenCalled()
  })

  it('экран воронок не прочитал — читает их сам; не удалось — отказ, а не «ничего не требуется»', async () => {
    const read = vi.fn(async () => pipelines)
    read.mockRejectedValueOnce(new Error('нет ответа'))
    const unread = selectedPipelines({
      api: { count: counter([]), pipelines: read },
      projectId: 'p',
      pipelines: undefined,
      rows,
      selection: { ids: ['2'] },
    })
    await expect(unread.read()).rejects.toThrow('нет ответа')
    expect(await unread.read()).toEqual([c])
    expect(read).toHaveBeenCalledWith('p')
    // Экран их дочитал — ответ окна уже другой.
    expect(unread.key).not.toBe(select({ ids: ['2'] }).key)
  })

  it('разный выбор — разный ключ кэша', () => {
    expect(select({ ids: ['1'] }).key).not.toBe(select({ ids: ['2'] }).key)
  })
})
