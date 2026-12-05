import type {
  CreateSavedFilterInput,
  FavoriteTarget,
  FilterGroup,
  LostReasonGroupSummary,
  SavedFilterResponse,
  SavedFilterType,
  SavedFilterVisibility,
} from '@alpi/shared'
import {
  type DirectoryItem,
  type FavoriteRef,
  type FilterMenuApi,
  FilterMenuApiError,
  type OwnerDirectory,
  type RecordKind,
} from './filter-menu-api.ts'

// Подставной API меню «Фільтр» для тестов: фильтры, «Обране» и закреплённые — в памяти,
// журнал изменяющих вызовов; справочники условий-ссылок и записи для поиска (тикет
// crm-filters/32) — MENU_DIRECTORY.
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

/**
 * Справочники и записи условий-ссылок: товары, типы задач, причины проигрыша, организации,
 * контакты, сделки.
 */
export interface MenuDirectory {
  products: DirectoryItem[]
  taskTypes: DirectoryItem[]
  lostReasons: LostReasonGroupSummary[]
  records: Record<RecordKind, { id: string; label: string }[]>
}

export const MENU_PRODUCT: DirectoryItem = {
  id: '00000000-0000-4000-9700-0000000000c1',
  name: 'Курс англійської',
}
export const MENU_TASK_TYPE: DirectoryItem = {
  id: '00000000-0000-4000-9700-0000000000d1',
  name: 'Передзвонити',
}
/** Тип в архиве: API отдаёт его с `?archived=true`. */
export const MENU_ARCHIVED_TASK_TYPE: DirectoryItem = {
  id: '00000000-0000-4000-9700-0000000000d2',
  name: 'Факс',
}
export const MENU_LOST_REASON: DirectoryItem = {
  id: '00000000-0000-4000-9700-0000000000a1',
  name: 'Дорого',
}
export const MENU_ORGANIZATION = {
  id: '00000000-0000-4000-9700-0000000000e1',
  label: 'ТОВ Вигадка',
}
export const MENU_CONTACT = { id: '00000000-0000-4000-9700-0000000000e2', label: 'Ірина Тестова' }
export const MENU_DEAL = { id: '00000000-0000-4000-9700-0000000000e3', label: 'Ірина — вебінар' }

export const MENU_DIRECTORY: MenuDirectory = {
  products: [MENU_PRODUCT],
  taskTypes: [MENU_TASK_TYPE, MENU_ARCHIVED_TASK_TYPE],
  lostReasons: [
    {
      id: '00000000-0000-4000-9700-0000000000a0',
      name: 'Якість ліда',
      position: 1,
      archivedAt: null,
      reasons: [
        {
          id: MENU_LOST_REASON.id,
          groupId: '00000000-0000-4000-9700-0000000000a0',
          name: MENU_LOST_REASON.name,
          position: 1,
          archivedAt: null,
        },
      ],
    },
  ],
  records: {
    organization: [
      MENU_ORGANIZATION,
      { id: '00000000-0000-4000-9700-0000000000e4', label: 'Альфа' },
    ],
    contact: [MENU_CONTACT],
    deal: [MENU_DEAL],
  },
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
    conditions: { and: [{ field: 'status', op: 'eq', value: 'open' }] },
    unavailableConditions: 0,
    columns: null,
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
  /**
   * Видимости, которые «сервер» разрешает задать автору (по умолчанию — все); другая при
   * создании или смене видимости — 403 PERMISSION_DENIED, прежняя в PATCH — не смена.
   */
  visibilities: SavedFilterVisibility[]
  /** Следующий изменяющий вызов ответит отказом с этим кодом. */
  failNext(code: string): void
}

const refKey = (ref: FavoriteRef) => (ref.kind === 'all' ? 'all' : `${ref.kind}:${ref.id}`)
const sameRef = (a: FavoriteRef, b: FavoriteRef) => refKey(a) === refKey(b)

export function fakeFilterMenuApi(
  filters: SavedFilterResponse[] = [],
  owners: OwnerDirectory = MENU_OWNERS,
  directory: MenuDirectory = MENU_DIRECTORY,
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
  // Порядок «Фільтри» решает API; подставной отдаёт фильтры в порядке, заданном тестом.
  const sorted = (type: SavedFilterType) => ofType(type).map(view)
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

  // Как API (apps/api/src/saved-filters/service.ts): видимость не из `visibilities` — 403 при
  // создании и при смене; прежняя видимость в PATCH — не смена (тикет crm-filters/31); снять
  // project — только с правом на project (тикет crm-filters/41).
  const checkVisibility = (visibility: SavedFilterVisibility | undefined, current?: string) => {
    if (visibility === undefined || visibility === current) return
    const leavesProject = current === 'project' && !fake.visibilities.includes('project')
    if (leavesProject || !fake.visibilities.includes(visibility)) {
      throw new FilterMenuApiError(403, 'PERMISSION_DENIED')
    }
  }

  const fake: FakeFilterMenuApi = {
    saved,
    favoriteRefs,
    pinIds,
    calls,
    visibilities: ['personal', 'team', 'project'],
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
      all: favoriteRefs.some((ref) => ref.kind === 'all'),
    }),
    pins: async (_projectId, type) => pinned(type),
    setFavorite: async (_projectId, target, favorite, type) => {
      const path =
        target.kind === 'all'
          ? '/filter-favorites/all'
          : target.kind === 'filter'
            ? `/filters/${target.id}/favorite`
            : `/filter-favorites/${target.kind}s/${target.id}`
      const tasks = target.kind === 'user' && type === 'tasks' ? '?type=tasks' : ''
      record(favorite ? 'PUT' : 'DELETE', `${path}${tasks}`)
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
      checkVisibility(input.visibility)
      const created = fakeFilter({
        type: input.type,
        name: input.name,
        visibility: input.visibility,
        teamId: input.visibility === 'team' ? (input.teamId ?? MENU_TEAM.id) : null,
        conditions: input.conditions,
        columns: input.columns ?? null,
      })
      saved.push(created)
      return view(created)
    },
    updateFilter: async (_projectId, id, input) => {
      record('PATCH', `/filters/${id}`, input)
      const found = find(id)
      if (!found.canEdit) throw new FilterMenuApiError(403, 'PERMISSION_DENIED')
      checkVisibility(input.visibility, found.visibility)
      Object.assign(found, {
        ...(input.name === undefined ? {} : { name: input.name }),
        ...(input.visibility === undefined ? {} : { visibility: input.visibility }),
        ...(input.conditions === undefined ? {} : { conditions: input.conditions as FilterGroup }),
        ...(input.columns === undefined ? {} : { columns: input.columns }),
      })
      return view(found)
    },
    deleteFilter: async (_projectId, id) => {
      record('DELETE', `/filters/${id}`)
      saved.splice(saved.indexOf(find(id)), 1)
    },
    dealOwners: async () => [...owners.users],
    teams: async () => [...owners.teams],
    products: async () => [...directory.products],
    taskTypes: async () => [...directory.taskTypes],
    lostReasons: async () => structuredClone(directory.lostReasons),
    // Как у API: короче 2 символов — пусто; ищет по началу любого слова названия.
    searchRecords: async (_projectId, kind, query) => {
      const text = query.trim().toLocaleLowerCase()
      if (text.length < 2) return []
      return directory.records[kind].filter((record) =>
        record.label
          .toLocaleLowerCase()
          .split(/\s+/)
          .some((word) => word.startsWith(text)),
      )
    },
    recordLabel: async (_projectId, kind, id) =>
      directory.records[kind].find((record) => record.id === id)?.label ?? null,
  }
  return fake
}
