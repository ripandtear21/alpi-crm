import {
  type DealLabelSummary,
  MAX_DEAL_LABEL_NAME_LENGTH,
  MAX_DEAL_LABELS_PER_PROJECT,
} from '@alpi/shared'
import {
  type DealLabelIds,
  type DealLabelsApi,
  DealLabelsApiError,
  MAX_LABELS_PER_DEAL,
} from './deal-labels-api.tsx'

// Подставной клиент меток сделок для тестов (тикет crm-pipedrive-look/01): справочник проекта и
// метки сделок в памяти, отказы — как у сервера тикетов 41 и 42 в общих чертах: повтор названия
// без учёта регистра — 409 LABEL_NAME_TAKEN, 101-я метка — 422 LABEL_LIMIT_REACHED, неизвестная
// метка — 404 LABEL_NOT_FOUND, 21-я метка сделки — 422 DEAL_LABEL_LIMIT_REACHED. Удаление метки
// снимает её со всех сделок. `calls` — какие запросы ушли; `failNext` — отказ на следующий запрос.

let counter = 0
function fakeId(): string {
  counter += 1
  return `00000000-0000-4000-9500-${String(counter).padStart(12, '0')}`
}

/** Метка справочника: по умолчанию зелёная «Метка N» на первом месте. */
export function dealLabel(overrides: Partial<DealLabelSummary> = {}): DealLabelSummary {
  const id = overrides.id ?? fakeId()
  return { id, name: `Метка ${id.slice(-4)}`, color: 'green', position: 1, ...overrides }
}

export type FakeDealLabelsCall =
  | { method: 'list' | 'create' | 'update' | 'reorder' | 'remove'; labelId?: string }
  | { method: 'addToDeal' | 'removeFromDeal'; dealId: string; labelId: string }

export interface FakeDealLabelsApi extends DealLabelsApi {
  labels: DealLabelSummary[]
  /** Метки сделок: id сделки → id меток. */
  deals: Map<string, string[]>
  calls: FakeDealLabelsCall[]
  failNext: DealLabelsApiError | null
}

export function fakeDealLabelsApi({
  labels = [],
  deals = {},
}: {
  labels?: DealLabelSummary[]
  deals?: Record<string, string[]>
} = {}): FakeDealLabelsApi {
  const sorted = () => [...api.labels].sort((a, b) => a.position - b.position)
  const find = (id: string) => {
    const found = api.labels.find((label) => label.id === id)
    if (!found) throw new DealLabelsApiError(404, 'LABEL_NOT_FOUND')
    return found
  }
  const checkName = (name: string, exceptId?: string) => {
    const trimmed = name.trim()
    if (trimmed.length === 0 || trimmed.length > MAX_DEAL_LABEL_NAME_LENGTH) {
      throw new DealLabelsApiError(400, 'INVALID_INPUT')
    }
    const taken = api.labels.some(
      (label) => label.id !== exceptId && label.name.toLowerCase() === trimmed.toLowerCase(),
    )
    if (taken) throw new DealLabelsApiError(409, 'LABEL_NAME_TAKEN')
    return trimmed
  }
  /** Ответ сделки: метки в порядке справочника. */
  const dealView = (dealId: string): DealLabelIds => {
    const set = new Set(api.deals.get(dealId) ?? [])
    return {
      id: dealId,
      labelIds: sorted().flatMap((label) => (set.has(label.id) ? [label.id] : [])),
    }
  }
  const call = async <T>(entry: FakeDealLabelsCall, run: () => T): Promise<T> => {
    api.calls.push(entry)
    const failure = api.failNext
    if (failure) {
      api.failNext = null
      throw failure
    }
    return run()
  }

  const api: FakeDealLabelsApi = {
    labels: labels.map((label) => ({ ...label })),
    deals: new Map(Object.entries(deals).map(([id, ids]) => [id, [...ids]])),
    calls: [],
    failNext: null,

    list: () => call({ method: 'list' }, () => sorted().map((label) => ({ ...label }))),

    create: (_projectId, draft) =>
      call({ method: 'create' }, () => {
        if (api.labels.length >= MAX_DEAL_LABELS_PER_PROJECT) {
          throw new DealLabelsApiError(422, 'LABEL_LIMIT_REACHED')
        }
        const position = Math.max(0, ...api.labels.map((label) => label.position)) + 1
        const created = { id: fakeId(), name: checkName(draft.name), color: draft.color, position }
        api.labels.push(created)
        return { ...created }
      }),

    update: (_projectId, id, change) =>
      call({ method: 'update', labelId: id }, () => {
        const label = find(id)
        if (change.name !== undefined) label.name = checkName(change.name, id)
        if (change.color !== undefined) label.color = change.color
        return { ...label }
      }),

    reorder: (_projectId, ids) =>
      call({ method: 'reorder' }, () => {
        const known = new Set(api.labels.map((label) => label.id))
        if (ids.length !== known.size || !ids.every((id) => known.has(id))) {
          throw new DealLabelsApiError(400, 'INVALID_ORDER')
        }
        for (const [index, id] of ids.entries()) find(id).position = index + 1
        return sorted().map((label) => ({ ...label }))
      }),

    remove: (_projectId, id) =>
      call({ method: 'remove', labelId: id }, () => {
        find(id)
        api.labels = api.labels.filter((label) => label.id !== id)
        let dealCount = 0
        for (const [dealId, ids] of api.deals) {
          if (!ids.includes(id)) continue
          dealCount += 1
          api.deals.set(
            dealId,
            ids.filter((labelId) => labelId !== id),
          )
        }
        return { dealCount }
      }),

    addToDeal: (_projectId, dealId, labelId) =>
      call({ method: 'addToDeal', dealId, labelId }, () => {
        find(labelId)
        const ids = api.deals.get(dealId) ?? []
        if (!ids.includes(labelId)) {
          if (ids.length >= MAX_LABELS_PER_DEAL) {
            throw new DealLabelsApiError(422, 'DEAL_LABEL_LIMIT_REACHED')
          }
          api.deals.set(dealId, [...ids, labelId])
        }
        return dealView(dealId)
      }),

    removeFromDeal: (_projectId, dealId, labelId) =>
      call({ method: 'removeFromDeal', dealId, labelId }, () => {
        find(labelId)
        api.deals.set(
          dealId,
          (api.deals.get(dealId) ?? []).filter((id) => id !== labelId),
        )
        return dealView(dealId)
      }),
  }
  return api
}
