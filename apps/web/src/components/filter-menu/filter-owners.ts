import type { FavoriteTarget } from '@alpi/shared'
import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { projectQueryKey } from '../project-switcher/current-project.tsx'
import type { FilterMenuApi } from './filter-menu-api.ts'

// Люди фильтров по ответственному (тикет crm-build/28): кроме действующих участников — отключённые,
// за которыми ещё есть записи, с пометкой. Отдельно от списков «кому назначить»: там отключённых нет.

type Person = Pick<FavoriteTarget, 'name' | 'disabled'>

/** Имя для списка: у отключённого — с пометкой. */
export function useOwnerLabel(): (person: Person) => string {
  const { t } = useTranslation('filters')
  return (person) =>
    person.disabled ? t('menu.disabledOwner', { name: person.name }) : person.name
}

/** Люди «Власники» сделок, контактов и организаций; пока ответа нет — пусто. */
export function useFilterOwners(
  menu: Pick<FilterMenuApi, 'dealOwners'>,
  projectId: string,
  enabled = true,
): readonly FavoriteTarget[] {
  const owners = useQuery({
    queryKey: projectQueryKey(projectId, 'filter-owners'),
    queryFn: () => menu.dealOwners(projectId),
    retry: false,
    enabled,
  })
  return owners.data ?? []
}

/** Те же люди для вариантов условий: имена — с пометкой. */
export function useOwnerOptions(owners: readonly FavoriteTarget[]): { id: string; name: string }[] {
  const label = useOwnerLabel()
  return owners.map((owner) => ({ id: owner.id, name: label(owner) }))
}
