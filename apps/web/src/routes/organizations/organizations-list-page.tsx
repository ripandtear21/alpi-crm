import type { ProjectAccess } from '@alpi/shared'
import {
  type QueryClient,
  QueryClientProvider,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { OrganizationRecord } from '../../components/contact-form/contacts-api.ts'
import { recordRights } from '../../components/contact-form/record-rights.ts'
import { useFilterOwners, useOwnerOptions } from '../../components/filter-menu/filter-owners.ts'
import { RecordLookupProvider } from '../../components/filter-menu/record-picker.tsx'
import { useContactsApi } from '../../components/organization-form/contacts-api-context.tsx'
import { CreateToolbar } from '../../components/organization-form/create-toolbar.tsx'
import { OrganizationDialog } from '../../components/organization-form/organization-dialog.tsx'
import {
  projectQueryKey,
  useCurrentProject,
  useProjectCode,
} from '../../components/project-switcher/current-project.tsx'
import { useFormat } from '../../format/format-provider.tsx'
import { relatedFilterOptions, useConditionDirectories } from '../deals/list/filter-options.ts'
import { type ListColumnDef, ListView } from '../deals/list/list-view.tsx'
import type { ListsApi, OrganizationRow } from '../deals/list/lists-api.ts'

// Экран «Організації» — список организаций (тикет crm-deals/12): фильтр, сортировка,
// колонки и выгрузка — общие со списком сделок. Зелёная «+ Організація» (тикет
// crm-pipedrive-look/20) открывает окно новой организации; после сохранения организация
// появляется в списке, а рядом с заголовком — сообщение со ссылкой на её карточку.

export function OrganizationsListPage({
  api,
  userId,
  queryClient,
}: {
  api: ListsApi
  userId: string
  queryClient: QueryClient
}) {
  return (
    <QueryClientProvider client={queryClient}>
      <OrganizationsList api={api} userId={userId} />
    </QueryClientProvider>
  )
}

function OrganizationsList({ api, userId }: { api: ListsApi; userId: string }) {
  const { t } = useTranslation('lists')
  const { current } = useCurrentProject()
  if (!current) {
    return (
      <section>
        <h1 className="visually-hidden">{t('organizations.title')}</h1>
        <p>{t('noProject')}</p>
      </section>
    )
  }
  return <OrganizationsListBody key={current.id} api={api} projectId={current.id} userId={userId} />
}

function OrganizationsListBody({
  api,
  projectId,
  userId,
}: {
  api: ListsApi
  projectId: string
  userId: string
}) {
  const { t } = useTranslation('lists')
  const format = useFormat()
  const code = useProjectCode()
  const owners = useOwnerOptions(useFilterOwners(api.menu, projectId))
  // Воронки, этапы и команды — для условий по сделкам организации (тикет crm-filters/22).
  const pipelines = useQuery({
    queryKey: projectQueryKey(projectId, 'lists', 'pipelines'),
    queryFn: () => api.pipelines(projectId),
    retry: false,
  })
  const teams = useQuery({
    queryKey: projectQueryKey(projectId, 'lists', 'teams'),
    queryFn: () => api.menu.teams(projectId),
    retry: false,
  })
  // Товары, типы задач и причины проигрыша — у условий-ссылок (тикет crm-filters/32).
  const directories = useConditionDirectories(api.menu, projectId)
  // Права — тот же запрос, что у ListView: кэш общий, второго запроса нет.
  const access = useQuery({
    queryKey: projectQueryKey(projectId, 'access'),
    queryFn: () => api.access(projectId),
    retry: false,
  })
  const rights = access.data ? recordRights(access.data) : null
  const contactsApi = useContactsApi()
  const queryClient = useQueryClient()
  // Окно «+ Організація» открыто; права — какими были при открытии: отказ в доступе его не меняет.
  const [creating, setCreating] = useState<ProjectAccess | null>(null)
  const [created, setCreated] = useState<OrganizationRecord | null>(null)

  const columns: Record<string, ListColumnDef<OrganizationRow>> = {
    name: {
      key: 'name',
      cell: (row) => (
        <Link to="/p/$code/organizations/$organizationId" params={{ code, organizationId: row.id }}>
          {row.name}
        </Link>
      ),
    },
    address: { key: 'address', cell: (row) => row.address ?? '' },
    website: { key: 'website', cell: (row) => row.website ?? '' },
    // «Власник» (тикет crm-pipedrive-look/46): имя владельца; без владельца — пустая ячейка.
    owner: { key: 'owner', cell: (row) => row.ownerName ?? '' },
    createdAt: { key: 'createdAt', cell: (row) => format.formatDate(row.createdAt) },
    updatedAt: { key: 'updatedAt', cell: (row) => format.formatDate(row.updatedAt) },
  }

  return (
    <>
      {/* Поиск записи у условий-ссылок «Організація», «Угода: Контакт» (тикет crm-filters/32). */}
      <RecordLookupProvider api={api.menu} projectId={projectId}>
        <ListView
          entity="organizations"
          api={api}
          projectId={projectId}
          userId={userId}
          title={t('organizations.title')}
          create={
            <CreateToolbar
              label={rights?.organizationCreate ? t('organizations.new') : null}
              onCreate={() => setCreating(access.data ?? null)}
              created={
                created && (
                  <>
                    {t('organizations.created')}{' '}
                    <Link
                      to="/p/$code/organizations/$organizationId"
                      params={{ code, organizationId: created.id }}
                    >
                      {created.name}
                    </Link>
                  </>
                )
              }
            />
          }
          columns={columns}
          defaultSort="name:asc"
          options={relatedFilterOptions(pipelines.data ?? [], owners, {
            teams: teams.data ?? [],
            ...directories,
          })}
          rowTitle={(row) => row.name}
        />
      </RecordLookupProvider>
      {creating && (
        <OrganizationDialog
          api={contactsApi}
          projectId={projectId}
          permissions={creating.permissions}
          onClose={() => setCreating(null)}
          onSaved={(organization) => {
            setCreating(null)
            setCreated(organization)
            void queryClient.invalidateQueries({
              queryKey: projectQueryKey(projectId, 'lists', 'organizations'),
            })
          }}
        />
      )}
    </>
  )
}
