import type {
  CreateSavedFilterInput,
  FavoriteTarget,
  FilterFavoritesResponse,
  LostReasonGroupSummary,
  PatchSavedFilterInput,
  SavedFilterResponse,
  SavedFilterType,
  TeamSummary,
} from '@alpi/shared'
import { projectHeaders } from '../project-switcher/projects-api.ts'
import type { SearchResults } from '../search-bar/search-api.ts'

// Запросы меню «Фільтр» к API (тикет crm-filters/07; .scratch/crm-filters/spec.md, «API»):
// фильтры `/v1/filters`, «Обране» `/v1/filter-favorites`, закреплённые `/v1/filter-pins`, а ещё
// справочники вкладки «Власники» — люди по охвату чтения сделок и команды проекта. Справочники
// условий-ссылок (тикет crm-filters/32): товары каталога, типы задач (с архивными — название в
// старом фильтре), причины проигрыша, поиск записи по названию и название записи по id. Снаружи всё —
// `/api/v1/...` в контексте проекта; отказ — FilterMenuApiError с кодом RFC 9457.

/** Строка «Обране»: фильтр, человек из «Власники», команда или «Усі» (тикет crm-filters/40). */
export type FavoriteRef =
  | { kind: 'filter'; id: string }
  | { kind: 'user'; id: string }
  | { kind: 'team'; id: string }
  | { kind: 'all' }

/** Люди и команды вкладки «Власники»; источник — у того, кто показывает меню. */
export interface OwnerDirectory {
  users: readonly FavoriteTarget[]
  teams: readonly FavoriteTarget[]
}

/** Запись, на которую ссылается условие по id: организация, контакт, сделка. */
export type RecordKind = 'organization' | 'contact' | 'deal'

/** Подсказка поиска записи: id и название. */
export interface RecordHit {
  id: string
  label: string
}

/**
 * Строка справочника условия: товар, тип задачи. Архивные тоже в списке: по ним ищут старые
 * записи, и старый фильтр показывает их названием.
 */
export interface DirectoryItem {
  id: string
  name: string
}

/** Путь записи по её виду: `GET /v1/<путь>/{id}`. */
const RECORD_PATH: Record<RecordKind, string> = {
  organization: 'organizations',
  contact: 'contacts',
  deal: 'deals',
}

const fullName = (contact: { firstName: string; lastName: string | null }) =>
  [contact.firstName, contact.lastName].filter(Boolean).join(' ')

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
  /**
   * Люди «Власники» фильтра сделок: охват чтения сделок (`GET /v1/deals/owners`), и отключённые, за
   * которыми ещё есть записи (тикет crm-build/28).
   */
  dealOwners(projectId: string): Promise<FavoriteTarget[]>
  /** Команды проекта (`GET /v1/teams`). */
  teams(projectId: string): Promise<FavoriteTarget[]>
  /** Товары каталога, с архивными (`GET /v1/products?includeArchived=true`). */
  products(projectId: string): Promise<DirectoryItem[]>
  /** Типы задач, с архивными (`GET /v1/task-types?archived=true`). */
  taskTypes(projectId: string): Promise<DirectoryItem[]>
  /** Причины проигрыша по группам (`GET /v1/lost-reasons`). */
  lostReasons(projectId: string): Promise<LostReasonGroupSummary[]>
  /**
   * Записи вида `kind` по названию — быстрый поиск (`GET /v1/search?q=`, от 2 символов): охват
   * роли держит сервер.
   */
  searchRecords(
    projectId: string,
    kind: RecordKind,
    query: string,
    signal?: AbortSignal,
  ): Promise<RecordHit[]>
  /**
   * Название записи по id (`GET /v1/organizations|contacts|deals/{id}`); запись удалена, слита
   * или вне охвата (404, 403) — null.
   */
  recordLabel(projectId: string, kind: RecordKind, id: string): Promise<string | null>
}

/** Путь звёздочки строки «Обране». */
function favoritePath(target: FavoriteRef): string {
  switch (target.kind) {
    case 'filter':
      return `/filters/${target.id}/favorite`
    case 'user':
      return `/filter-favorites/users/${target.id}`
    case 'team':
      return `/filter-favorites/teams/${target.id}`
    case 'all':
      return '/filter-favorites/all'
  }
}

const directoryItem = ({ id, name }: DirectoryItem): DirectoryItem => ({ id, name })

export function createFilterMenuApi(
  fetchImpl: typeof fetch = (...args) => fetch(...args),
): FilterMenuApi {
  async function request(
    projectId: string,
    method: string,
    path: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<Response> {
    const headers = projectHeaders(projectId)
    if (body !== undefined) headers.set('content-type', 'application/json')
    const res = await fetchImpl(`/api/v1${path}`, {
      method,
      headers,
      credentials: 'same-origin',
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      ...(signal ? { signal } : {}),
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
      const path = favoritePath(target)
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
    dealOwners: (projectId) => json(projectId, 'GET', '/deals/owners?withDisabled=true'),
    teams: async (projectId) =>
      (await json<TeamSummary[]>(projectId, 'GET', '/teams')).map(({ id, name }) => ({ id, name })),
    products: async (projectId) =>
      (await json<DirectoryItem[]>(projectId, 'GET', '/products?includeArchived=true')).map(
        directoryItem,
      ),
    taskTypes: async (projectId) =>
      (await json<DirectoryItem[]>(projectId, 'GET', '/task-types?archived=true')).map(
        directoryItem,
      ),
    lostReasons: (projectId) => json(projectId, 'GET', '/lost-reasons'),
    searchRecords: async (projectId, kind, text, signal) => {
      const path = `/search?${new URLSearchParams({ q: text })}`
      const found = (await (
        await request(projectId, 'GET', path, undefined, signal)
      ).json()) as Partial<SearchResults>
      if (kind === 'organization') {
        return (found.organizations?.items ?? []).map((o) => ({ id: o.id, label: o.name }))
      }
      if (kind === 'contact') {
        return (found.contacts?.items ?? []).map((c) => ({ id: c.id, label: fullName(c) }))
      }
      return (found.deals?.items ?? []).map((d) => ({ id: d.id, label: d.title }))
    },
    recordLabel: async (projectId, kind, id) => {
      try {
        const record = await json<{ name?: string; title?: string; firstName?: string }>(
          projectId,
          'GET',
          `/${RECORD_PATH[kind]}/${encodeURIComponent(id)}`,
        )
        if (kind === 'contact') {
          return fullName(record as { firstName: string; lastName: string | null })
        }
        return (kind === 'deal' ? record.title : record.name) ?? null
      } catch (error) {
        if (error instanceof FilterMenuApiError && (error.status === 404 || error.status === 403)) {
          return null
        }
        throw error
      }
    },
  }
}
