import type {
  CreateSavedFilterInput,
  FavoriteTarget,
  FilterFavoritesResponse,
  PatchSavedFilterInput,
  SavedFilterResponse,
  SavedFilterType,
  TeamSummary,
} from '@alpi/shared'
import { projectHeaders } from '../project-switcher/projects-api.ts'

// Запросы меню «Фільтр» к API (тикет crm-filters/07; .scratch/crm-filters/spec.md, «API»):
// фильтры `/v1/filters`, «Обране» `/v1/filter-favorites`, закреплённые `/v1/filter-pins`, а ещё
// справочники вкладки «Власники» — люди по охвату чтения сделок и команды проекта. Снаружи всё —
// `/api/v1/...` в контексте проекта; отказ — FilterMenuApiError с кодом RFC 9457.

/** Строка «Обране»: фильтр, человек из «Власники» или команда. */
export type FavoriteRef =
  | { kind: 'filter'; id: string }
  | { kind: 'user'; id: string }
  | { kind: 'team'; id: string }

/** Люди и команды вкладки «Власники»; источник — у того, кто показывает меню. */
export interface OwnerDirectory {
  users: readonly FavoriteTarget[]
  teams: readonly FavoriteTarget[]
}

export class FilterMenuApiError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string) {
    super(`API фильтров ответил ${status} ${code}`)
    this.name = 'FilterMenuApiError'
    this.status = status
    this.code = code
  }
}

export interface FilterMenuApi {
  /** Видимые фильтры: встроенные, затем по алфавиту; `favorite` и `pinned` — для сессии. */
  filters(projectId: string, type: SavedFilterType): Promise<SavedFilterResponse[]>
  /** «Обране» пользователя сессии по порядку. */
  favorites(projectId: string, type: SavedFilterType): Promise<FilterFavoritesResponse>
  /** Закреплённые фильтры по порядку пользователя. */
  pins(projectId: string, type: SavedFilterType): Promise<SavedFilterResponse[]>
  /**
   * Звёздочка «Обране». `type` — меню какой сущности: человек «Обране» задач берётся из
   * «Власники» задач (`?type=tasks`, тикет crm-filters/17); без него — из «Власники» сделок.
   */
  setFavorite(
    projectId: string,
    target: FavoriteRef,
    favorite: boolean,
    type?: SavedFilterType,
  ): Promise<void>
  setPinned(projectId: string, filterId: string, pinned: boolean): Promise<void>
  /** Новый порядок закреплённых: все закреплённые этого `type`; ответ — они же по порядку. */
  reorderPins(
    projectId: string,
    type: SavedFilterType,
    filterIds: readonly string[],
  ): Promise<SavedFilterResponse[]>
  createFilter(projectId: string, input: CreateSavedFilterInput): Promise<SavedFilterResponse>
  updateFilter(
    projectId: string,
    id: string,
    input: PatchSavedFilterInput,
  ): Promise<SavedFilterResponse>
  deleteFilter(projectId: string, id: string): Promise<void>
  /** Люди «Власники» фильтра сделок: охват чтения сделок (`GET /v1/deals/owners`). */
  dealOwners(projectId: string): Promise<FavoriteTarget[]>
  /** Команды проекта (`GET /v1/teams`). */
  teams(projectId: string): Promise<FavoriteTarget[]>
}

const FAVORITE_PATH: Record<FavoriteRef['kind'], (id: string) => string> = {
  filter: (id) => `/filters/${id}/favorite`,
  user: (id) => `/filter-favorites/users/${id}`,
  team: (id) => `/filter-favorites/teams/${id}`,
}

export function createFilterMenuApi(
  fetchImpl: typeof fetch = (...args) => fetch(...args),
): FilterMenuApi {
  async function request(
    projectId: string,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<Response> {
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
      throw new FilterMenuApiError(
        res.status,
        typeof payload?.code === 'string' ? payload.code : '',
      )
    }
    return res
  }
  const json = async <T>(projectId: string, method: string, path: string, body?: unknown) =>
    (await (await request(projectId, method, path, body)).json()) as T
  const query = (type: SavedFilterType) => `?${new URLSearchParams({ type })}`

  return {
    filters: (projectId, type) => json(projectId, 'GET', `/filters${query(type)}`),
    favorites: (projectId, type) => json(projectId, 'GET', `/filter-favorites${query(type)}`),
    pins: (projectId, type) => json(projectId, 'GET', `/filter-pins${query(type)}`),
    setFavorite: async (projectId, target, favorite, type) => {
      const path = FAVORITE_PATH[target.kind](target.id)
      await request(
        projectId,
        favorite ? 'PUT' : 'DELETE',
        target.kind === 'user' && type === 'tasks' ? `${path}${query(type)}` : path,
      )
    },
    setPinned: async (projectId, filterId, pinned) => {
      await request(projectId, pinned ? 'PUT' : 'DELETE', `/filters/${filterId}/pin`)
    },
    reorderPins: (projectId, type, filterIds) =>
      json(projectId, 'PUT', `/filter-pins/order${query(type)}`, { filterIds }),
    createFilter: (projectId, input) => json(projectId, 'POST', '/filters', input),
    updateFilter: (projectId, id, input) => json(projectId, 'PATCH', `/filters/${id}`, input),
    deleteFilter: async (projectId, id) => {
      await request(projectId, 'DELETE', `/filters/${id}`)
    },
    dealOwners: (projectId) => json(projectId, 'GET', '/deals/owners'),
    teams: async (projectId) =>
      (await json<TeamSummary[]>(projectId, 'GET', '/teams')).map(({ id, name }) => ({ id, name })),
  }
}
