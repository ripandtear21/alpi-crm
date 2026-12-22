import { useQuery } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import type { ContactsApi } from '../../../components/contact-form/contacts-api.ts'
import { projectQueryKey } from '../../../components/project-switcher/current-project.tsx'
import type { TimelineItem } from '../../../components/timeline/timeline-api.ts'

// Смена организации в ленте контакта (тикет crm-pipedrive-look/70): в истории лежат id, название
// берётся запросом самой организации (`GET /v1/organizations/:id`) — с правами того, кто
// смотрит. Организация в корзине, удалённая или закрытая — «інша організація», без названия; то же —
// пока этот экран не получил ответ: в кэше может лежать название, открытое раньше или другому
// пользователю этой вкладки.

type Change = NonNullable<TimelineItem['change']>

interface OrganizationSource {
  api: Pick<ContactsApi, 'organization'>
  projectId: string
  /** Право «організації: бачити»; без него название не запрашивается. */
  canView: boolean
}

/** Описание смены организации; другое поле — null, и лента показывает строку по-своему. */
export function useDescribeOrganizationChange(
  source: OrganizationSource,
): (change: Change) => ReactNode | null {
  const { t } = useTranslation('timeline')
  return ({ field, before, after }) => {
    if (field !== 'organizationId') return null
    const shown = (id: unknown) =>
      typeof id === 'string' && id !== '' ? <OrganizationName {...source} id={id} /> : '—'
    return (
      <>
        {t('fields.organizationId')}: <b>{shown(before)}</b> → <b>{shown(after)}</b>
      </>
    )
  }
}

function OrganizationName({ api, projectId, canView, id }: OrganizationSource & { id: string }) {
  const { t } = useTranslation('timeline')
  // Тот же ключ, что у поля «Організація» и карточки организации: ответ один и тот же.
  const organization = useQuery({
    queryKey: projectQueryKey(projectId, 'organization', id),
    queryFn: () => api.organization(projectId, id),
    enabled: canView,
    retry: false,
    refetchOnMount: 'always',
  })
  // isFetchedAfterMount: ответ получен после появления строки, а не взят из кэша. isSuccess: после
  // отказа (организацию удалили) в data остаётся старый ответ.
  const known = canView && organization.isFetchedAfterMount && organization.isSuccess
  return known ? organization.data.name : t('values.organization')
}
