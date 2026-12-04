import {
  CUSTOM_FIELD_PREFIX,
  EMPTY_FILTER,
  type FilterCondition,
  type FilterGroup,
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
import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { formatMoney } from '../../../components/deal-card/deal-card.tsx'
import {
  projectQueryKey,
  useCurrentProject,
  useProjectCode,
} from '../../../components/project-switcher/current-project.tsx'
import { Button } from '../../../ui/button.tsx'
import type { KanbanSearch } from '../kanban-page.tsx'
import { allowedBulkActions, BulkDialog } from './bulk-dialog.tsx'
import { conditionCount } from './filter-editor.tsx'
import { dealFilterFromSearch, dealFilterOptions, nextTaskFilter } from './filter-options.ts'
import { type ListColumnDef, ListView, type SelectionActions } from './list-view.tsx'
import type { DealRow, ListOwner, ListScope, ListsApi } from './lists-api.ts'
import { NextTaskCell } from './next-task-cell.tsx'
import { UahTotal } from './uah-total.tsx'

// Экран «Угоди — список» (тикет crm-deals/12): та же выдача API, что у канбана, со всеми
// статусами; фильтр, сортировка, выбор колонок, выгрузка и массовые действия.

// Фильтр и сортировка — в адресе (тикет crm-filters/12): возврат из карточки сделки кнопкой
// «назад» открывает тот же список. Последний фильтр — ещё и в памяти браузера на пользователя и
// проект: адрес без параметров открывает список с ним.

export interface DealsListSearch {
  pipeline?: string
  stage?: string
  filter?: string
  sort?: string
}

type OnSearchChange = ((search: DealsListSearch) => void) | undefined

const DEFAULT_SORT = 'stageChangedAt:desc'
const FILTER_STORAGE_KEY = 'alpi.list.filter'

const filterStorageKey = (userId: string, projectId: string) =>
  `${FILTER_STORAGE_KEY}.${userId}.${projectId}.deals`

/** Фильтр при открытии: параметры адреса важнее; без них — последний фильтр из памяти. */
function initialFilter(search: DealsListSearch, userId: string, projectId: string): FilterGroup {
  if (search.pipeline !== undefined || search.stage !== undefined || search.filter !== undefined) {
    return dealFilterFromSearch(search)
  }
  try {
    return dealFilterFromSearch({
      filter: window.localStorage.getItem(filterStorageKey(userId, projectId)),
    })
  } catch {
    return EMPTY_FILTER
  }
}

function storeFilter(userId: string, projectId: string, filter: FilterGroup) {
  try {
    const key = filterStorageKey(userId, projectId)
    if (conditionCount(filter) > 0) window.localStorage.setItem(key, JSON.stringify(filter))
    else window.localStorage.removeItem(key)
  } catch {
    // Не запомнили — фильтр остаётся в адресе.
  }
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
 * Параметры канбана с фильтром списка: условие «воронка = …» верхнего уровня (его добавляет
 * ссылка канбана «Список») становится воронкой канбана, остальное — его фильтром. Фильтр
 * передаётся и пустым: иначе канбан подставил бы свой последний выбор вместо выбора списка.
 */
function kanbanSearch(filter: FilterGroup): KanbanSearch {
  if (!('and' in filter)) return { filter: JSON.stringify(filter) }
  const pipeline = filter.and.find(
    (node): node is FilterCondition & { value: string } =>
      'field' in node &&
      node.field === 'pipeline' &&
      node.op === 'eq' &&
      typeof node.value === 'string',
  )
  const rest = filter.and.filter((node) => node !== pipeline)
  const [only] = rest
  const kanbanFilter = rest.length === 1 && only && 'and' in only ? only : { and: rest }
  return {
    ...(pipeline ? { pipeline: pipeline.value } : {}),
    filter: JSON.stringify(kanbanFilter),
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
  // Показанный фильтр — для ссылки «Канбан»; сам фильтр живёт в ListView.
  const [shownFilter, setShownFilter] = useState(() => initialFilter(search, userId, projectId))
  const [opened, setOpened] = useState(() => ({
    filter: shownFilter,
    sort: sortFromSearch(search.sort),
  }))
  // Сброс вида пересоздаёт ListView: фильтр и сортировка живут в его состоянии.
  const [generation, setGeneration] = useState(0)

  useEffect(() => storeFilter(userId, projectId, shownFilter), [userId, projectId, shownFilter])

  function changeView(view: { filter: FilterGroup; sort: string }) {
    setShownFilter(view.filter)
    // Воронка и этап ссылки канбана уже стали условиями фильтра — в адресе остаётся он один.
    onSearchChange?.({
      ...(conditionCount(view.filter) > 0 ? { filter: JSON.stringify(view.filter) } : {}),
      ...(view.sort !== DEFAULT_SORT ? { sort: view.sort } : {}),
    })
  }

  /**
   * Сервер отказал в выдаче. Вид, с которым список открылся (адрес, память браузера), мог
   * устареть — условие или сортировка по полю, которое убрали в архив или скрыли от роли: такой
   * вид молча сбрасывается, как негодный фильтр в адресе, иначе список не открылся бы, пока
   * память не очистят. Вид, который пользователь собрал сам, остаётся с сообщением об ошибке.
   */
  function rejectView(view: { filter: FilterGroup; sort: string }) {
    if (view.filter !== opened.filter || view.sort !== opened.sort) return
    if (conditionCount(view.filter) === 0 && view.sort === DEFAULT_SORT) return
    setOpened({ filter: EMPTY_FILTER, sort: DEFAULT_SORT })
    setShownFilter(EMPTY_FILTER)
    setGeneration((n) => n + 1)
    onSearchChange?.({})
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
  const options = {
    ...dealFilterOptions(pipelines.data ?? [], owners.data ?? []),
    ...nextTask.options,
    lostReason: [...reasonName].map(([value, label]) => ({ value, label })),
  }

  return (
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
          search={kanbanSearch(shownFilter)}
          className="list-head__link"
        >
          {t('deals.kanban')}
        </Link>
      }
      columns={columns}
      defaultSort={DEFAULT_SORT}
      initialFilter={opened.filter}
      initialSort={opened.sort}
      onViewChange={changeView}
      onViewRejected={rejectView}
      options={options}
      fieldLabels={nextTask.fieldLabels}
      rowTitle={(row) => row.title}
      selectable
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
