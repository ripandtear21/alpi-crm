import type { FavoriteTarget } from '@alpi/shared'
import { type QueryKey, useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { projectQueryKey } from '../project-switcher/current-project.tsx'
import type { FilterMenuApi } from './filter-menu-api.ts'

// Люди фильтров по ответственному (тикет crm-build/28): кроме действующих участников — отключённые,
// за которыми ещё есть записи, с пометкой. «Кому назначить» — те же люди без отключённых: запрос за
// ними один.

type Person = Pick<FavoriteTarget, 'name' | 'disabled'>

/** Имя для списка: у отключённого — с пометкой. */
export function useOwnerLabel(): (person: Person) => string {
  const { t } = useTranslation('filters')
  return (person) =>
    person.disabled ? t('menu.disabledOwner', { name: person.name }) : person.name
}

type OwnersMenu = Pick<FilterMenuApi, 'dealOwners'>

/** Запрос людей проекта: ключ кэша и источник. */
export interface OwnersQuery {
  queryKey: QueryKey
  queryFn: () => Promise<FavoriteTarget[]>
}

/** Общий запрос людей фильтра и «кому назначить». */
export const filterOwnersQuery = (menu: OwnersMenu, projectId: string): OwnersQuery => ({
  queryKey: projectQueryKey(projectId, 'filter-owners'),
  queryFn: () => menu.dealOwners(projectId),
})

const withoutDisabled = (owners: FavoriteTarget[]) => owners.filter((owner) => !owner.disabled)

/** Люди «Власники» сделок, контактов и организаций; пока ответа нет — пусто. */
export function useFilterOwners(
  menu: OwnersMenu,
  projectId: string,
  enabled = true,
): readonly FavoriteTarget[] {
  const owners = useQuery({ ...filterOwnersQuery(menu, projectId), retry: false, enabled })
  return owners.data ?? []
}

/** Кому назначить запись: люди запроса `query` без отключённых; undefined — ответа ещё нет. */
export function useAssignees(query: OwnersQuery, enabled = true): FavoriteTarget[] | undefined {
  return useQuery({ ...query, retry: false, enabled, select: withoutDisabled }).data
}

/** Те же люди для вариантов условий: имена — с пометкой. */
export function useOwnerOptions(owners: readonly FavoriteTarget[]): { id: string; name: string }[] {
  const label = useOwnerLabel()
  return owners.map((owner) => ({ id: owner.id, name: label(owner) }))
}
