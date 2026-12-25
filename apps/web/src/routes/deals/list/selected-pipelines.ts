import type { FilterGroup, PipelineSummary } from '@alpi/shared'
import type { DealRow, ListsApi } from './lists-api.ts'

// Воронки выбранных сделок (тикет crm-deals/35): массовый выигрыш спрашивает поля, обязательные в
// каждой из них. Архивные — тоже: выиграть сделку в них можно. Выбор строками — по самим строкам, выбор
// по фильтру — счётчиком списка по каждой воронке. Не узнали о воронке — она среди них: лишнее поле можно
// не заполнять, а о нужном промолчать нельзя. Экран не прочитал сами воронки — их читает `read`; не
// удалось и ему — это отказ, и окно говорит о нём.

export interface SelectedPipelines {
  /** Отличает один выбор от другого в кэше запросов. */
  key: string
  read: () => Promise<PipelineSummary[]>
}

export function selectedPipelines({
  api,
  projectId,
  pipelines,
  rows,
  selection,
}: {
  api: Pick<ListsApi, 'count' | 'pipelines'>
  projectId: string
  /** Все воронки, которые видит роль; экран их ещё не прочитал — undefined. */
  pipelines: readonly PipelineSummary[] | undefined
  /** Загруженные строки списка. */
  rows: readonly Pick<DealRow, 'id' | 'pipelineId'>[]
  selection: { ids: string[] } | { filter: FilterGroup }
}): SelectedPipelines {
  if (pipelines === undefined) {
    const read = async () => {
      const all = await api.pipelines(projectId)
      return selectedPipelines({ api, projectId, pipelines: all, rows, selection }).read()
    }
    return { key: `unread ${JSON.stringify(selection)}`, read }
  }
  if ('ids' in selection) {
    const pipelineOf = new Map(rows.map((row) => [row.id, row.pipelineId]))
    const known = new Set(selection.ids.map((id) => pipelineOf.get(id)))
    // Отмеченная строка ушла из загруженных (список пересортировали): её воронка неизвестна.
    const found = pipelines.filter((pipeline) => known.has(undefined) || known.has(pipeline.id))
    return { key: found.map((pipeline) => pipeline.id).join(), read: async () => found }
  }
  const { filter } = selection
  const nodes = 'and' in filter ? filter.and : [filter]
  const holds = async ({ id }: PipelineSummary): Promise<boolean> => {
    const within: FilterGroup = { and: [...nodes, { field: 'pipeline', op: 'eq', value: id }] }
    try {
      // `closed`: условие по статусу уже в самом фильтре, без него операция берёт и закрытые.
      return (await api.count(projectId, 'deals', { filter: within, closed: true })).count > 0
    } catch {
      return true
    }
  }
  return {
    key: JSON.stringify(filter),
    async read() {
      if (pipelines.length < 2) return [...pipelines]
      const held = await Promise.all(pipelines.map(holds))
      return pipelines.filter((_, index) => held[index])
    },
  }
}
