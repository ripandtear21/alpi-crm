import type {
  DealLabelColor,
  DealLabelDeleteResult,
  DealLabelSummary,
  DealLabelsErrorCode,
} from '@alpi/shared'
import { useQuery } from '@tanstack/react-query'
import { createContext, type ReactNode, use } from 'react'
import { projectQueryKey } from '../project-switcher/current-project.tsx'
import { projectHeaders } from '../project-switcher/projects-api.ts'

// Клиент меток сделок (тикет crm-pipedrive-look/01). Контракт — тикеты 41 и 42 этого эпика
// (.scratch/crm-pipedrive-look/spec.md, «Модель данных» — метки):
// - справочник проекта: `GET /v1/deal-labels` (право «угоди: бачити»), `POST`, `PATCH …/:id`,
//   `PUT …/order`, `DELETE …/:id` (право «воронки»; удаление настоящее, ответ — со скольких
//   сделок метка снята) — apps/api/src/deal-labels/deal-labels.ts;
// - метки на сделке по одной, без замены набора: `PUT` и `DELETE /v1/deals/:id/labels/:labelId`
//   (право «сделки: изменять»), ответ — сделка с `labelIds` — apps/api/src/deals/labels.ts.
//
// Клиент берётся из контекста (как custom-fields-api.tsx): экраны получают его без новых
// зависимостей маршрутизатора, тесты подставляют фейк (fake-deal-labels-api.ts) через
// DealLabelsApiProvider.

/**
 * Не больше стольких меток у сделки: следующая — 422 DEAL_LABEL_LIMIT_REACHED
 * (apps/api/src/deals/labels.ts, MAX_LABELS_PER_DEAL). Выбор «до создания сделки» держит тот же
 * предел сам — запроса там нет.
 */
export const MAX_LABELS_PER_DEAL = 20

/** Коды отказов, у которых есть свой текст: справочник (тикет 41) и метки на сделке (тикет 42). */
export type DealLabelErrorCode =
  | Extract<DealLabelsErrorCode, 'LABEL_NAME_TAKEN' | 'LABEL_LIMIT_REACHED' | 'LABEL_NOT_FOUND'>
  | 'DEAL_LABEL_LIMIT_REACHED'

export const DEAL_LABEL_ERROR_CODES: readonly DealLabelErrorCode[] = [
  'LABEL_NAME_TAKEN',
  'LABEL_LIMIT_REACHED',
  'LABEL_NOT_FOUND',
  'DEAL_LABEL_LIMIT_REACHED',
]

/** Отказ API: код ответа и код ошибки тела ('' — тела нет или кода нет). */
export class DealLabelsApiError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string) {
    super(`Метки: API ответил ${status}${code ? ` ${code}` : ''}`)
    this.name = 'DealLabelsApiError'
    this.status = status
    this.code = code
  }
}

/** Метки сделки из ответа `PUT` / `DELETE /v1/deals/:id/labels/:labelId` (там вся сделка). */
export interface DealLabelIds {
  id: string
  /** id меток сделки в порядке справочника. */
  labelIds: string[]
}

export interface DealLabelDraft {
  name: string
  color: DealLabelColor
}

export interface DealLabelsApi {
  /** Справочник проекта по порядку (`position`). */
  list(projectId: string): Promise<DealLabelSummary[]>
  create(projectId: string, draft: DealLabelDraft): Promise<DealLabelSummary>
  /** Меняет только переданные поля. */
  update(projectId: string, id: string, change: Partial<DealLabelDraft>): Promise<DealLabelSummary>
  /** Новый порядок всех меток проекта; ответ — справочник в новом порядке. */
  reorder(projectId: string, ids: string[]): Promise<DealLabelSummary[]>
  /** Удаляет метку и снимает её со всех сделок. */
  remove(projectId: string, id: string): Promise<DealLabelDeleteResult>
  /** Ставит сделке одну метку; уже стоит — тот же ответ. */
  addToDeal(projectId: string, dealId: string, labelId: string): Promise<DealLabelIds>
  /** Снимает со сделки одну метку; не стояла — тот же ответ. */
  removeFromDeal(projectId: string, dealId: string, labelId: string): Promise<DealLabelIds>
}

/** `labelIds` ответа сделки; поля нет или оно не список строк — пусто. */
function dealLabelIds(body: unknown): DealLabelIds {
  const record = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>
  const ids = Array.isArray(record.labelIds)
    ? record.labelIds.filter((id): id is string => typeof id === 'string')
    : []
  return { id: typeof record.id === 'string' ? record.id : '', labelIds: ids }
}

export function createDealLabelsApi(
  fetchImpl: typeof fetch = (...args) => fetch(...args),
): DealLabelsApi {
  async function send<T>(
    projectId: string,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T> {
    const headers = projectHeaders(projectId)
    if (body !== undefined) headers.set('content-type', 'application/json')
    const res = await fetchImpl(`/api/v1${path}`, {
      method,
      headers,
      credentials: 'same-origin',
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    if (!res.ok) {
      const payload = (await res.json().catch(() => null)) as { code?: unknown } | null
      throw new DealLabelsApiError(
        res.status,
        typeof payload?.code === 'string' ? payload.code : '',
      )
    }
    return (await res.json()) as T
  }
  const label = (id: string) => `/deal-labels/${encodeURIComponent(id)}`
  const onDeal = (dealId: string, labelId: string) =>
    `/deals/${encodeURIComponent(dealId)}/labels/${encodeURIComponent(labelId)}`

  return {
    list: (projectId) => send(projectId, 'GET', '/deal-labels'),
    create: (projectId, draft) => send(projectId, 'POST', '/deal-labels', draft),
    update: (projectId, id, change) => send(projectId, 'PATCH', label(id), change),
    reorder: (projectId, ids) => send(projectId, 'PUT', '/deal-labels/order', { ids }),
    remove: (projectId, id) => send(projectId, 'DELETE', label(id)),
    addToDeal: async (projectId, dealId, labelId) =>
      dealLabelIds(await send(projectId, 'PUT', onDeal(dealId, labelId))),
    removeFromDeal: async (projectId, dealId, labelId) =>
      dealLabelIds(await send(projectId, 'DELETE', onDeal(dealId, labelId))),
  }
}

const DealLabelsApiContext = createContext<DealLabelsApi>(createDealLabelsApi())

export function DealLabelsApiProvider({
  api,
  children,
}: {
  api: DealLabelsApi
  children: ReactNode
}) {
  return <DealLabelsApiContext value={api}>{children}</DealLabelsApiContext>
}

export function useDealLabelsApi(): DealLabelsApi {
  return use(DealLabelsApiContext)
}

/** Ключ кэша справочника меток проекта: правки справочника (тикет 25) сбрасывают его. */
export const dealLabelsQueryKey = (projectId: string) => projectQueryKey(projectId, 'deal-labels')

/**
 * Сколько справочник считается свежим. Его читает каждая карточка канбана и «Підсумок»: без
 * этого каждый новый подписчик на экране перезапрашивал бы список (по умолчанию данные сразу
 * устаревают). Правки справочника сбрасывают кэш сами.
 */
const LABELS_STALE_MS = 5 * 60_000

/** Справочник меток проекта: один запрос на экран, кэш по проекту. */
export function useDealLabels(projectId: string) {
  const api = useDealLabelsApi()
  return useQuery({
    queryKey: dealLabelsQueryKey(projectId),
    queryFn: () => api.list(projectId),
    staleTime: LABELS_STALE_MS,
  })
}
