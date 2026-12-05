import {
  CUSTOM_FIELD_PREFIX,
  type PipelineSummary,
  type ProjectAccess,
  SORTABLE_COLUMNS,
} from '@alpi/shared'
import {
  type QueryClient,
  QueryClientProvider,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { formatMoney } from '../../../components/deal-card/deal-card.tsx'
import { RecordLookupProvider } from '../../../components/filter-menu/record-picker.tsx'
import {
  projectQueryKey,
  useCurrentProject,
  useProjectCode,
} from '../../../components/project-switcher/current-project.tsx'
import { Button } from '../../../ui/button.tsx'
import { allowedBulkActions, BulkDialog } from './bulk-dialog.tsx'
import { dealFilterOptions, nextTaskFilter, useConditionDirectories } from './filter-options.ts'
import {
  EMPTY_MENU_STATE,
  hasMenuSearch,
  type KanbanMenuSearch,
  type ListMenuSearch,
  type ListMenuState,
  menuSearchOf,
  menuStateFromSearch,
} from './list-selection.ts'
import {
  type ListColumnDef,
  ListView,
  type ListViewState,
  type SelectionActions,
} from './list-view.tsx'
import type { DealRow, ListOwner, ListScope, ListsApi } from './lists-api.ts'
import { NextTaskCell } from './next-task-cell.tsx'
import { UahTotal } from './uah-total.tsx'

// Экран «Угоди — список» (тикет crm-deals/12): та же выдача API, что у канбана, со всеми
// статусами; меню «Фільтр», воронка и быстрые условия (тикет crm-filters/08), сортировка, выбор
// колонок, выгрузка и массовые действия.

// Выбор меню и сортировка — в адресе (тикеты crm-filters/12, 08): возврат из карточки сделки
// кнопкой «назад» открывает тот же список. Последний выбор — ещё и в памяти браузера на
// пользователя и проект: адрес без параметров открывает список с ним.

/** Параметры адреса списка: выбор меню «Фільтр» (тикет crm-filters/08), этап и сортировка. */
export interface DealsListSearch extends ListMenuSearch {
  /** Этап из ссылки колонки канбана: становится быстрым условием. */
  stage?: string
  sort?: string
}

type OnSearchChange = ((search: DealsListSearch) => void) | undefined

const DEFAULT_SORT = 'stageChangedAt:desc'
const MENU_STORAGE_KEY = 'alpi.list.filter'

const menuStorageKey = (userId: string, projectId: string) =>
  `${MENU_STORAGE_KEY}.${userId}.${projectId}.deals`

/**
 * Выбор из памяти браузера: параметры адреса (ListMenuSearch). Запись до тикета crm-filters/08 —
 * дерево условий (`{"and": …}`): оно открывается незбереженим фильтром.
 */
function storedMenu(userId: string, projectId: string): ListMenuState {
  try {
    const raw = window.localStorage.getItem(menuStorageKey(userId, projectId))
    const stored: unknown = raw ? JSON.parse(raw) : null
    if (typeof stored !== 'object' || stored === null) return EMPTY_MENU_STATE
    if ('and' in stored || 'or' in stored) {
      return menuStateFromSearch('deals', { filter: JSON.stringify(stored) })
    }
    const search: ListMenuSearch = {}
    for (const key of ['filter_id', 'owner', 'team', 'pipeline', 'q', 'filter'] as const) {
      const value = (stored as Record<string, unknown>)[key]
      if (typeof value === 'string') search[key] = value
    }
    return menuStateFromSearch('deals', search)
  } catch {
    return EMPTY_MENU_STATE
  }
}

function storeMenu(userId: string, projectId: string, menu: ListMenuState) {
  try {
    const key = menuStorageKey(userId, projectId)
    const search = menuSearchOf(menu)
    if (Object.keys(search).length > 0) window.localStorage.setItem(key, JSON.stringify(search))
    else window.localStorage.removeItem(key)
  } catch {
    // Не запомнили — выбор остаётся в адресе.
  }
}

/** Выбор при открытии: параметры адреса важнее; без них — последний выбор из памяти. */
function initialMenu(search: DealsListSearch, userId: string, projectId: string): ListMenuState {
  return hasMenuSearch(search)
    ? menuStateFromSearch('deals', search)
    : storedMenu(userId, projectId)
}

/** Сортировка из адреса; негодная (старая закладка) — по умолчанию. */
function sortFromSearch(sort: string | undefined): string {
  const [column, direction, ...rest] = (sort ?? '').split(':')
  const known: readonly string[] = SORTABLE_COLUMNS.deals
  const valid =
    column !== undefined &&
    rest.length === 0 &&
    (direction === 'asc' || direction === 'desc') &&
    (known.includes(column) || column.startsWith(CUSTOM_FIELD_PREFIX))
  return valid ? `${column}:${direction}` : DEFAULT_SORT
}

/**
 * Параметры канбана с выбором списка: тот же выбор меню, воронка и быстрые условия. Незбережений
 * фильтр передаётся и пустым (без сохранённого фильтра): иначе канбан до тикета crm-filters/19
 * подставил бы свой последний выбор вместо выбора списка.
 */
function kanbanSearch(menu: ListMenuState): KanbanMenuSearch {
  const search = menuSearchOf(menu)
  return search.filter_id === undefined && search.filter === undefined
    ? { ...search, filter: JSON.stringify(menu.tree) }
    : search
}

/** Параметры адреса списка по виду. */
function searchOfView(view: ListViewState): DealsListSearch {
  return {
    ...menuSearchOf(view.menu),
    ...(view.sort !== DEFAULT_SORT ? { sort: view.sort } : {}),
  }
}

export function DealsListPage({
  api,
  userId,
  queryClient,
  search,
  onSearchChange,
}: {
  api: ListsApi
  userId: string
  queryClient: QueryClient
  search: DealsListSearch
  /** Фильтр или сортировка изменились: адрес меняется без новой записи истории. */
  onSearchChange?: (search: DealsListSearch) => void
}) {
  return (
    <QueryClientProvider client={queryClient}>
      <DealsList api={api} userId={userId} search={search} onSearchChange={onSearchChange} />
    </QueryClientProvider>
  )
}

function DealsList({
  api,
  userId,
  search,
  onSearchChange,
}: {
  api: ListsApi
  userId: string
  search: DealsListSearch
  onSearchChange: OnSearchChange
}) {
  const { t } = useTranslation('lists')
  const { current } = useCurrentProject()
  if (!current) {
    return (
      <section>
        <h1>{t('deals.title')}</h1>
        <p>{t('noProject')}</p>
      </section>
    )
  }
  return (
    <DealsListBody
      key={current.id}
      api={api}
      projectId={current.id}
      userId={userId}
      search={search}
      onSearchChange={onSearchChange}
    />
  )
}

function DealsListBody({
  api,
  projectId,
  userId,
  search,
  onSearchChange,
}: {
  api: ListsApi
  projectId: string
  userId: string
  search: DealsListSearch
  onSearchChange: OnSearchChange
}) {
  const { t, i18n } = useTranslation('lists')
  const { t: tDeals } = useTranslation('deals')
  const code = useProjectCode()
  // Вид, с которым открылся ListView (его состояние живёт в нём), и показанный выбор — для ссылки
  // «Канбан» и памяти браузера.
  const [opened, setOpened] = useState<ListViewState>(() => ({
    menu: initialMenu(search, userId, projectId),
    sort: sortFromSearch(search.sort),
  }))
  const [shown, setShown] = useState<ListViewState>(opened)
  // Сброс вида пересоздаёт ListView: выбор и сортировка живут в его состоянии.
  const [generation, setGeneration] = useState(0)
  // Адрес, который экран записал сам: другой адрес на том же экране — переход по ссылке.
  const written = useRef<string | null>(null)

  useEffect(() => storeMenu(userId, projectId, shown.menu), [userId, projectId, shown.menu])

  // Адрес сменился без нового экрана («Угоди → список» из меню, ссылка с выбором): ссылка с
  // выбором открывает его, адрес без выбора получает текущий выбор.
  const searchKey = JSON.stringify(search)
  // biome-ignore lint/correctness/useExhaustiveDependencies: реакция только на смену адреса
  useEffect(() => {
    if (written.current === null) {
      written.current = searchKey
      // Выбор из памяти браузера — в адрес, чтобы «назад» и закладка вернули его же.
      if (!hasMenuSearch(search)) write(opened)
      return
    }
    if (searchKey === written.current) return
    if (hasMenuSearch(search)) {
      const next = { menu: menuStateFromSearch('deals', search), sort: sortFromSearch(search.sort) }
      setOpened(next)
      setShown(next)
      setGeneration((n) => n + 1)
      written.current = searchKey
    } else write(shown)
  }, [searchKey])

  function write(view: ListViewState) {
    const next = searchOfView(view)
    written.current = JSON.stringify(next)
    onSearchChange?.(next)
  }

  function changeView(view: ListViewState) {
    setShown(view)
    write(view)
  }

  /**
   * Сервер отказал в выдаче. Вид, с которым список открылся (адрес, память браузера), мог
   * устареть — условие или сортировка по полю, которое убрали в архив или скрыли от роли: такой
   * вид молча сбрасывается, как негодный фильтр в адресе, иначе список не открылся бы, пока
   * память не очистят. Вид, который пользователь собрал сам, остаётся с сообщением об ошибке.
   */
  function rejectView(view: ListViewState) {
    if (view.menu !== opened.menu || view.sort !== opened.sort) return
    if (Object.keys(menuSearchOf(view.menu)).length === 0 && view.sort === DEFAULT_SORT) return
    const reset = { menu: EMPTY_MENU_STATE, sort: DEFAULT_SORT }
    setOpened(reset)
    setShown(reset)
    setGeneration((n) => n + 1)
    write(reset)
  }
  const pipelines = useQuery({
    queryKey: projectQueryKey(projectId, 'lists', 'pipelines'),
    queryFn: () => api.pipelines(projectId),
    retry: false,
  })
  const owners = useQuery({
    queryKey: projectQueryKey(projectId, 'lists', 'owners'),
    queryFn: () => api.owners(projectId),
    retry: false,
  })
  // Команды — у условия «належить команді» (тот же запрос, что у меню «Фільтр» списка).
  const teams = useQuery({
    queryKey: projectQueryKey(projectId, 'lists', 'teams'),
    queryFn: () => api.menu.teams(projectId),
    retry: false,
  })
  const lostReasons = useQuery({
    queryKey: projectQueryKey(projectId, 'lists', 'lost-reasons'),
    queryFn: () => api.lostReasons(projectId),
    retry: false,
  })

  const pipelineName = new Map<string, string>()
  const stageName = new Map<string, string>()
  for (const p of pipelines.data ?? []) {
    pipelineName.set(p.id, p.name)
    for (const s of p.stages) stageName.set(s.id, s.name)
  }
  const reasonName = new Map<string, string>()
  for (const group of lostReasons.data ?? []) {
    for (const reason of group.reasons) reasonName.set(reason.id, reason.name)
  }
  const date = new Intl.DateTimeFormat(i18n.language, { dateStyle: 'short' })
  const at = (value: string | null) => (value ? date.format(new Date(value)) : '')

  const columns: Record<string, ListColumnDef<DealRow>> = {
    title: {
      key: 'title',
      cell: (row) => (
        <Link to="/p/$code/deals/$dealId" params={{ code, dealId: row.id }}>
          {row.title}
        </Link>
      ),
    },
    pipeline: { key: 'pipeline', cell: (row) => pipelineName.get(row.pipelineId) ?? '' },
    stage: { key: 'stage', cell: (row) => stageName.get(row.stageId) ?? '' },
    status: { key: 'status', cell: (row) => t(`values.status.${row.status}`) },
    amount: {
      key: 'amount',
      numeric: true,
      cell: (row) => formatMoney(row.amount, row.currency, i18n.language),
    },
    currency: { key: 'currency', cell: (row) => row.currency },
    owner: { key: 'owner', cell: (row) => row.ownerName ?? t('queue') },
    contact: {
      key: 'contact',
      cell: (row) =>
        row.contactName ? (
          <Link
            to="/p/$code/contacts/$contactId"
            params={{ code, contactId: row.primaryContactId }}
          >
            {row.contactName}
          </Link>
        ) : (
          ''
        ),
    },
    organization: {
      key: 'organization',
      cell: (row) =>
        row.organizationId && row.organizationName ? (
          <Link
            to="/p/$code/organizations/$organizationId"
            params={{ code, organizationId: row.organizationId }}
          >
            {row.organizationName}
          </Link>
        ) : (
          ''
        ),
    },
    createdAt: { key: 'createdAt', cell: (row) => at(row.createdAt) },
    stageChangedAt: { key: 'stageChangedAt', cell: (row) => at(row.stageChangedAt) },
    wonAt: { key: 'wonAt', cell: (row) => at(row.wonAt) },
    lostAt: { key: 'lostAt', cell: (row) => at(row.lostAt) },
    lostReason: {
      key: 'lostReason',
      cell: (row) => (row.lostReasonId ? (reasonName.get(row.lostReasonId) ?? '') : ''),
    },
    archivedAt: { key: 'archivedAt', cell: (row) => at(row.archivedAt) },
    nextTask: {
      key: 'nextTask',
      label: tDeals('nextTask.title'),
      cell: (row) => (
        <NextTaskCell
          nextTask={row.nextTask}
          projectId={projectId}
          currentUserId={userId}
          deal={row}
        />
      ),
    },
  }

  const nextTask = nextTaskFilter({
    field: tDeals('nextTask.title'),
    state: (state) => tDeals(`nextTask.state.${state}`),
  })
  const directories = useConditionDirectories(api.menu, projectId)
  const options = {
    ...dealFilterOptions(pipelines.data ?? [], owners.data ?? [], {
      teams: teams.data ?? [],
      ...directories,
    }),
    ...nextTask.options,
  }

  return (
    // Поиск записи у условий-ссылок «Організація», «Контакт» (тикет crm-filters/32).
    <RecordLookupProvider api={api.menu} projectId={projectId}>
      <ListView
        key={generation}
        entity="deals"
        api={api}
        projectId={projectId}
        userId={userId}
        title={t('deals.title')}
        toolbar={
          <Link
            to="/p/$code/deals"
            params={{ code }}
            search={kanbanSearch(shown.menu)}
            className="list-head__link"
          >
            {t('deals.kanban')}
          </Link>
        }
        columns={columns}
        defaultSort={DEFAULT_SORT}
        initialMenu={opened.menu}
        initialSort={opened.sort}
        onViewChange={changeView}
        onViewRejected={rejectView}
        options={options}
        fieldLabels={nextTask.fieldLabels}
        rowTitle={(row) => row.title}
        selectable
        ownersTab
        pipelines={pipelines.data ?? []}
        countLabel={(count) => tDeals('count', { count })}
        footer={(scope) => <DealTotalsRow api={api} projectId={projectId} scope={scope} />}
        renderSelection={(selection, access) => (
          <DealBulk
            api={api}
            projectId={projectId}
            selection={selection}
            access={access}
            pipelines={pipelines.data ?? []}
            owners={owners.data ?? []}
          />
        )}
      />
    </RecordLookupProvider>
  )
}

/**
 * Строка итогов под списком (тикет crm-rates/02): число сделок фильтра (всех, не только
 * загруженных) и итог в гривнах по курсу НБУ; перечитывается при смене фильтра.
 */
function DealTotalsRow({
  api,
  projectId,
  scope,
}: {
  api: ListsApi
  projectId: string
  scope: ListScope
}) {
  const { t } = useTranslation('deals')
  const totals = useQuery({
    // Под ключом списка сделок: после массовой операции итог перечитывается вместе со списком.
    queryKey: [...projectQueryKey(projectId, 'lists', 'deals'), 'totals', JSON.stringify(scope)],
    queryFn: () => api.dealTotals(projectId, scope),
    retry: false,
  })
  if (!totals.data) return null
  const { count, sums, totalUah, rateDate } = totals.data
  return (
    <p className="list-totals" role="status" aria-label={t('totals.label')}>
      <span>{t('count', { count })}</span>
      {count > 0 && <UahTotal sums={sums} totalUah={totalUah} rateDate={rateDate} />}
    </p>
  )
}

/** Кнопка «Масова дія» над выбранными сделками; без права на массовые операции её нет. */
function DealBulk({
  api,
  projectId,
  selection,
  access,
  pipelines,
  owners,
}: {
  api: ListsApi
  projectId: string
  selection: SelectionActions
  access: ProjectAccess
  pipelines: PipelineSummary[]
  owners: ListOwner[]
}) {
  const { t } = useTranslation('lists')
  const queryClient = useQueryClient()
  const [open, setOpen] = useState(false)
  const [finished, setFinished] = useState(false)
  const actions = allowedBulkActions(access.permissions)
  if (actions.length === 0) return null
  return (
    <>
      <Button size="sm" variant="primary" onClick={() => setOpen(true)}>
        {t('bulk.title')}
      </Button>
      {open && (
        <BulkDialog
          api={api}
          projectId={projectId}
          selection={selection.selection}
          total={selection.count}
          actions={actions}
          pipelines={pipelines.filter((p) => p.archivedAt === null)}
          owners={owners}
          onFinished={() => {
            setFinished(true)
            void queryClient.invalidateQueries({
              queryKey: projectQueryKey(projectId, 'lists', 'deals'),
            })
            void queryClient.invalidateQueries({
              queryKey: projectQueryKey(projectId, 'deals'),
            })
          }}
          onClose={() => {
            setOpen(false)
            if (finished) selection.clear()
          }}
        />
      )}
    </>
  )
}
