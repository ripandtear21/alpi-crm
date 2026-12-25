import { can } from '@alpi/shared'
import {
  type QueryClient,
  QueryClientProvider,
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  projectQueryKey,
  useCurrentProject,
  useProjectCode,
} from '../../components/project-switcher/current-project.tsx'
import { useFormat } from '../../format/format-provider.tsx'
import { useOfflineText } from '../../offline.ts'
import { Button } from '../../ui/button.tsx'
import { Dialog } from '../../ui/dialog.tsx'
import { Notice, Skeleton } from '../../ui/feedback.tsx'
import { Tabs } from '../../ui/tabs.tsx'
import {
  type ListsApi,
  ListsApiError,
  type TrashItem,
  type TrashRecordType,
  type TrashType,
} from '../deals/list/lists-api.ts'
import '../deals/list/lists.css'

// Настройки → «Кошик» (тикет crm-deals/12): удалённые сделки, контакты и организации по
// вкладкам; восстановить (право «Кошик: змінювати») и удалить окончательно (право «Кошик:
// видаляти»). Охват роли соблюдает сервер; кнопки без права скрыты. Через 30 дней запись
// удаляется сама — колонка «Остаточне видалення» показывает когда.
//
// Задачи (тикет crm-tasks/04) — своя вкладка «Задачі»: видна с правом «Задачі: бачити»;
// восстановление и окончательное удаление — `/v1/tasks/:id/restore` и `…/permanent`.
//
// Заметки и файлы (тикет crm-history/02; в корзину их кладут откат операции и ключ API) — свои
// вкладки со ссылкой на запись, к которой они относятся. Вкладки видны, если роль видит хотя бы
// один вид записей; какие именно заметки и файлы показать, решает сервер по их записи. Файлы бывают и у
// задачи (тикет crm-pipedrive-sync/46): своего адреса у неё нет, поэтому она названа без ссылки.

const TYPES: TrashType[] = ['deal', 'contact', 'organization', 'task', 'note', 'file']

const RESOURCE_OF = {
  deal: 'deals',
  contact: 'contacts',
  organization: 'organizations',
} as const satisfies Record<TrashRecordType, string>
const RECORD_TYPES = Object.keys(RESOURCE_OF) as TrashRecordType[]

export function TrashPage({ api, queryClient }: { api: ListsApi; queryClient: QueryClient }) {
  return (
    <QueryClientProvider client={queryClient}>
      <Trash api={api} />
    </QueryClientProvider>
  )
}

function Trash({ api }: { api: ListsApi }) {
  const { t } = useTranslation('lists')
  const { current } = useCurrentProject()
  if (!current) {
    return (
      <section>
        <h1>{t('trash.title')}</h1>
        <p>{t('noProject')}</p>
      </section>
    )
  }
  return <TrashBody key={current.id} api={api} projectId={current.id} />
}

function TrashBody({ api, projectId }: { api: ListsApi; projectId: string }) {
  const { t } = useTranslation('lists')
  const access = useQuery({
    queryKey: projectQueryKey(projectId, 'access'),
    queryFn: () => api.access(projectId),
    retry: false,
  })
  if (access.isPending) {
    return (
      <section>
        <h1>{t('trash.title')}</h1>
        <Skeleton />
      </section>
    )
  }
  const permissions = access.data?.permissions
  if (!permissions || !can(permissions, 'trash', 'view')) {
    return (
      <section>
        <h1>{t('trash.title')}</h1>
        <Notice kind="alert">{t('trash.noAccess')}</Notice>
      </section>
    )
  }
  const sees = (type: TrashRecordType) => can(permissions, RESOURCE_OF[type], 'view')
  const visible = TYPES.filter((type) => {
    const tasks = can(permissions, 'tasks', 'view')
    if (type === 'task') return tasks
    if (type === 'note') return RECORD_TYPES.some(sees)
    if (type === 'file') return tasks || RECORD_TYPES.some(sees)
    return sees(type)
  })
  return (
    <section>
      <h1>{t('trash.title')}</h1>
      <Tabs
        label={t('trash.title')}
        tabs={visible.map((type) => ({
          id: type,
          label: t(`trash.types.${type}`),
          content: (
            <TrashTab
              api={api}
              projectId={projectId}
              type={type}
              canRestore={can(permissions, 'trash', 'edit')}
              canPurge={can(permissions, 'trash', 'delete')}
            />
          ),
        }))}
      />
    </section>
  )
}

function TrashTab({
  api,
  projectId,
  type,
  canRestore,
  canPurge,
}: {
  api: ListsApi
  projectId: string
  type: TrashType
  canRestore: boolean
  canPurge: boolean
}) {
  const { t } = useTranslation('lists')
  const offlineText = useOfflineText()
  const format = useFormat()
  const queryClient = useQueryClient()
  const [notice, setNotice] = useState<{ kind: 'status' | 'alert'; text: string } | null>(null)
  const [purging, setPurging] = useState<TrashItem | null>(null)
  const key = projectQueryKey(projectId, 'trash', type)
  const items = useInfiniteQuery({
    queryKey: key,
    queryFn: ({ pageParam }) => api.trash(projectId, type, pageParam ?? undefined),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    retry: false,
  })
  const rows = items.data?.pages.flatMap((page) => page.items) ?? []
  const attached = type === 'note' || type === 'file'

  function failure(error: unknown): string {
    if (!(error instanceof ListsApiError)) return offlineText(error) ?? t('trash.errors.unknown')
    if (error.status === 403) return t('trash.errors.PERMISSION_DENIED')
    return t(`trash.errors.${error.code}` as 'trash.errors.unknown', {
      defaultValue: t('trash.errors.unknown'),
    })
  }

  async function act(item: TrashItem, action: 'restore' | 'purge') {
    setNotice(null)
    try {
      let text: string
      if (action === 'restore') {
        const { returnedDeals } = await api.restore(projectId, item)
        text = t('trash.restored', { title: item.title })
        // Контакт вернулся в сделки, которые оставались без него (тикет crm-deals/21).
        if (returnedDeals > 0) text += ` ${t('trash.returnedDeals', { count: returnedDeals })}`
      } else {
        await api.purge(projectId, item)
        text = t('trash.purged', { title: item.title })
      }
      setNotice({ kind: 'status', text })
      // Восстановленная запись снова в списках и на канбане.
      void queryClient.invalidateQueries({ queryKey: projectQueryKey(projectId) })
    } catch (error) {
      setNotice({ kind: 'alert', text: failure(error) })
    }
  }

  if (items.isPending) return <Skeleton />
  if (items.isError) return <Notice kind="alert">{failure(items.error)}</Notice>

  return (
    <div className="trash-tab">
      {notice && <Notice kind={notice.kind}>{notice.text}</Notice>}
      {rows.length === 0 ? (
        <p>{t('trash.empty')}</p>
      ) : (
        <div className="ui-table-wrap">
          <table className="ui-table trash-table">
            <caption className="visually-hidden">
              {t('trash.caption')} — {t(`trash.types.${type}`)}
            </caption>
            <thead>
              <tr>
                <th scope="col">{attached ? t(`trash.attachedName.${type}`) : t('trash.name')}</th>
                {attached && <th scope="col">{t('trash.record')}</th>}
                <th scope="col">{t('trash.deletedAt')}</th>
                <th scope="col">{t('trash.deletedBy')}</th>
                <th scope="col">{t('trash.purgeAt')}</th>
                {(canRestore || canPurge) && (
                  <th scope="col" className="trash-table__actions">
                    {t('trash.actions')}
                  </th>
                )}
              </tr>
            </thead>
            <tbody>
              {rows.map((item) => (
                <tr key={item.id}>
                  <td>{item.title}</td>
                  {attached && <td>{item.record && <RecordLink record={item.record} />}</td>}
                  <td>{format.formatDateTime(item.deletedAt)}</td>
                  <td>{item.deletedByName ?? ''}</td>
                  <td>{format.formatDate(item.purgeAt)}</td>
                  {(canRestore || canPurge) && (
                    <td className="trash-table__actions">
                      <div className="trash-actions">
                        {canRestore && (
                          <Button size="sm" onClick={() => void act(item, 'restore')}>
                            {t('trash.restore')}
                          </Button>
                        )}
                        {canPurge && (
                          <Button size="sm" variant="danger" onClick={() => setPurging(item)}>
                            {t('trash.purge')}
                          </Button>
                        )}
                      </div>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {items.hasNextPage && (
        <Button
          size="sm"
          disabled={items.isFetchingNextPage}
          onClick={() => void items.fetchNextPage()}
        >
          {t('more')}
        </Button>
      )}
      {purging && (
        <Dialog
          open
          onClose={() => setPurging(null)}
          title={t('trash.purge')}
          footer={
            <>
              <Button variant="quiet" onClick={() => setPurging(null)}>
                {t('saved.cancel')}
              </Button>
              <Button
                variant="danger"
                onClick={() => {
                  const item = purging
                  setPurging(null)
                  void act(item, 'purge')
                }}
              >
                {t('trash.purge')}
              </Button>
            </>
          }
        >
          <p>{t('trash.purgeConfirm', { title: purging.title })}</p>
          {purging.type === 'contact' && <p>{t('trash.purgeContactDeals')}</p>}
          {(purging.registrations ?? 0) > 0 && (
            <p>{t('trash.purgeRegistrations', { count: purging.registrations })}</p>
          )}
          {purging.registrationsHidden && <p>{t('trash.purgeRegistrationsHidden')}</p>}
        </Dialog>
      )}
    </div>
  )
}

/** Ссылка на карточку записи, к которой относятся заметка или файл. */
function RecordLink({ record }: { record: NonNullable<TrashItem['record']> }) {
  const { t } = useTranslation('lists')
  const code = useProjectCode()
  const label = t(`trash.recordTypes.${record.type}`)
  switch (record.type) {
    case 'deal':
      return (
        <Link to="/p/$code/deals/$dealId" params={{ code, dealId: record.id }}>
          {label}
        </Link>
      )
    case 'contact':
      return (
        <Link to="/p/$code/contacts/$contactId" params={{ code, contactId: record.id }}>
          {label}
        </Link>
      )
    case 'organization':
      return (
        <Link
          to="/p/$code/organizations/$organizationId"
          params={{ code, organizationId: record.id }}
        >
          {label}
        </Link>
      )
    case 'task':
      return label
  }
}
