import type { ProjectAccess } from '@alpi/shared'
import {
  type QueryClient,
  QueryClientProvider,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { type ReactNode, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { ContactFormDialog, contactName } from '../../components/contact-form/contact-form.tsx'
import type { ContactRecord } from '../../components/contact-form/contacts-api.ts'
import { recordRights } from '../../components/contact-form/record-rights.ts'
import { useFilterOwners, useOwnerOptions } from '../../components/filter-menu/filter-owners.ts'
import { RecordLookupProvider } from '../../components/filter-menu/record-picker.tsx'
import { useContactsApi } from '../../components/organization-form/contacts-api-context.tsx'
import { CreateToolbar } from '../../components/organization-form/create-toolbar.tsx'
import {
  projectQueryKey,
  useCurrentProject,
  useProjectCode,
} from '../../components/project-switcher/current-project.tsx'
import { useValueList } from '../../components/value-lists/value-lists-api.tsx'
import { useFormat } from '../../format/format-provider.tsx'
import { EmailLink } from '../../ui/email-link.tsx'
import { PhoneLink } from '../../ui/phone-number.tsx'
import { relatedFilterOptions, useConditionDirectories } from '../deals/list/filter-options.ts'
import { type ListColumnDef, ListView } from '../deals/list/list-view.tsx'
import type { ContactRow, ListsApi } from '../deals/list/lists-api.ts'

// Экран «Контакти» — список контактов (тикет crm-deals/12): охват роли соблюдает сервер,
// фильтр, сортировка, колонки и выгрузка — общие со списком сделок. Зелёная «+ Людина»
// (тикет crm-pipedrive-look/20) открывает форму нового контакта; как в Pipedrive, после
// сохранения контакт появляется в списке, а рядом с заголовком — сообщение со ссылкой на его
// карточку. Колонки по умолчанию — как в Pipedrive (тикет crm-pipedrive-look/19): закрытые и
// открытые сделки, дата следующей задачи и «Власник».

/**
 * Текст, который может сжаться с многоточием, чтобы колонки по умолчанию поместились на экране
 * (.list-shrink в deals/list/lists.css, тикет crm-pipedrive-look/84); целиком — в подсказке.
 */
const shrink = (text: string, content: ReactNode = text) => (
  <span className="list-shrink" title={text}>
    {content}
  </span>
)

export function ContactsListPage({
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
      <ContactsList api={api} userId={userId} />
    </QueryClientProvider>
  )
}

function ContactsList({ api, userId }: { api: ListsApi; userId: string }) {
  const { t } = useTranslation('lists')
  const { current } = useCurrentProject()
  if (!current) {
    return (
      <section>
        <h1 className="visually-hidden">{t('contacts.title')}</h1>
        <p>{t('noProject')}</p>
      </section>
    )
  }
  return <ContactsListBody key={current.id} api={api} projectId={current.id} userId={userId} />
}

function ContactsListBody({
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
  // Воронки, этапы и команды — для условий по сделкам контакта (тикет crm-filters/22).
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
  const languages = useValueList(projectId, 'contactLanguages')
  const queryClient = useQueryClient()
  // Окно «+ Людина» открыто; права — какими были при открытии: отказ в доступе его не меняет.
  const [creating, setCreating] = useState<ProjectAccess | null>(null)
  const [created, setCreated] = useState<ContactRecord | null>(null)
  const name = (row: ContactRow) => [row.firstName, row.lastName].filter(Boolean).join(' ')
  const count = (value: number | undefined) =>
    value === undefined ? '' : format.formatNumber(value)

  const columns: Record<string, ListColumnDef<ContactRow>> = {
    name: {
      key: 'name',
      cell: (row) =>
        shrink(
          name(row),
          <Link to="/p/$code/contacts/$contactId" params={{ code, contactId: row.id }}>
            {name(row)}
          </Link>,
        ),
    },
    phone: { key: 'phone', cell: (row) => (row.phone ? <PhoneLink value={row.phone} /> : '') },
    email: {
      key: 'email',
      cell: (row) => (row.email ? shrink(row.email, <EmailLink value={row.email} />) : ''),
    },
    organization: {
      key: 'organization',
      cell: (row) =>
        row.organizationId && row.organizationName
          ? shrink(
              row.organizationName,
              <Link
                to="/p/$code/organizations/$organizationId"
                params={{ code, organizationId: row.organizationId }}
              >
                {row.organizationName}
              </Link>,
            )
          : '',
    },
    language: {
      key: 'language',
      cell: (row) => (row.language ? shrink(languages.name(row.language)) : ''),
    },
    jobTitle: { key: 'jobTitle', cell: (row) => (row.jobTitle ? shrink(row.jobTitle) : '') },
    birthday: {
      key: 'birthday',
      cell: (row) => (row.birthday ? format.formatDate(row.birthday) : ''),
    },
    possibleDuplicate: {
      key: 'possibleDuplicate',
      cell: (row) => (row.possibleDuplicate ? t('filter.yes') : ''),
    },
    createdAt: { key: 'createdAt', cell: (row) => format.formatDate(row.createdAt) },
    updatedAt: { key: 'updatedAt', cell: (row) => format.formatDate(row.updatedAt) },
    // Как в Pipedrive (тикет crm-pipedrive-look/19): сделки и задачи в охвате пользователя
    // считает сервер; колонки, которых он не считал, — пустые.
    // Числа — по правому краю вместе с заголовком (тикет crm-pipedrive-look/59).
    closedDeals: { key: 'closedDeals', numeric: true, cell: (row) => count(row.closedDeals) },
    openDeals: { key: 'openDeals', numeric: true, cell: (row) => count(row.openDeals) },
    nextTaskDate: {
      key: 'nextTaskDate',
      cell: (row) =>
        row.nextTaskDate ? (
          <time dateTime={row.nextTaskDate}>{format.formatDate(row.nextTaskDate)}</time>
        ) : row.nextTaskUndated ? (
          t('nextTaskUndated')
        ) : (
          ''
        ),
    },
    // «Власник»: имя владельца контакта; без владельца — пустая ячейка.
    owner: { key: 'owner', cell: (row) => (row.ownerName ? shrink(row.ownerName) : '') },
  }

  return (
    <>
      {/* Поиск записи у условий-ссылок «Організація», «Угода: Контакт» (тикет crm-filters/32). */}
      <RecordLookupProvider api={api.menu} projectId={projectId}>
        <ListView
          entity="contacts"
          api={api}
          projectId={projectId}
          userId={userId}
          title={t('contacts.title')}
          create={
            <CreateToolbar
              label={rights?.contactCreate ? t('contacts.new') : null}
              onCreate={() => setCreating(access.data ?? null)}
              created={
                created && (
                  <>
                    {t('contacts.created')}{' '}
                    <Link
                      to="/p/$code/contacts/$contactId"
                      params={{ code, contactId: created.id }}
                    >
                      {contactName(created)}
                    </Link>
                  </>
                )
              }
            />
          }
          columns={columns}
          defaultSort="createdAt:desc"
          options={relatedFilterOptions(pipelines.data ?? [], owners, {
            teams: teams.data ?? [],
            ...directories,
          })}
          rowTitle={name}
        />
      </RecordLookupProvider>
      {creating && (
        <ContactFormDialog
          api={contactsApi}
          projectId={projectId}
          contact={null}
          permissions={creating.permissions}
          canCreateOrganization={recordRights(creating).organizationCreate}
          onClose={() => setCreating(null)}
          onSaved={(contact) => {
            setCreating(null)
            setCreated(contact)
            void queryClient.invalidateQueries({
              queryKey: projectQueryKey(projectId, 'lists', 'contacts'),
            })
          }}
        />
      )}
    </>
  )
}
