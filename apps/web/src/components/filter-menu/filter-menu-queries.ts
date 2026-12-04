import type { SavedFilterType } from '@alpi/shared'
import { useQuery } from '@tanstack/react-query'
import type { FilterMenuApi } from './filter-menu-api.ts'

// Запросы меню «Фільтр» в кэше TanStack Query: фильтры, «Обране» и закреплённые одной сущности
// лежат под общим ключом — изменение звёздочки, булавки, порядка или сохранение фильтра
// обновляет их разом (invalidateQueries по filterMenuKeys.all).

export const filterMenuKeys = {
  all: (projectId: string, type: SavedFilterType) => ['filter-menu', projectId, type] as const,
  filters: (projectId: string, type: SavedFilterType) =>
    [...filterMenuKeys.all(projectId, type), 'filters'] as const,
  favorites: (projectId: string, type: SavedFilterType) =>
    [...filterMenuKeys.all(projectId, type), 'favorites'] as const,
  pins: (projectId: string, type: SavedFilterType) =>
    [...filterMenuKeys.all(projectId, type), 'pins'] as const,
}

/** Запрос видимых фильтров сущности — тот же у меню, строки закреплённых и «Додати умову». */
export function savedFiltersQuery(api: FilterMenuApi, projectId: string, type: SavedFilterType) {
  return {
    queryKey: filterMenuKeys.filters(projectId, type),
    queryFn: () => api.filters(projectId, type),
  }
}

export function useSavedFilters(api: FilterMenuApi, projectId: string, type: SavedFilterType) {
  return useQuery(savedFiltersQuery(api, projectId, type))
}
