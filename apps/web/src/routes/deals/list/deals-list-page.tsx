import {
  CUSTOM_FIELD_PREFIX,
  can,
  DEAL_REGISTRATION_FIELDS,
  dealProductsText,
  type FilterGroup,
  type LostReasonGroupSummary,
  mentionsField,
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
import { CreateWindowHost } from '../../../components/create-window/create-window.tsx'
import { fieldsQueryKey } from '../../../components/custom-fields/custom-field-groups.tsx'
import { useDealLabels } from '../../../components/deal-labels/deal-labels-api.tsx'
import { LabelChips } from '../../../components/deal-labels/label-chips.tsx'
import { labelsOf } from '../../../components/deal-labels/label-stripe.tsx'
import {
  filterOwnersQuery,
  useAssignees,
  useFilterOwners,
  useOwnerOptions,
} from '../../../components/filter-menu/filter-owners.ts'
import { RecordLookupProvider } from '../../../components/filter-menu/record-picker.tsx'
import { CreateToolbar } from '../../../components/organization-form/create-toolbar.tsx'
import {
  projectHref,
  projectQueryKey,
  useCurrentProject,
  useProjectCode,
} from '../../../components/project-switcher/current-project.tsx'
import { ViewSwitcher } from '../../../components/view-switcher/view-switcher.tsx'
import { useFormat, useProjectFormat } from '../../../format/format-provider.tsx'
import { ProjectZoneMark } from '../../../format/zone-mark.tsx'
import { Button } from '../../../ui/button.tsx'
import { dropMovedTasks } from '../$dealId/handed-over.tsx'
import type { DealsApi } from '../deals-api.ts'
import { NewDealDialog } from '../new-deal-dialog.tsx'
import { allowedBulkActions, BulkDialog } from './bulk-dialog.tsx'
import type { Directory } from './bulk-forms.tsx'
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
import { selectedPipelines } from './selected-pipelines.ts'
import { UahTotal } from './uah-total.tsx'

// Экран «Угоди — список» (тикет crm-deals/12): та же выдача API, что у канбана; меню «Фільтр»,
// воронка и быстрые условия (тикет crm-filters/08), сортировка, выбор колонок, выгрузка и
// массовые действия. По умолчанию — только открытые сделки, как в Pipedrive; «Показати закриті
// угоди» добавляет выигранные и проигранные, условие по статусу в фильтре главнее ссылки
// (тикет crm-pipedrive-look/37, как канбан тикета crm-filters/19). Слева на панели — переключатель
// видов и «+ Угода» (тикет crm-pipedrive-look/12).

// Выбор меню, сортировка и «закрытые» — в адресе (тикеты crm-filters/12, 08,
// crm-pipedrive-look/37): возврат из карточки сделки кнопкой «назад» открывает тот же список.
// Последний выбор меню и «закрытые» — ещё и в памяти браузера на пользователя и проект: адрес без
// параметров открывает список с ними.

/** Параметры адреса списка: выбор меню «Фільтр» (тикет crm-filters/08), этап и сортировка. */
export interface DealsListSearch extends ListMenuSearch {
  /** Этап из ссылки колонки канбана: становится быстрым условием. */
  stage?: string
  sort?: string
  /**
   * «Показати закриті угоди» (тикет crm-pipedrive-look/37), тот же параметр, что у канбана.
   * validateSearch маршрута разбирает его тем же разбором, что у канбана (тикет 48): `1` или ничего.
   */
  closed?: '1' | undefined
}

/** Вид списка сделок: вид ListView и «Показати закриті угоди». */
interface DealsView extends ListViewState {
  closed: boolean
}

type OnSearchChange = ((search: DealsListSearch) => void) | undefined

const DEFAULT_SORT = 'stageChangedAt:desc'
const MENU_STORAGE_KEY = 'alpi.list.filter'

const menuStorageKey = (userId: string, projectId: string) =>
  `${MENU_STORAGE_KEY}.${userId}.${projectId}.deals`

type StoredView = Pick<DealsView, 'menu' | 'closed'>

const NO_STORED_VIEW: StoredView = { menu: EMPTY_MENU_STATE, closed: false }

/**
 * Выбор из памяти браузера: параметры адреса (ListMenuSearch и `closed`). Запись до тикета
 * crm-filters/08 — дерево условий (`{"and": …}`): оно открывается незбереженим фильтром.
 */
function storedView(userId: string, projectId: string): StoredView {
  try {
    const raw = window.localStorage.getItem(menuStorageKey(userId, projectId))
    const stored: unknown = raw ? JSON.parse(raw) : null
    if (typeof stored !== 'object' || stored === null) return NO_STORED_VIEW
    if ('and' in stored || 'or' in stored) {
      return {
        menu: menuStateFromSearch('deals', { filter: JSON.stringify(stored) }),
        closed: false,
      }
    }
    const values = stored as Record<string, unknown>
    const search: ListMenuSearch = {}
    for (const key of ['filter_id', 'owner', 'team', 'pipeline', 'q', 'filter'] as const) {
      const value = values[key]
      if (typeof value === 'string') search[key] = value
    }
    return { menu: menuStateFromSearch('deals', search), closed: values.closed === '1' }
  } catch {
    return NO_STORED_VIEW
  }
}

function storeView(userId: string, projectId: string, { menu, closed }: StoredView) {
  try {
    const key = menuStorageKey(userId, projectId)
    const search = { ...menuSearchOf(menu), ...(closed ? { closed: '1' } : {}) }
    if (Object.keys(search).length > 0) window.localStorage.setItem(key, JSON.stringify(search))
    else window.localStorage.removeItem(key)
  } catch {
    // Не запомнили — выбор остаётся в адресе.
  }
}

/** Есть ли в адресе выбор: меню, этап или «закрытые»; нет — выбор из памяти браузера. */
const hasViewSearch = (search: DealsListSearch) =>
  hasMenuSearch(search) || search.closed !== undefined

/** Вид по адресу с выбором. */
function viewFromSearch(search: DealsListSearch): DealsView {
  return {
    menu: menuStateFromSearch('deals', search),
    sort: sortFromSearch(search.sort),
    closed: search.closed === '1',
  }
}

/** Вид при открытии: параметры адреса важнее; без них — последний выбор из памяти. */
function initialView(search: DealsListSearch, userId: string, projectId: string): DealsView {
  return hasViewSearch(search)
    ? viewFromSearch(search)
    : { ...storedView(userId, projectId), sort: sortFromSearch(search.sort) }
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
function kanbanSearch(menu: ListMenuState, closed: boolean): KanbanMenuSearch {
  const search: KanbanMenuSearch = {
    ...menuSearchOf(menu),
    ...(closed ? { closed: '1' as const } : {}),
  }
  return search.filter_id === undefined && search.filter === undefined
    ? { ...search, filter: JSON.stringify(menu.tree) }
    : search
}

/** Адрес с параметрами: пустые значения не пишутся. */
function hrefWith(code: string, path: string, search: object): string {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(search)) {
    if (typeof value === 'string') params.set(key, value)
  }
  const query = params.toString()
  return projectHref(code, query === '' ? path : `${path}?${query}`)
}

/** Параметры адреса списка по виду. */
function searchOfView(view: DealsView): DealsListSearch {
  return {
    ...menuSearchOf(view.menu),
    ...(view.sort !== DEFAULT_SORT ? { sort: view.sort } : {}),
    ...(view.closed ? { closed: '1' as const } : {}),
  }
}

/**
 * Массовая операция «усі за фільтром» по тому, что видно (тикет crm-pipedrive-look/37): сервер
 * выбирает записи по дереву без умолчания «только открытые», поэтому без «закрытых» и без
 * условия по статусу в дереве условие «Статус = відкрита» добавляется явно.
 */
function visibleBulkFilter(filter: FilterGroup, closed: boolean): FilterGroup {
  if (closed || mentionsField(filter, 'status')) return filter
  const open = { field: 'status', op: 'eq' as const, value: 'open' }
  return 'and' in filter ? { and: [...filter.and, open] } : { and: [filter, open] }
}

export function DealsListPage({
  api,
  dealsApi,
  userId,
  queryClient,
  search,
  onSearchChange,
}: {
  api: ListsApi
  /** Клиент сделок: окно «Нова угода» кнопки «+ Угода» (тикет crm-pipedrive-look/12). */
  dealsApi: DealsApi
  userId: string
  queryClient: QueryClient
  search: DealsListSearch
  /** Фильтр или сортировка изменились: адрес меняется без новой записи истории. */
  onSearchChange?: (search: DealsListSearch) => void
}) {
  return (
    <QueryClientProvider client={queryClient}>
      <DealsList
        api={api}
        dealsApi={dealsApi}
        userId={userId}
        search={search}
        onSearchChange={onSearchChange}
      />
    </QueryClientProvider>
  )
}

function DealsList({
  api,
  dealsApi,
  userId,
  search,
  onSearchChange,
}: {
  api: ListsApi
  dealsApi: DealsApi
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
    <CreateWindowHost key={current.id}>
      <DealsListBody
        api={api}
        dealsApi={dealsApi}
        projectId={current.id}
        userId={userId}
        search={search}
        onSearchChange={onSearchChange}
      />
    </CreateWindowHost>
  )
}

function DealsListBody({
  api,
  dealsApi,
  projectId,
  userId,
  search,
  onSearchChange,
}: {
  api: ListsApi
  dealsApi: DealsApi
  projectId: string
  userId: string
  search: DealsListSearch
  onSearchChange: OnSearchChange
}) {
  const { t } = useTranslation('lists')
  const format = useFormat()
  const projectFormat = useProjectFormat()
  const { t: tDeals } = useTranslation('deals')
  const { t: tFilters } = useTranslation('filters')
  const code = useProjectCode()
  const queryClient = useQueryClient()
  // Вид, с которым открылся ListView (его состояние живёт в нём), и показанный выбор — для
  // переключателя видов и памяти браузера.
  const [opened, setOpened] = useState<DealsView>(() => initialView(search, userId, projectId))
  const [shown, setShown] = useState<DealsView>(opened)
  // Сброс вида пересоздаёт ListView: выбор и сортировка живут в его состоянии.
  const [generation, setGeneration] = useState(0)
  // Адрес, который экран записал сам: другой адрес на том же экране — переход по ссылке.
  const written = useRef<string | null>(null)

  useEffect(
    () => storeView(userId, projectId, { menu: shown.menu, closed: shown.closed }),
    [userId, projectId, shown.menu, shown.closed],
  )

  // Адрес сменился без нового экрана («Угоди → список» из меню, ссылка с выбором): ссылка с
  // выбором открывает его, адрес без выбора получает текущий выбор.
  const searchKey = JSON.stringify(search)
  // biome-ignore lint/correctness/useExhaustiveDependencies: реакция только на смену адреса
  useEffect(() => {
    if (written.current === null) {
      written.current = searchKey
      // Выбор из памяти браузера — в адрес, чтобы «назад» и закладка вернули его же.
      if (!hasViewSearch(search)) write(opened)
      return
    }
    if (searchKey === written.current) return
    if (hasViewSearch(search)) {
      const next = viewFromSearch(search)
      setOpened(next)
      setShown(next)
      setGeneration((n) => n + 1)
      written.current = searchKey
    } else write(shown)
  }, [searchKey])

  function write(view: DealsView) {
    const next = searchOfView(view)
    written.current = JSON.stringify(next)
    onSearchChange?.(next)
  }

  function changeView(view: ListViewState) {
    const next = { ...view, closed: shown.closed }
    setShown(next)
    write(next)
  }

  /**
   * «Показати / Сховати закриті угоди»: ListView открывается заново с текущим выбором — выбранные
   * строки сбрасываются, как при смене фильтра.
   */
  function toggleClosed() {
    const next = { ...shown, closed: !shown.closed }
    setOpened(next)
    setShown(next)
    setGeneration((n) => n + 1)
    write(next)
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
    const reset = { menu: EMPTY_MENU_STATE, sort: DEFAULT_SORT, closed: opened.closed }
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
  const assignees = useAssignees(filterOwnersQuery(api.menu, projectId))
  const ownerOptions = useOwnerOptions(useFilterOwners(api.menu, projectId))
  // Команды — у условия «належить команді» (тот же запрос, что у меню «Фільтр» списка).
  const teams = useQuery({
    queryKey: projectQueryKey(projectId, 'lists', 'teams'),
    queryFn: () => api.menu.teams(projectId),
    retry: false,
  })
  // Справочник меток — колонка «Мітки» (тикет crm-pipedrive-look/27); тот же кэш, что у фильтра.
  const labels = useDealLabels(projectId).data ?? []
  const lostReasons = useQuery({
    queryKey: projectQueryKey(projectId, 'lists', 'lost-reasons'),
    queryFn: () => api.lostReasons(projectId),
    retry: false,
  })
  // Права — тот же запрос, что у ListView: кэш общий, второго запроса нет.
  const access = useQuery({
    queryKey: projectQueryKey(projectId, 'access'),
    queryFn: () => api.access(projectId),
    retry: false,
  })
  // Окно «+ Угода» открыто: воронки — какими были при открытии. После отказа в доступе (401, 403)
  // списка воронок нет, а окно с введённым остаётся (тикет crm-pipedrive-look/83).
  const [creating, setCreating] = useState<{
    pipelines: PipelineSummary[]
    pipelineId: string
  } | null>(null)
  const [created, setCreated] = useState<{ id: string; title: string } | null>(null)
  // «+ Угода» (тикет crm-pipedrive-look/12): окно открывается с воронкой списка, если выбрана одна
  // действующая, иначе с воронкой по умолчанию — первой действующей, как у «+ Угода» в карточке
  // контакта. Без права «угоди: створювати» и без действующих воронок кнопки нет.
  const active = (pipelines.data ?? []).filter((p) => p.archivedAt === null)
  const newDealPipeline = active.find((p) => p.id === shown.menu.pipeline) ?? active[0]
  const canCreate = access.data !== undefined && can(access.data.permissions, 'deals', 'create')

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
  const at = (value: string | null) => (value ? format.formatDate(value) : '')
  // Выигрыш и проигрыш — день проекта: у всех один (тикет crm-build/35).
  const projectDay = (value: string | null) =>
    value ? (
      <>
        {projectFormat.formatDate(value)}
        <ProjectZoneMark at={value} />
      </>
    ) : (
      ''
    )
  // Длинный перечень товаров или метка — в одну строку с многоточием; весь текст — в подсказке.
  const clipped = (value: string) =>
    value === '' ? (
      ''
    ) : (
      <span className="list-clip" title={value}>
        {value}
      </span>
    )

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
      cell: (row) => format.formatMoney(row.amount, row.currency),
    },
    currency: { key: 'currency', cell: (row) => row.currency },
    owner: { key: 'owner', cell: (row) => row.ownerName ?? t('queue') },
    contact: {
      key: 'contact',
      cell: (row) =>
        // Контакта нет — прочерк; контакт есть, но скрыт от роли — пояснение (тикет crm-deals/21).
        row.primaryContactId === null ? (
          <>
            <span aria-hidden="true">—</span>
            <span className="visually-hidden">{t('noContact')}</span>
          </>
        ) : row.contactName === null ? (
          tDeals('card.contactHidden')
        ) : (
          <Link
            to="/p/$code/contacts/$contactId"
            params={{ code, contactId: row.primaryContactId }}
          >
            {row.contactName}
          </Link>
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
    wonAt: { key: 'wonAt', cell: (row) => projectDay(row.wonAt) },
    lostAt: { key: 'lostAt', cell: (row) => projectDay(row.lostAt) },
    lostReason: {
      key: 'lostReason',
      // Свободная причина — текстом, как в выгрузке: пустая ячейка — только «без причины».
      cell: (row) =>
        row.lostReasonId ? (reasonName.get(row.lostReasonId) ?? '') : (row.lostReasonText ?? ''),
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
    // Чипы меток в порядке справочника, первые и «ще N»; метки, которой в справочнике уже нет, не видно.
    labels: {
      key: 'labels',
      cell: (row) => {
        const shown = labelsOf(row.labelIds, labels)
        return shown.length === 0 ? '' : <LabelChips labels={shown} />
      },
    },
    // Колонки тикета crm-filters/43. Товары и последнюю заявку сервер отдаёт только по запросу.
    expectedCloseDate: { key: 'expectedCloseDate', cell: (row) => at(row.expectedCloseDate) },
    updatedAt: { key: 'updatedAt', cell: (row) => at(row.updatedAt) },
    products: {
      key: 'products',
      onRequest: true,
      cell: (row) => clipped(row.productSummary ? dealProductsText(row.productSummary) : ''),
    },
  }
  for (const field of DEAL_REGISTRATION_FIELDS) {
    const key = `registration.${field}`
    columns[key] = {
      key,
      onRequest: true,
      label: t('column.lastRegistration', { name: tFilters(`fields.registration.${field}`) }),
      cell: (row) => clipped(row.lastRegistration?.[field] ?? ''),
    }
  }

  const nextTask = nextTaskFilter({
    field: tDeals('nextTask.title'),
    state: (state) => tDeals(`nextTask.state.${state}`),
  })
  const directories = useConditionDirectories(api.menu, projectId)
  const options = {
    ...dealFilterOptions(pipelines.data ?? [], ownerOptions, {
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
        // Слева в первой строке панели, как в Pipedrive (pipedrive-screens.md §2.4): виды
        // «Воронка / Список», заголовок и «+ Угода». «Воронка» — канбан с выбором списка: воронка,
        // фильтр, «закрытые».
        views={
          <ViewSwitcher
            current="list"
            hrefs={{
              pipeline: hrefWith(code, '/deals', kanbanSearch(shown.menu, shown.closed)),
              list: hrefWith(code, '/deals/list', searchOfView(shown)),
            }}
          />
        }
        create={
          <CreateToolbar
            label={canCreate && newDealPipeline ? t('deals.new') : null}
            onCreate={() =>
              setCreating(
                newDealPipeline ? { pipelines: active, pipelineId: newDealPipeline.id } : null,
              )
            }
            created={
              created && (
                <>
                  {t('deals.created')}{' '}
                  <Link to="/p/$code/deals/$dealId" params={{ code, dealId: created.id }}>
                    {created.title}
                  </Link>
                </>
              )
            }
          />
        }
        columns={columns}
        defaultSort={DEFAULT_SORT}
        initialMenu={opened.menu}
        initialSort={opened.sort}
        closed={opened.closed}
        conditionsAside={
          <Button size="sm" variant="quiet" onClick={toggleClosed}>
            {opened.closed ? t('deals.hideClosed') : t('deals.showClosed')}
          </Button>
        }
        onViewChange={changeView}
        onViewRejected={rejectView}
        options={options}
        fieldLabels={nextTask.fieldLabels}
        rowTitle={(row) => row.title}
        selectable
        ownersTab
        pipelines={pipelines.data ?? []}
        countLabel={({ count, approximate }, total) =>
          approximate ? tDeals('countAtLeast', { total }) : tDeals('count', { count })
        }
        footer={(scope) => <DealTotalsRow api={api} projectId={projectId} scope={scope} />}
        renderSelection={(selection, access, rows) => (
          <DealBulk
            api={api}
            projectId={projectId}
            selection={selection}
            rows={rows}
            access={access}
            pipelines={pipelines.data}
            owners={assignees ?? []}
            lostReasons={lostReasons}
            lostReasonRequired={dealsApi.lostReasonRequired}
            closed={opened.closed}
          />
        )}
      />
      {creating && (
        <NewDealDialog
          api={dealsApi}
          projectId={projectId}
          pipelines={creating.pipelines}
          pipelineId={creating.pipelineId}
          owners={assignees}
          userId={userId}
          onClose={() => setCreating(null)}
          onCreated={(deal) => {
            setCreating(null)
            setCreated(deal)
            // Список, его итог и канбан перечитываются: новая сделка видна сразу.
            void queryClient.invalidateQueries({
              queryKey: projectQueryKey(projectId, 'lists', 'deals'),
            })
            void queryClient.invalidateQueries({ queryKey: projectQueryKey(projectId, 'deals') })
          }}
        />
      )}
    </RecordLookupProvider>
  )
}

/**
 * Строка итогов под списком (тикет crm-rates/02): число сделок фильтра (всех, не только
 * загруженных) и итог в гривнах по курсу НБУ; перечитывается при смене фильтра и «закрытых»
 * (`scope.closed`).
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
  // Итог приходит после строк (тикет crm-build/24): его место занято сразу, таблица не прыгает.
  // Не обновился — так и сказано: прежний итог не стоит молча как свежий.
  if (!totals.data || totals.isError) {
    return <p className="list-totals">{t(totals.isError ? 'totals.failed' : 'totals.pending')}</p>
  }
  const { count, ...total } = totals.data
  return (
    <p className="list-totals" role="status" aria-label={t('totals.label')}>
      <span>{t('count', { count })}</span>
      {count > 0 && <UahTotal {...total} />}
    </p>
  )
}

/** Кнопка «Масова дія» над выбранными сделками; без права на массовые операции её нет. */
function DealBulk({
  api,
  projectId,
  selection: actionsOf,
  rows,
  access,
  pipelines,
  owners,
  lostReasons,
  lostReasonRequired,
  closed,
}: {
  api: ListsApi
  projectId: string
  selection: SelectionActions
  /** Загруженные строки списка. */
  rows: readonly DealRow[]
  access: ProjectAccess
  /** Нет ответа или отказ — undefined. */
  pipelines: PipelineSummary[] | undefined
  owners: ListOwner[]
  lostReasons: Directory<LostReasonGroupSummary[]>
  lostReasonRequired: DealsApi['lostReasonRequired']
  closed: boolean
}) {
  const { t } = useTranslation('lists')
  const queryClient = useQueryClient()
  const [open, setOpen] = useState(false)
  // Поля сделки — формам «своё поле» и «перенос»; тот же кэш, что у карточки сделки.
  const fields = useQuery({
    queryKey: fieldsQueryKey(projectId, 'deal'),
    queryFn: () => api.fields(projectId, 'deal'),
    enabled: open,
    retry: false,
  })
  const actions = allowedBulkActions(access.permissions)
  if (actions.length === 0) return null
  const chosen = actionsOf.selection
  const selection =
    'filter' in chosen ? { filter: visibleBulkFilter(chosen.filter, closed) } : chosen
  return (
    <>
      <Button size="sm" variant="primary" onClick={() => setOpen(true)}>
        {t('bulk.title')}
      </Button>
      {open && (
        <BulkDialog
          api={api}
          projectId={projectId}
          selection={selection}
          total={actionsOf.total}
          actions={actions}
          sources={{
            projectId,
            userId: access.userId,
            permissions: access.permissions,
            requiredFields: api.requiredFields,
            selected: selectedPipelines({ api, projectId, pipelines, rows, selection }),
            pipelines: (pipelines ?? []).filter((p) => p.archivedAt === null),
            owners,
            lostReasons,
            lostReasonRequired,
            fields,
          }}
          onFinished={() => {
            // Массовая передача уносит и открытые задачи сделок.
            dropMovedTasks(queryClient, projectId)
            void queryClient.invalidateQueries({
              queryKey: projectQueryKey(projectId, 'lists', 'deals'),
            })
            void queryClient.invalidateQueries({
              queryKey: projectQueryKey(projectId, 'deals'),
            })
          }}
          onClose={(launched) => {
            setOpen(false)
            // Второй запуск по тому же выбору повторил бы действие.
            if (launched) actionsOf.clear()
          }}
        />
      )}
    </>
  )
}
