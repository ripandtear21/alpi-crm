import type {
  CreateSavedFilterInput,
  FavoriteTarget,
  FilterGroup,
  SavedFilterResponse,
  SavedFilterType,
} from '@alpi/shared'
import {
  type FavoriteRef,
  type FilterMenuApi,
  FilterMenuApiError,
  type OwnerDirectory,
} from './filter-menu-api.ts'

// Подставной API меню «Фільтр» для тестов: фильтры, «Обране» и закреплённые — в памяти,
// порядок «Фільтри» — как у API (встроенные, затем по алфавиту), журнал изменяющих вызовов.
// Имена вымышленные.

export const MENU_ME: FavoriteTarget = { id: 'user-1', name: 'Власник' }
export const MENU_COLLEAGUE: FavoriteTarget = { id: 'user-2', name: 'Остап Тестовий' }
export const MENU_TEAM: FavoriteTarget = {
  id: '00000000-0000-4000-9700-0000000000b1',
  name: 'Франч',
}
export const MENU_TEAM_ALPI: FavoriteTarget = {
  id: '00000000-0000-4000-9700-0000000000b2',
  name: 'Alpi',
}

export const MENU_OWNERS: OwnerDirectory = {
  users: [MENU_ME, MENU_COLLEAGUE],
  teams: [MENU_TEAM, MENU_TEAM_ALPI],
}

let counter = 0

/** Сохранённый фильтр в форме ответа `/v1/filters`. */
export function fakeFilter(
  overrides: Partial<SavedFilterResponse> & { name: string },
): SavedFilterResponse {
  counter += 1
  return {
    id: `00000000-0000-4000-9700-${String(counter).padStart(12, '0')}`,
    type: 'deals',
    visibility: 'personal',
    teamId: null,
    ownerId: MENU_ME.id,
    apiKeyId: null,
    builtin: null,
    conditions: { and: [{ field: 'status', op: 'eq', value: 'open' }] },
    unavailableConditions: 0,
    canEdit: true,
    favorite: false,
    pinned: false,
    sourcePipedriveId: null,
    createdAt: '2026-12-01T10:00:00.000Z',
    updatedAt: '2026-12-01T10:00:00.000Z',
    updatedBy: null,
    updatedByApiKeyId: null,
    ...overrides,
  }
}

export interface FakeFilterMenuCall {
  method: string
  path: string
  body?: unknown
}

export interface FakeFilterMenuApi extends FilterMenuApi {
  readonly saved: SavedFilterResponse[]
  /** «Обране» по порядку. */
  readonly favoriteRefs: FavoriteRef[]
  /** id закреплённых по порядку. */
  readonly pinIds: string[]
  readonly calls: FakeFilterMenuCall[]
  /** Следующий изменяющий вызов ответит отказом с этим кодом. */
  failNext(code: string): void
}

const sameRef = (a: FavoriteRef, b: FavoriteRef) => a.kind === b.kind && a.id === b.id

export function fakeFilterMenuApi(
  filters: SavedFilterResponse[] = [],
  owners: OwnerDirectory = MENU_OWNERS,
): FakeFilterMenuApi {
  const saved = [...filters]
  const favoriteRefs: FavoriteRef[] = saved
    .filter((f) => f.favorite)
    .map((f) => ({ kind: 'filter', id: f.id }))
  const pinIds = saved.filter((f) => f.pinned).map((f) => f.id)
  const calls: FakeFilterMenuCall[] = []
  let failure: string | null = null

  const record = (method: string, path: string, body?: unknown) => {
    calls.push(body === undefined ? { method, path } : { method, path, body })
    if (failure !== null) {
      const code = failure
      failure = null
      throw new FilterMenuApiError(422, code)
    }
  }
  const view = (filter: SavedFilterResponse): SavedFilterResponse => ({
    ...filter,
    favorite: favoriteRefs.some((ref) => sameRef(ref, { kind: 'filter', id: filter.id })),
    pinned: pinIds.includes(filter.id),
  })
  const ofType = (type: SavedFilterType) => saved.filter((f) => f.type === type)
  const sorted = (type: SavedFilterType) =>
    ofType(type)
      .sort((a, b) => {
        if ((a.builtin === null) !== (b.builtin === null)) return a.builtin === null ? 1 : -1
        return a.name.localeCompare(b.name, 'uk')
      })
      .map(view)
  const pinned = (type: SavedFilterType) =>
    pinIds.flatMap((id) => {
      const found = ofType(type).find((f) => f.id === id)
      return found ? [view(found)] : []
    })
  const find = (id: string) => {
    const found = saved.find((f) => f.id === id)
    if (!found) throw new FilterMenuApiError(404, 'FILTER_NOT_FOUND')
    return found
  }

  return {
    saved,
    favoriteRefs,
    pinIds,
    calls,
    failNext: (code) => {
      failure = code
    },
    filters: async (_projectId, type) => sorted(type),
    favorites: async (_projectId, type) => ({
      filters: favoriteRefs.flatMap((ref) => {
        const found = ref.kind === 'filter' ? ofType(type).find((f) => f.id === ref.id) : undefined
        return found ? [view(found)] : []
      }),
      users: favoriteRefs.flatMap((ref) => {
        const found = ref.kind === 'user' ? owners.users.find((u) => u.id === ref.id) : undefined
        return found ? [found] : []
      }),
      teams: favoriteRefs.flatMap((ref) => {
        const found = ref.kind === 'team' ? owners.teams.find((t) => t.id === ref.id) : undefined
        return found ? [found] : []
      }),
    }),
    pins: async (_projectId, type) => pinned(type),
    setFavorite: async (_projectId, target, favorite) => {
      const path =
        target.kind === 'filter'
          ? `/filters/${target.id}/favorite`
          : `/filter-favorites/${target.kind}s/${target.id}`
      record(favorite ? 'PUT' : 'DELETE', path)
      const index = favoriteRefs.findIndex((ref) => sameRef(ref, target))
      if (favorite && index === -1) favoriteRefs.push(target)
      if (!favorite && index !== -1) favoriteRefs.splice(index, 1)
    },
    setPinned: async (_projectId, filterId, pin) => {
      record(pin ? 'PUT' : 'DELETE', `/filters/${filterId}/pin`)
      find(filterId)
      const index = pinIds.indexOf(filterId)
      if (pin && index === -1) pinIds.push(filterId)
      if (!pin && index !== -1) pinIds.splice(index, 1)
    },
    reorderPins: async (_projectId, type, filterIds) => {
      record('PUT', `/filter-pins/order?type=${type}`, { filterIds })
      const current = pinned(type).map((f) => f.id)
      const same =
        filterIds.length === current.length && current.every((id) => filterIds.includes(id))
      if (!same) throw new FilterMenuApiError(422, 'PIN_ORDER_MISMATCH')
      const others = pinIds.filter((id) => !current.includes(id))
      pinIds.splice(0, pinIds.length, ...filterIds, ...others)
      return pinned(type)
    },
    createFilter: async (_projectId, input: CreateSavedFilterInput) => {
      record('POST', '/filters', input)
      const created = fakeFilter({
        type: input.type,
        name: input.name,
        visibility: input.visibility,
        teamId: input.visibility === 'team' ? (input.teamId ?? MENU_TEAM.id) : null,
        conditions: input.conditions,
      })
      saved.push(created)
      return view(created)
    },
    updateFilter: async (_projectId, id, input) => {
      record('PATCH', `/filters/${id}`, input)
      const found = find(id)
      if (found.builtin !== null) throw new FilterMenuApiError(403, 'BUILTIN_FILTER_READONLY')
      Object.assign(found, {
        ...(input.name === undefined ? {} : { name: input.name }),
        ...(input.visibility === undefined ? {} : { visibility: input.visibility }),
        ...(input.conditions === undefined ? {} : { conditions: input.conditions as FilterGroup }),
      })
      return view(found)
    },
    deleteFilter: async (_projectId, id) => {
      record('DELETE', `/filters/${id}`)
      saved.splice(saved.indexOf(find(id)), 1)
    },
    dealOwners: async () => [...owners.users],
    teams: async () => [...owners.teams],
  }
}
