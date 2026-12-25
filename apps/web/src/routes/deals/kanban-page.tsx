import {
  DEFAULT_KANBAN_SORT,
  type DealLabelSummary,
  EMPTY_FILTER,
  type FieldDefinitionSummary,
  type FilterGroup,
  groupParts,
  KANBAN_SORT_COLUMNS,
  type KanbanSort,
  type PipelineSummary,
  parseKanbanSort,
  type RequiredFieldsMissing,
  type SavedFilterResponse,
  type SavedFilterVisibility,
  type StageSummary,
} from '@alpi/shared'
import {
  type InfiniteData,
  infiniteQueryOptions,
  type QueryClient,
  QueryClientProvider,
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query'
import { type ComponentProps, type DragEvent, useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  CreateWindowHost,
  CreateWindowPart,
  useCreateWindow,
} from '../../components/create-window/create-window.tsx'
import {
  AlreadyFilledError,
  type FillAttempt,
  type FilledValues,
} from '../../components/custom-fields/fill-attempt.ts'
import { readRequiredFieldsMissing } from '../../components/custom-fields/required-fields.ts'
import {
  RequiredFieldsDialog,
  useMissingFieldsText,
} from '../../components/custom-fields/required-fields-form.tsx'
import { useFillErrorText } from '../../components/custom-fields/system-fields-form.tsx'
import { DealCard } from '../../components/deal-card/deal-card.tsx'
import { useDealLabels } from '../../components/deal-labels/deal-labels-api.tsx'
import { FilterMenu } from '../../components/filter-menu/filter-menu.tsx'
import {
  filterMenuKeys,
  useSavedFilters,
} from '../../components/filter-menu/filter-menu-queries.ts'
import {
  filterOwnersQuery,
  useAssignees,
  useFilterOwners,
  useOwnerOptions,
} from '../../components/filter-menu/filter-owners.ts'
import { PinnedFilters } from '../../components/filter-menu/pinned-filters.tsx'
import { QuickConditions } from '../../components/filter-menu/quick-conditions.tsx'
import { RecordLookupProvider } from '../../components/filter-menu/record-picker.tsx'
import {
  ALL_SELECTION,
  allowedVisibilities,
  type FilterSelection,
} from '../../components/filter-menu/selection.ts'
import { NextTaskBadge } from '../../components/next-task/next-task-badge.tsx'
import {
  CreateButton,
  PageToolbar,
  ToolbarRow,
} from '../../components/page-toolbar/page-toolbar.tsx'
import {
  projectHref,
  projectQueryKey,
  useCurrentProject,
} from '../../components/project-switcher/current-project.tsx'
import { StaleNotice } from '../../components/stale-notice/stale-notice.tsx'
import type { TimelineApi } from '../../components/timeline/timeline-api.ts'
import { ViewSwitcher } from '../../components/view-switcher/view-switcher.tsx'
import { useFormat } from '../../format/format-provider.tsx'
import { useHeld } from '../../held-data.ts'
import { useMediaQuery } from '../../layout/use-media-query.ts'
import { loadFailed, useOfflineText } from '../../offline.ts'
import { useReadFailureText } from '../../query-timeout.ts'
import { Badge } from '../../ui/badge.tsx'
import { Button } from '../../ui/button.tsx'
import { cx } from '../../ui/cx.ts'
import { Skeleton, useAutoHide } from '../../ui/feedback.tsx'
import { Select } from '../../ui/field.tsx'
import { Menu, type MenuItem } from '../../ui/menu.tsx'
import { Tabs } from '../../ui/tabs.tsx'
import type { DealCardApi } from './$dealId/deal-card-api.ts'
import type { CardUser } from './$dealId/deal-card-page.tsx'
import { DealPanel } from './deal-panel.tsx'
import {
  type BoardDeal,
  type BoardScope,
  type DealsApi,
  DealsApiError,
  type DealsPage,
  type LoseInput,
  type StageAggregate,
} from './deals-api.ts'
import {
  type CustomFormat,
  customFieldName,
  formatCustomValue,
  liveFields,
} from './list/custom-values.ts'
import { conditionCount, FilterEditor, type SaveFilterRequest } from './list/filter-editor.tsx'
import {
  dealFilterOptions,
  nextTaskFilter,
  useConditionDirectories,
} from './list/filter-options.ts'
import {
  type KanbanMenuSearch,
  type ListMenuSearch,
  type ListMenuState,
  listScope,
  menuSearchOf,
  menuStateFromSearch,
} from './list/list-selection.ts'
import { UahTotal, UnratedSums } from './list/uah-total.tsx'
import { LostDialog } from './lost-dialog.tsx'
import { useLostReasonRequired } from './lost-reason-required.ts'
import { NewDealWindow } from './new-deal-dialog.tsx'
import { type DealWarnings, useOwnerWarning } from './owner-warning.ts'
import {
  type KanbanSelection,
  useViewSettingsApi,
  type ViewSettings,
  type ViewSettingsChange,
} from './view-settings-api.ts'
import './kanban.css'

// Экран «Угоди» — канбан выбранной воронки (тикет crm-deals/11; spec.md MVP, раздел 5.1).
//
// - Колонки — действующие этапы воронки; карточки — неархивные сделки, которые отдал API
//   (охват соблюдает сервер). Каждая колонка грузит страницу из 50 и подгружает остальные
//   при прокрутке, но не больше COLUMN_LIMIT: дальше — ссылка «ще N — відкрити списком».
// - Шапка колонки — число и суммы по валютам из запроса агрегатов, а не из загруженных карточек.
// - Перетаскивание между колонками — смена этапа, на «Виграно» — выигрыш, на «Програно» —
//   диалог причины. Карточка переезжает сразу; отказ API возвращает её на место с сообщением
//   (например, список полей, которых требует этап).
// - Телефон (≤ 768 px): одна колонка, этапы — вкладками с числом сделок, без перетаскивания;
//   этап, выигрыш и проигрыш — в меню карточки (оно есть и на широком экране — для клавиатуры).
// - Экран меняет сделку только действием пользователя (ADR 0003).
// - Обязательные поля (тикет crm-fields/04): отказ 422 смены этапа или выигрыша возвращает
//   карточку на место и открывает форму заполнения незаполненных полей; «Зберегти» повторяет
//   действие вместе со значениями, отмена оставляет карточку на месте.
// - Панель как в нашем Pipedrive (тикет crm-filters/19; .scratch/crm-filters/spec.md, «Меню
//   «Фільтр»» — канбан): меню «Фільтр» (тикет 07) вместо выбора ответственного, счётчик «N угод»
//   — сумма колонок; под панелью — строка закреплённых фильтров, «Сортувати за» со стрелкой
//   направления (поля и хранение выбора за пользователем — тикет 24), «Додати умову» и ссылка
//   «Показати закриті угоди». Без неё и без условия по статусу — только открытые (умолчание
//   API, тикет 05); выигранные и проигранные карточки — с отметкой статуса и не перетаскиваются
//   (открыть заново — в карточке сделки).
// - Воронка, выбор меню «Фільтр» и сортировка запоминаются за пользователем на сервере
//   (view-settings-api.ts; тикеты crm-filters/24, crm-pipedrive-look/13): на другом компьютере
//   открывается свой канбан. Порядок — адрес, настройка на сервере, память браузера, первая
//   воронка.

/** Сколько карточек колонка подгружает прокруткой; дальше — список с фильтром этапа. */
export const COLUMN_LIMIT = 500
const PHONE_QUERY = '(max-width: 768px)'
const PIPELINE_STORAGE_KEY = 'alpi.kanban.pipeline'

/** `autoHide` — статус о сохранении и удалении фильтра исчезает сам (тикет crm-filters/38). */
type Notice = { kind: 'status' | 'alert'; text: string; autoHide?: true } | null

/** Открытая форма заполнения: отказ API и повтор действия со значениями. */
interface Filling {
  title: string
  deal: BoardDeal
  missing: RequiredFieldsMissing
  retry: (filled: Filled) => void
  /** Повтор ушёл; отказ — текстом в форме, введённое остаётся. */
  busy?: boolean
  error?: string | null
}

/** Значения формы заполнения и её попытка: повтор после потерянного ответа ничего не пишет заново. */
interface Filled {
  values: FilledValues
  attempt: FillAttempt
}

function readStoredPipeline(projectId: string): string | null {
  try {
    return window.localStorage.getItem(`${PIPELINE_STORAGE_KEY}.${projectId}`)
  } catch {
    return null
  }
}

function storePipeline(projectId: string, pipelineId: string) {
  try {
    window.localStorage.setItem(`${PIPELINE_STORAGE_KEY}.${projectId}`, pipelineId)
  } catch {
    // Не запомнили — воронка всё равно выбрана до перезагрузки.
  }
}

/**
 * Параметры адреса канбана: воронка (тикет crm-deals/15), выбор меню «Фільтр» (`filter_id`,
 * `owner`, `team`, `q`, `filter` — тикеты crm-filters/12, 08), сортировка и «закрытые»
 * (`sort`, `closed=1`).
 */
export type KanbanSearch = KanbanMenuSearch & {
  /** Сделка, открытая в боковой панели (тикет crm-pipedrive-look/09). */
  deal?: string
}

/**
 * Сделка панели в адресе: `push` — открытие, новая запись истории («назад» закрывает панель);
 * `replace` — стрелки и закрытие панели, открытой ссылкой; `back` — закрытие панели, открытой
 * нажатием в этой вкладке: шаг назад по истории, чтобы не копить одинаковые записи канбана.
 */
export type OpenDeal = (dealId: string | undefined, how: 'push' | 'replace' | 'back') => void

/** Что нужно боковой панели сделки: клиенты карточки и ленты, вошедший пользователь. */
export interface KanbanPanelContext {
  api: DealCardApi
  timeline: TimelineApi
  user: CardUser
}

/** Параметры адреса, которые пишет экран: пустые части выбора — явным undefined. */
type AddressSearch = { [K in keyof KanbanSearch]?: KanbanSearch[K] | undefined }

/**
 * Адрес для маршрута. Маршрут сохраняет прежние параметры выбора, которых нет в новом адресе
 * (router.tsx, keptKanbanParams); явный undefined их снимает — роутер не пишет undefined в
 * адрес. Тип адреса маршрута undefined не допускает (exactOptionalPropertyTypes), отсюда
 * приведение.
 */
const toRoute = (search: AddressSearch) => search as KanbanSearch

/** Выбор канбана — то, что пишется в адрес и в память браузера. */
interface KanbanView {
  /** Меню, быстрые условия и незбережений фильтр; воронка канбана — отдельно (всегда null). */
  menu: ListMenuState
  /** «Сортувати за» из адреса или выбранная на экране; null — настройка пользователя. */
  sort: KanbanSort | null
  /** «Показати закриті угоди». */
  closed: boolean
}

const MENU_KEYS = ['filter_id', 'owner', 'team', 'q', 'filter'] as const
/** Параметры адреса, по которым видно, что выбор канбана задан адресом, а не памятью браузера. */
const VIEW_KEYS = [...MENU_KEYS, 'sort', 'closed'] as const
const VIEW_STORAGE_KEY = 'alpi.kanban.view'
const EMPTY_MENU: ListMenuState = {
  selection: ALL_SELECTION,
  quick: [],
  tree: EMPTY_FILTER,
  pipeline: null,
}

const sortName = (sort: KanbanSort) => `${sort.column}:${sort.direction}`
const isDefaultSort = (sort: KanbanSort) => sortName(sort) === sortName(DEFAULT_KANBAN_SORT)

/** `поле:направление` из адреса или памяти; негодное (старая закладка) — null. */
function sortFromParam(raw: unknown): KanbanSort | null {
  if (typeof raw !== 'string') return null
  const [column, direction, ...rest] = raw.split(':')
  return rest.length === 0 ? parseKanbanSort({ column, direction }) : null
}

/** Выбор меню из параметров (адрес или память браузера): только строки. */
function menuOf(search: Record<string, unknown>): ListMenuState {
  const strings: ListMenuSearch = {}
  for (const key of MENU_KEYS) {
    const value = search[key]
    if (typeof value === 'string') strings[key] = value
  }
  return { ...menuStateFromSearch('deals', strings), pipeline: null }
}

function viewFromSearch(search: Record<string, unknown>): KanbanView {
  return {
    menu: menuOf(search),
    sort: sortFromParam(search.sort),
    closed: search.closed === '1',
  }
}

const storageKey = (userId: string, projectId: string) =>
  `${VIEW_STORAGE_KEY}.${userId}.${projectId}`

/** Последний выбор из памяти браузера (запись тикета 12 `{filter, owner}` читается так же). */
function readStoredView(userId: string, projectId: string): Record<string, unknown> {
  try {
    const raw = window.localStorage.getItem(storageKey(userId, projectId))
    const stored: unknown = raw ? JSON.parse(raw) : null
    return typeof stored === 'object' && stored !== null ? (stored as Record<string, unknown>) : {}
  } catch {
    // Испорченная запись — без выбора.
    return {}
  }
}

/**
 * Начальный выбор: параметры адреса важнее; без них — последний выбор этого пользователя в
 * проекте (переход по «Угоди» из меню), как воронка. Сортировку из памяти браузера здесь не
 * берём: настройка пользователя на сервере главнее (тикет 24) — память нужна, только если
 * сервер настройку не отдал.
 */
function initialView(search: AddressSearch, stored: Record<string, unknown>): KanbanView {
  if (VIEW_KEYS.some((key) => search[key] !== undefined)) return viewFromSearch(search)
  return { ...viewFromSearch(stored), sort: null }
}

/** Выбор → параметры адреса (воронка — отдельно); пустые части — явным undefined. */
function searchOfView(view: KanbanView, sort: KanbanSort | null): AddressSearch {
  const menu = menuSearchOf(view.menu)
  return {
    filter_id: menu.filter_id,
    owner: menu.owner,
    team: menu.team,
    q: menu.q,
    filter: menu.filter,
    sort: sort && !isDefaultSort(sort) ? sortName(sort) : undefined,
    closed: view.closed ? '1' : undefined,
  }
}

/** Сравнимый вид параметров адреса: порядок ключей один, undefined и отсутствие — одно. */
const ADDRESS_KEYS = ['pipeline', ...VIEW_KEYS] as const
const addressKey = (search: AddressSearch) =>
  JSON.stringify(ADDRESS_KEYS.map((key) => search[key] ?? null))

function storeView(userId: string, projectId: string, search: AddressSearch) {
  try {
    window.localStorage.setItem(storageKey(userId, projectId), JSON.stringify(search))
  } catch {
    // Не запомнили — выбор остаётся в адресе.
  }
}

/** Выбор канбана → параметры выдачи колонок и агрегатов. */
function boardScope(view: KanbanView): BoardScope {
  const { filterId, filter } = listScope(view.menu)
  return {
    ...(filterId !== undefined ? { filterId } : {}),
    ...(groupParts(filter).items.length > 0 ? { filter } : {}),
    ...(view.closed ? { closed: true } : {}),
  }
}

/**
 * Экран со своим QueryClientProvider: клиент — из контекста маршрута, тот же, что у всего
 * приложения (main.tsx), поэтому кэш общий, а экран работает и там, где провайдера выше нет.
 */
export function KanbanPage({
  api,
  userId,
  queryClient,
  search = {},
  onSearchChange,
  panel,
  onOpenDeal,
}: {
  api: DealsApi
  userId: string
  queryClient: QueryClient
  /** Параметры адреса; без воронки — выбранная в прошлый раз или первая. */
  search?: KanbanSearch
  /** Показан другой вид: адрес меняется на него без новой записи истории. */
  onSearchChange?: (search: KanbanSearch) => void
  /** Боковая панель сделки; без неё нажатие на карточку — переход по ссылке. */
  panel?: KanbanPanelContext
  /** Сделка панели — в адресе (`deal`). */
  onOpenDeal?: OpenDeal
}) {
  return (
    <QueryClientProvider client={queryClient}>
      <Kanban
        api={api}
        userId={userId}
        search={search}
        onSearchChange={onSearchChange}
        panel={panel}
        onOpenDeal={onOpenDeal}
      />
    </QueryClientProvider>
  )
}

type SearchInAddress = {
  search: KanbanSearch
  onSearchChange?: ((search: KanbanSearch) => void) | undefined
  panel?: KanbanPanelContext | undefined
  onOpenDeal?: OpenDeal | undefined
}

function Kanban({
  api,
  userId,
  search,
  onSearchChange,
  panel,
  onOpenDeal,
}: { api: DealsApi; userId: string } & SearchInAddress) {
  const { t } = useTranslation('deals')
  const { current } = useCurrentProject()
  if (!current) {
    return (
      <section>
        <h1 className="visually-hidden">{t('kanban.title')}</h1>
        <p>{t('kanban.noProject')}</p>
      </section>
    )
  }
  return (
    <CreateWindowHost key={current.id} part={panel ? search.deal : undefined}>
      <Board
        api={api}
        projectId={current.id}
        projectCode={current.code}
        userId={userId}
        search={search}
        onSearchChange={onSearchChange}
        panel={panel}
        onOpenDeal={onOpenDeal}
      />
    </CreateWindowHost>
  )
}

/**
 * Адрес списка сделок с тем, что видно на канбане: выбор меню, воронка, этап колонки (если
 * есть) и «закрытые» (тикет crm-pipedrive-look/48) — список читает их теми же параметрами
 * (list-selection.ts, `closed` — router.tsx).
 */
function listHref(
  projectCode: string,
  pipelineId: string,
  stageId: string | undefined,
  menu: ListMenuState,
  closed: boolean,
): string {
  const params: Record<string, string> = { ...menuSearchOf({ ...menu, pipeline: pipelineId }) }
  if (stageId) params.stage = stageId
  if (closed) params.closed = '1'
  return projectHref(projectCode, `/deals/list?${new URLSearchParams(params)}`)
}

/** Адрес канбана с тем, что на нём выбрано: вид «Воронка» переключателя ведёт сюда же. */
function boardHref(projectCode: string, pipelineId: string, search: AddressSearch): string {
  const params = new URLSearchParams({ pipeline: pipelineId })
  for (const [key, value] of Object.entries(search)) {
    if (typeof value === 'string') params.set(key, value)
  }
  return projectHref(projectCode, `/deals?${params}`)
}

/** Ключи запросов канбана проекта: всё под одним префиксом, чтобы обновлять разом. */
const boardKey = (projectId: string, ...rest: unknown[]) =>
  projectQueryKey(projectId, 'deals', 'board', ...rest)

/** Позиция id этапа в ключе колонки: [project, id, deals, board, column, pipeline, stage, …]. */
const STAGE_IN_KEY = 6

interface EditorState {
  saved: SavedFilterResponse | null
  value: FilterGroup
}

type BoardProps = {
  api: DealsApi
  projectId: string
  projectCode: string
  userId: string
} & SearchInAddress

/** Ключ настроек вида пользователя в проекте: один запрос на проект. */
const settingsKey = (projectId: string) => projectQueryKey(projectId, 'view-settings')

/**
 * Канбан открывается после ответа сервера о настройках вида (тикеты crm-filters/24,
 * crm-pipedrive-look/13): сортировка, воронка и выбор пользователя нужны до первых запросов
 * колонок, иначе порядок и воронка мигнут. Сервер не ответил — канбан открывается по памяти
 * браузера. Открытый канбан остаётся: после отказа в доступе настройки читаются заново, а в окне
 * «+ Новий фільтр» уже может быть введённое.
 */
function Board(props: BoardProps) {
  const { t } = useTranslation('deals')
  const viewSettings = useViewSettingsApi()
  const settings = useQuery({
    queryKey: settingsKey(props.projectId),
    queryFn: () => viewSettings.get(props.projectId),
    retry: false,
  })
  const opened = useHeld(settings.isPending ? undefined : true)
  if (!opened) {
    return (
      <section>
        <h1 className="visually-hidden">{t('kanban.title')}</h1>
        <Skeleton label={t('kanban.loading')} />
      </section>
    )
  }
  return <BoardView {...props} settings={settings.data ?? null} />
}

/** Выбор канбана для настройки на сервере: параметры адреса без воронки и сортировки. */
function selectionOf(view: KanbanView): KanbanSelection {
  const { filter_id, owner, team, q, filter } = menuSearchOf(view.menu)
  return {
    ...(filter_id !== undefined ? { filter_id } : {}),
    ...(owner !== undefined ? { owner } : {}),
    ...(team !== undefined ? { team } : {}),
    ...(q !== undefined ? { q } : {}),
    ...(filter !== undefined ? { filter } : {}),
    ...(view.closed ? { closed: '1' as const } : {}),
  }
}

/** Сравнимый вид выбора: порядок ключей один (jsonb в базе свой порядок не хранит). */
const SELECTION_KEYS = ['filter_id', 'owner', 'team', 'q', 'filter', 'closed'] as const
const selectionKey = (selection: KanbanSelection) =>
  JSON.stringify(SELECTION_KEYS.map((key) => selection[key] ?? null))

function BoardView({
  api,
  projectId,
  projectCode,
  userId,
  search,
  onSearchChange,
  panel,
  onOpenDeal,
  settings,
}: BoardProps & {
  /** Настройки вида с сервера; null — сервер их не отдал. */
  settings: ViewSettings | null
}) {
  const { t, i18n } = useTranslation('deals')
  const offlineText = useOfflineText()
  const format = useFormat()
  const { t: tl } = useTranslation('lists')
  const { t: tFilters } = useTranslation('filters')
  const queryClient = useQueryClient()
  const phone = useMediaQuery(PHONE_QUERY)
  /** Телефон: сортировка, условия и закрытые сделки развёрнуты кнопкой «Ще». */
  const [moreOpen, setMoreOpen] = useState(false)
  const moreId = useId()
  const nextTask = nextTaskFilter({
    field: t('nextTask.title'),
    state: (state) => t(`nextTask.state.${state}`),
  })
  const viewSettings = useViewSettingsApi()
  // Воронка без адреса: настройка пользователя на сервере, затем память браузера, затем первая
  // (тикет crm-pipedrive-look/13). Смена воронки на экране — новая настройка.
  const [chosenPipeline, setChosenPipeline] = useState(settings?.kanbanPipelineId ?? null)
  const [storedPipeline] = useState(() => readStoredPipeline(projectId))
  // Выбор канбана: адрес, иначе настройка пользователя на сервере (тикет crm-pipedrive-look/13),
  // иначе память браузера (тикеты crm-filters/12, 19). Сортировка из памяти — только если сервер
  // не отдал настройки.
  const [stored] = useState(() => readStoredView(userId, projectId))
  const [opened] = useState(() => initialView(search, settings?.kanbanSelection ?? stored))
  const [view, setView] = useState(opened)
  const { menu, closed } = view
  const [notice, setNotice] = useState<Notice>(null)
  useAutoHide(notice?.autoHide ? notice : null, setNotice)
  const { show: showWindow } = useCreateWindow()
  const [losing, setLosing] = useState<BoardDeal | null>(null)
  const [dragged, setDragged] = useState<BoardDeal | null>(null)
  const [filling, setFilling] = useState<Filling | null>(null)
  const missingText = useMissingFieldsText()
  const fillErrorText = useFillErrorText()
  const warnOwner = useOwnerWarning()
  const [editor, setEditor] = useState<EditorState | null>(null)
  // Строка «Додати умову» держит черновики у себя: новый ключ — черновики заново из выбора.
  const [quickKey, setQuickKey] = useState(0)

  const pipelines = useQuery({
    queryKey: boardKey(projectId, 'pipelines'),
    queryFn: () => api.pipelines(projectId),
    retry: false,
  })
  const ownersQuery = filterOwnersQuery(api.menu, projectId)
  const assignees = useAssignees(ownersQuery) ?? []
  const teams = useQuery({
    queryKey: boardKey(projectId, 'teams'),
    queryFn: () => api.menu.teams(projectId),
    retry: false,
  })
  const filterOwners = useFilterOwners(api.menu, projectId)
  const ownerOptions = useOwnerOptions(filterOwners)
  const saved = useSavedFilters(api.menu, projectId, 'deals')
  // «Сортувати за» (тикет crm-filters/24): адрес или выбор на экране, иначе настройка
  // пользователя на сервере (Board ждёт её ответа), иначе память браузера.
  const sort: KanbanSort =
    view.sort ?? settings?.dealKanbanSort ?? sortFromParam(stored.sort) ?? DEFAULT_KANBAN_SORT

  const active = (pipelines.data ?? []).filter((p) => p.archivedAt === null)
  const pipeline =
    active.find((p) => p.id === search.pipeline) ??
    active.find((p) => p.id === chosenPipeline) ??
    active.find((p) => p.id === storedPipeline) ??
    active[0]
  // В адресе — показанный вид: воронка (и когда её там не было, и когда там чужая или архивная),
  // выбор меню, сортировка и «закрытые»; запись заменяется, а не добавляется.
  const shownPipelineId = pipeline?.id
  const shown = searchOfView(view, sort)
  const inAddress = addressKey(search)
  const wanted = addressKey({ pipeline: shownPipelineId, ...shown })
  useEffect(() => {
    if (shownPipelineId !== undefined && wanted !== inAddress) {
      onSearchChange?.(toRoute({ pipeline: shownPipelineId, ...searchOfView(view, sort) }))
    }
  }, [shownPipelineId, view, sort, wanted, inAddress, onSearchChange])
  const storedKey = JSON.stringify(shown)
  // biome-ignore lint/correctness/useExhaustiveDependencies: запись — по смене выбора (storedKey)
  useEffect(() => storeView(userId, projectId, shown), [userId, projectId, storedKey])

  // Воронка и выбор — за пользователем на сервере (тикет crm-pipedrive-look/13): запись — только
  // когда показанное отличается от уже сохранённого, одним запросом на изменение. Без настройки
  // на сервере (или без ответа) точка отсчёта — показанное при открытии: открытие не пишет.
  const selection = selectionOf(view)
  const selectionNow = selectionKey(selection)
  const synced = useRef({
    pipeline: settings?.kanbanPipelineId ?? null,
    selection: selectionKey(settings?.kanbanSelection ?? selectionOf(opened)),
  })
  // biome-ignore lint/correctness/useExhaustiveDependencies: запись — по смене воронки или выбора
  useEffect(() => {
    if (shownPipelineId === undefined) return
    const last = synced.current
    const change: ViewSettingsChange = {}
    if (last.pipeline !== null && last.pipeline !== shownPipelineId) {
      change.kanbanPipelineId = shownPipelineId
    }
    if (last.selection !== selectionNow) change.kanbanSelection = selection
    synced.current = { pipeline: shownPipelineId, selection: selectionNow }
    if (Object.keys(change).length === 0) return
    queryClient.setQueryData<ViewSettings>(settingsKey(projectId), (prev) =>
      prev ? { ...prev, ...change } : prev,
    )
    // Не записалось — выбор остаётся на экране, в адресе и в памяти браузера: сообщения нет.
    viewSettings.save(projectId, change).catch(() => undefined)
  }, [shownPipelineId, selectionNow])

  // Выбранного фильтра нет среди видимых (удалён или стал невидим) — выдачу с ним не просим.
  const chosenId = menu.selection.kind === 'filter' ? menu.selection.id : null
  const gone =
    chosenId !== null && saved.isSuccess && !saved.data.some((filter) => filter.id === chosenId)
  const ready = chosenId === null || (!saved.isPending && !gone)
  const scope = boardScope(view)
  const scopeKey = JSON.stringify(scope)
  const aggregates = useQuery({
    queryKey: boardKey(projectId, 'aggregates', pipeline?.id, scopeKey),
    queryFn: () => api.aggregates(projectId, pipeline?.id ?? '', scope),
    enabled: pipeline !== undefined && ready,
    retry: false,
  })
  // Сервер отказал из-за выбора (400, 422 — например, условие по полю, которое убрали в архив):
  // выбор, с которым канбан открылся (адрес, память браузера), мог устареть — он молча
  // сбрасывается, как негодный фильтр в адресе. Выбор пользователя на экране не сбрасывается.
  // После сброса вид — уже не начальный объект, поэтому сброс один.
  const rejected =
    aggregates.error instanceof DealsApiError &&
    (aggregates.error.status === 400 || aggregates.error.status === 422)
  useEffect(() => {
    if (rejected && view === opened) setView({ ...view, menu: EMPTY_MENU })
  }, [rejected, view, opened])
  // Удалённый или ставший невидимым фильтр (нет в списке фильтров или выдача ответила 404) —
  // «Усі угоди» с сообщением; быстрые условия, сортировка и «закрытые» остаются.
  const notFound =
    aggregates.error instanceof DealsApiError &&
    aggregates.error.status === 404 &&
    aggregates.error.code === 'FILTER_NOT_FOUND'
  const lost = gone || (chosenId !== null && notFound)
  // biome-ignore lint/correctness/useExhaustiveDependencies: сброс — один раз на пропавший фильтр
  useEffect(() => {
    if (!lost) return
    setNotice({ kind: 'status', text: tl('menu.gone', { all: tFilters('menu.all.deals') }) })
    setView((prev) => ({ ...prev, menu: { ...prev.menu, selection: ALL_SELECTION } }))
  }, [lost])
  // Пользовательские поля (тикет crm-fields/07): условия фильтра и до 7 полей на карточке,
  // их выбирает администратор в настройках воронки.
  const fields = useQuery({
    queryKey: boardKey(projectId, 'fields'),
    queryFn: () => api.fields(projectId),
    retry: false,
  })
  const cardFieldIds = useQuery({
    queryKey: boardKey(projectId, 'card-fields', pipeline?.id),
    queryFn: () => api.cardFields(projectId, pipeline?.id ?? ''),
    enabled: pipeline !== undefined,
    retry: false,
  })
  // Права роли: поля групп «только чтение» форма заполнения показывает без правки (тикет
  // crm-fields/04), видимости «Зберегти як фільтр». Тот же ключ, что у карточки сделки и
  // списков: один запрос на проект.
  const access = useQuery({
    queryKey: projectQueryKey(projectId, 'access'),
    queryFn: () => api.access(projectId),
    retry: false,
  })
  const customFields = liveFields(fields.data)
  const cardFields = (cardFieldIds.data?.fieldIds ?? []).flatMap((id) =>
    customFields.filter((f) => f.id === id),
  )
  const cardFormat: CustomFormat = {
    language: i18n.language,
    formatter: format,
    users: new Map(assignees.map((o) => [o.id, o.name] as const)),
    yes: t('card.yes'),
    no: t('card.no'),
  }
  const lostReasons = useQuery({
    queryKey: boardKey(projectId, 'lost-reasons'),
    queryFn: () => api.lostReasons(projectId),
    enabled: losing !== null,
    retry: false,
  })
  // Товары, типы задач и причины проигрыша — у условий-ссылок, как в списке (тикет crm-filters/32).
  const directories = useConditionDirectories(api.menu, projectId)
  const options = {
    ...dealFilterOptions(active, ownerOptions, { teams: teams.data ?? [], ...directories }),
    ...nextTask.options,
  }
  // «Моя команда» — по своей команде из GET /project/access (тикет crm-filters/31).
  const visibilities: readonly SavedFilterVisibility[] = access.data
    ? allowedVisibilities(access.data)
    : ['personal']
  const total = aggregates.data?.stages.reduce((sum, stage) => sum + stage.count, 0)
  const unsaved = conditionCount(menu.tree)

  function changeMenu(next: ListMenuState) {
    setView({ ...view, menu: next })
  }

  /** Пункт меню «Фільтр» или закреплённый фильтр; снимает незбережений фильтр (один пункт). */
  function select(selection: FilterSelection) {
    setNotice(null)
    const filter =
      selection.kind === 'filter' ? saved.data?.find((f) => f.id === selection.id) : undefined
    if (filter && filter.unavailableConditions > 0) {
      setNotice({
        kind: 'status',
        text: tl('menu.unavailable', { name: filter.name, count: filter.unavailableConditions }),
      })
    }
    changeMenu({ ...menu, selection, tree: EMPTY_FILTER })
  }

  /** «Застосувати» редактора — незбережений фильтр, меню переходит на «Усі». */
  function applyTree(tree: FilterGroup) {
    setEditor(null)
    changeMenu({ ...menu, selection: ALL_SELECTION, tree })
  }

  async function refreshFilters() {
    await queryClient.invalidateQueries({ queryKey: filterMenuKeys.all(projectId, 'deals') })
  }

  /** «Зберегти» и «Зберегти як новий» редактора: сохранённый фильтр становится выбором меню. */
  async function saveFilter({ id, ...input }: SaveFilterRequest) {
    const result =
      id === null
        ? await api.menu.createFilter(projectId, { type: 'deals', ...input })
        : await api.menu.updateFilter(projectId, id, input)
    await refreshFilters()
    // Условия фильтра могли измениться: колонки с тем же filter_id перечитываются.
    void queryClient.invalidateQueries({ queryKey: boardKey(projectId) })
    setEditor(null)
    setNotice({ kind: 'status', text: tl('menu.saved', { name: result.name }), autoHide: true })
    changeMenu({ ...menu, selection: { kind: 'filter', id: result.id }, tree: EMPTY_FILTER })
  }

  async function deleteFilter(filter: SavedFilterResponse) {
    await api.menu.deleteFilter(projectId, filter.id)
    await refreshFilters()
    setEditor(null)
    setNotice({ kind: 'status', text: tl('menu.deleted'), autoHide: true })
    if (chosenId === filter.id) changeMenu({ ...menu, selection: ALL_SELECTION })
  }

  /** «Сортувати за» и стрелка: выбор — сразу на экране и за пользователем на сервере. */
  function chooseSort(next: KanbanSort) {
    setView({ ...view, sort: next })
    queryClient.setQueryData<ViewSettings>(settingsKey(projectId), (prev) =>
      prev ? { ...prev, dealKanbanSort: next } : prev,
    )
    viewSettings.save(projectId, { dealKanbanSort: next }).catch(() => {
      setNotice({ kind: 'alert', text: t('kanban.sort.saveFailed') })
    })
  }

  const pinned = (
    <PinnedFilters
      api={api.menu}
      projectId={projectId}
      type="deals"
      selection={menu.selection}
      onSelect={select}
    />
  )
  const sortChoice = (
    <SortChoice
      sort={sort}
      onChange={chooseSort}
      columnLabel={(column) => t(`kanban.sort.columns.${column}`)}
    />
  )
  const conditions = (
    <ToolbarRow
      start={
        <QuickConditions
          key={quickKey}
          api={api.menu}
          projectId={projectId}
          entity="deals"
          value={{ selection: menu.selection, quick: menu.quick }}
          onChange={(quick) => changeMenu({ ...menu, quick })}
          options={options}
          customFields={customFields}
          fieldLabels={nextTask.fieldLabels}
          visibilities={visibilities}
          ownTeams={access.data?.teams ?? []}
          onSaved={(filter) => {
            setQuickKey((n) => n + 1)
            changeMenu({
              ...menu,
              selection: { kind: 'filter', id: filter.id },
              quick: [],
              tree: EMPTY_FILTER,
            })
          }}
          aside={
            <Button size="sm" variant="quiet" onClick={() => setView({ ...view, closed: !closed })}>
              {closed ? t('kanban.hideClosed') : t('kanban.showClosed')}
            </Button>
          }
        />
      }
    />
  )
  /** Сколько включено за «Ще» на телефоне: свёрнутая строка не прячет, что доска сужена. */
  const moreActive = menu.quick.length + (closed ? 1 : 0)

  const header = (
    // Поиск записи у условий-ссылок «Організація», «Контакт» (тикет crm-filters/32).
    <RecordLookupProvider api={api.menu} projectId={projectId}>
      {/*
       * Панель в три строки, как в Pipedrive §2.1 (тикет crm-pipedrive-look/50): виды и «+ Угода» |
       * счётчик, воронка, фильтр; закреплённые фильтры | сортировка; «Додати умову» | закрытые.
       * <h1> — только для чтения с экрана: название раздела — в верхней панели (тикет 63).
       */}
      <PageToolbar className="kanban-toolbar">
        <ToolbarRow
          start={
            <>
              {pipeline && (
                <ViewSwitcher
                  current="pipeline"
                  hrefs={{
                    pipeline: boardHref(projectCode, pipeline.id, searchOfView(view, sort)),
                    list: listHref(projectCode, pipeline.id, undefined, menu, closed),
                  }}
                />
              )}
              <h1 className="visually-hidden">{t('kanban.title')}</h1>
              {pipeline && (
                <CreateButton
                  onClick={() =>
                    showWindow(
                      <NewDealWindow
                        api={api}
                        projectId={projectId}
                        pipelines={active}
                        pipelineId={pipeline.id}
                        ownersQuery={ownersQuery}
                        userId={userId}
                        onClose={() => showWindow(null)}
                        onCreated={() => {
                          showWindow(null)
                          setNotice({ kind: 'status', text: t('kanban.created') })
                          void queryClient.invalidateQueries({ queryKey: boardKey(projectId) })
                        }}
                      />,
                    )
                  }
                >
                  {t('kanban.newDeal')}
                </CreateButton>
              )}
            </>
          }
          end={
            pipeline && (
              <>
                {total !== undefined && (
                  <span className="kanban-count" role="status" aria-label={t('kanban.countLabel')}>
                    {t('count', { count: total })}
                  </span>
                )}
                {/* Без видимой подписи, как в Pipedrive: имя «Воронка» — для читалки. */}
                <Select
                  size="sm"
                  aria-label={t('kanban.pipeline')}
                  className="kanban-toolbar__pipeline"
                  value={pipeline.id}
                  onChange={(event) => {
                    storePipeline(projectId, event.target.value)
                    setChosenPipeline(event.target.value)
                    onSearchChange?.(
                      toRoute({ pipeline: event.target.value, ...searchOfView(view, sort) }),
                    )
                  }}
                >
                  {active.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                </Select>
                <FilterMenu
                  api={api.menu}
                  projectId={projectId}
                  type="deals"
                  selection={menu.selection}
                  onSelect={select}
                  owners={{ users: filterOwners, teams: teams.data ?? [] }}
                  userId={userId}
                  onCreate={() => setEditor({ saved: null, value: EMPTY_FILTER })}
                  onEdit={(filter) => setEditor({ saved: filter, value: filter.conditions })}
                />
                {unsaved > 0 && (
                  <span className="kanban-unsaved">
                    <Button size="sm" onClick={() => setEditor({ saved: null, value: menu.tree })}>
                      {tl('menu.unsaved', { count: unsaved })}
                    </Button>
                    <Button
                      size="sm"
                      variant="quiet"
                      icon
                      aria-label={tl('menu.clearUnsaved')}
                      title={tl('menu.clearUnsaved')}
                      onClick={() => applyTree(EMPTY_FILTER)}
                    >
                      ×
                    </Button>
                  </span>
                )}
              </>
            )
          }
        />
        {pipeline && (
          <>
            {/*
             * Телефон (тикет crm-pipedrive-look/74): быстрые фильтры — одной строкой.
             * Закреплённые листаются вбок; сортировка, условия и закрытые сделки — за «Ще».
             * Условия на своём месте при любой ширине: поворот телефона не создаёт строку «Додати
             * умову» заново, и начатое условие без значения остаётся (тикет 86).
             */}
            <ToolbarRow
              start={pinned}
              end={
                phone ? (
                  <Button
                    size="sm"
                    aria-expanded={moreOpen}
                    aria-controls={moreId}
                    aria-label={
                      moreActive > 0
                        ? t('kanban.moreActive', { active: moreActive })
                        : t('kanban.moreLabel')
                    }
                    onClick={() => setMoreOpen(!moreOpen)}
                  >
                    {t('kanban.more')}
                    {moreActive > 0 && <Badge>{moreActive}</Badge>}
                    <span aria-hidden="true">{moreOpen ? '▴' : '▾'}</span>
                  </Button>
                ) : (
                  sortChoice
                )
              }
            />
            <div id={moreId} className="kanban-more" hidden={phone && !moreOpen}>
              {phone && <ToolbarRow start={sortChoice} />}
              {conditions}
            </div>
          </>
        )}
      </PageToolbar>
      {editor && (
        <FilterEditor
          entity="deals"
          open
          value={editor.value}
          options={options}
          fieldLabels={nextTask.fieldLabels}
          customFields={customFields}
          onApply={applyTree}
          onClose={() => setEditor(null)}
          saved={editor.saved}
          visibilities={visibilities}
          ownTeams={access.data?.teams ?? []}
          onSave={saveFilter}
          onDelete={deleteFilter}
          userId={userId}
        />
      )}
    </RecordLookupProvider>
  )

  // ---- Боковая панель сделки (тикет crm-pipedrive-look/09) -------------------------------------
  // Открытая сделка — в адресе (`deal`). Стрелки идут по колонке, откуда сделку открыли
  // (`anchor`): сделка ушла из колонки (выиграна, другой этап) — соседи считаются от её
  // последнего места. Открыта ссылкой — колонка по этапу сделки из карточки (тот же запрос).
  const openDealId = panel ? search.deal : undefined
  const [anchor, setAnchor] = useState<PanelAnchor | null>(null)
  const [focusTitle, setFocusTitle] = useState(false)
  const [openedHere, setOpenedHere] = useState(false)
  const [returnFocus, setReturnFocus] = useState<string | null>(null)
  const linked = useQuery({
    queryKey: projectQueryKey(projectId, 'deal', openDealId),
    queryFn: () => (panel ? panel.api.deal(projectId, openDealId ?? '') : Promise.reject()),
    enabled: openDealId !== undefined && anchor === null,
    retry: false,
  })
  const linkedStage =
    linked.data && linked.data.pipelineId === pipeline?.id ? linked.data.stageId : undefined
  const anchorStage = openDealId === undefined ? undefined : (anchor?.stageId ?? linkedStage)
  const panelColumn = useInfiniteQuery({
    ...columnQuery({
      api,
      projectId,
      pipelineId: pipeline?.id ?? '',
      stageId: anchorStage ?? '',
      scope,
      sort,
    }),
    enabled: anchorStage !== undefined && pipeline !== undefined && ready,
  })
  const panelItems = panelColumn.data?.pages.flatMap((page) => page.items) ?? []
  const at = panelItems.findIndex((deal) => deal.id === openDealId)
  useEffect(() => {
    if (
      anchorStage !== undefined &&
      at >= 0 &&
      (anchor?.index !== at || anchor.stageId !== anchorStage)
    ) {
      setAnchor({ stageId: anchorStage, index: at })
    }
  }, [anchor, anchorStage, at])
  // Панель закрыта (×, Escape, «назад», удаление сделки): колонки перечитываются, фокус — на
  // карточку сделки, которая была открыта.
  const wasOpen = useRef(openDealId)
  useEffect(() => {
    if (wasOpen.current !== undefined && openDealId === undefined) {
      setAnchor(null)
      setOpenedHere(false)
      void queryClient.invalidateQueries({ queryKey: boardKey(projectId) })
    }
    wasOpen.current = openDealId
  }, [openDealId, queryClient, projectId])
  useEffect(() => {
    if (openDealId !== undefined || returnFocus === null) return
    setReturnFocus(null)
    const card = [...document.querySelectorAll<HTMLElement>('.kanban-card')].find(
      (node) => node.dataset.dealId === returnFocus,
    )
    card?.querySelector<HTMLElement>('.deal-card__title')?.focus()
  }, [openDealId, returnFocus])

  /** Нажатие на карточку: панель с этой сделкой; соседи — по колонке `stageId`. */
  function openDeal(deal: BoardDeal, stageId: string, index: number) {
    setAnchor({ stageId, index })
    setFocusTitle(true)
    if (openDealId === undefined) setOpenedHere(true)
    // Панель уже открыта — заменить сделку, иначе «назад» пришлось бы нажимать дважды.
    onOpenDeal?.(deal.id, openDealId === undefined ? 'push' : 'replace')
  }

  function stepTo(deal: BoardDeal, index: number) {
    if (anchorStage === undefined) return
    setAnchor({ stageId: anchorStage, index })
    setFocusTitle(false)
    onOpenDeal?.(deal.id, 'replace')
  }

  function closePanel() {
    if (openDealId === undefined) return
    setReturnFocus(openDealId)
    onOpenDeal?.(undefined, openedHere ? 'back' : 'replace')
  }

  // Место сделки в колонке: где она сейчас или, если ушла, где была.
  const place = at >= 0 ? at : (anchor?.index ?? -1)
  const nextPlace = at >= 0 ? place + 1 : place
  const previousDeal = place > 0 ? panelItems[place - 1] : undefined
  const nextDeal = place >= 0 ? panelItems[nextPlace] : undefined
  const moreInColumn = panelColumn.hasNextPage && panelItems.length < COLUMN_LIMIT
  const { fetchNextPage: fetchPanelPage } = panelColumn
  const onPrevious = previousDeal ? () => stepTo(previousDeal, place - 1) : null
  const onNext = nextDeal
    ? () => stepTo(nextDeal, nextPlace)
    : place >= 0 && moreInColumn
      ? async () => {
          // На краю загруженной части — следующая страница колонки.
          const loaded = await fetchPanelPage()
          const following = loaded.data?.pages.flatMap((page) => page.items)[nextPlace]
          if (following) stepTo(following, nextPlace)
        }
      : null

  const sidePanel = panel && openDealId !== undefined && (
    <CreateWindowPart part={openDealId}>
      <DealPanel
        dealId={openDealId}
        projectId={projectId}
        projectCode={projectCode}
        api={panel.api}
        timeline={panel.timeline}
        user={panel.user}
        onPrevious={onPrevious}
        onNext={onNext}
        onClose={closePanel}
        onChange={() => void queryClient.invalidateQueries({ queryKey: boardKey(projectId) })}
        focusTitle={focusTitle}
      />
    </CreateWindowPart>
  )

  if (pipelines.isPending) {
    return (
      <section>
        {header}
        <Skeleton label={t('kanban.loading')} />
      </section>
    )
  }
  if (loadFailed(pipelines)) {
    const denied = pipelines.error instanceof DealsApiError && pipelines.error.status === 403
    return (
      <section>
        {header}
        <p className="ui-notice" role="alert">
          {denied ? t('kanban.noAccess') : t('kanban.loadFailed')}
        </p>
      </section>
    )
  }
  if (!pipeline) {
    return (
      <section>
        {header}
        <p>{t('kanban.noPipelines')}</p>
      </section>
    )
  }

  const stages = pipeline.stages
  const aggregateOf = (stageId: string): StageAggregate | undefined =>
    aggregates.data?.stages.find((s) => s.stageId === stageId)

  function errorText(error: unknown): string {
    const badField = fillErrorText(error)
    if (badField) return badField
    if (!(error instanceof DealsApiError)) return offlineText(error) ?? t('errors.unknown')
    const missing = readRequiredFieldsMissing(error.code, error.details)
    if (missing) {
      return error.code === 'STAGE_REQUIREMENTS_MISSING'
        ? t('errors.STAGE_REQUIREMENTS_MISSING', { fields: missingText(missing) })
        : t('errors.REQUIRED_FIELDS_MISSING', { fields: missingText(missing) })
    }
    return t(`errors.${error.code}`, { defaultValue: t('errors.unknown') })
  }

  // ---- Действия: карточка меняется сразу, отказ возвращает кэш колонок как был ----------------

  const columnsKey = boardKey(projectId, 'column', pipeline.id)

  function editColumns(edit: (page: DealsPage, stageId: unknown, index: number) => DealsPage) {
    for (const query of queryClient.getQueryCache().findAll({ queryKey: columnsKey })) {
      const stageId = query.queryKey[STAGE_IN_KEY]
      queryClient.setQueryData<InfiniteData<DealsPage>>(query.queryKey, (data) =>
        data ? { ...data, pages: data.pages.map((page, i) => edit(page, stageId, i)) } : data,
      )
    }
  }

  const withoutDeal = (dealId: string) => (page: DealsPage) => ({
    ...page,
    items: page.items.filter((d) => d.id !== dealId),
  })

  /**
   * Действие с карточкой: `onMissing` — что делать с отказом о незаполненных обязательных
   * полях (открыть форму заполнения); `onRefused` — куда показать остальные отказы, без него —
   * сообщением над доской.
   */
  async function perform(
    change: () => Promise<void>,
    optimistic: () => void,
    done: string,
    onMissing?: (missing: RequiredFieldsMissing) => void,
    onRefused = (text: string) => setNotice({ kind: 'alert', text }),
  ) {
    setNotice(null)
    await queryClient.cancelQueries({ queryKey: columnsKey })
    const snapshot = queryClient.getQueriesData<InfiniteData<DealsPage>>({ queryKey: columnsKey })
    optimistic()
    try {
      await change()
      setNotice({ kind: 'status', text: done })
    } catch (error) {
      // Данных в кэше уже нет — за это время сервер отказал в доступе: снимок их не возвращает.
      for (const [key, data] of snapshot)
        queryClient.setQueryData(key, (now: typeof data) => now && data)
      const missing =
        error instanceof DealsApiError ? readRequiredFieldsMissing(error.code, error.details) : null
      if (missing && onMissing) onMissing(missing)
      else if (error instanceof AlreadyFilledError) {
        setFilling(null)
        setNotice({ kind: 'alert', text: errorText(error) })
      } else onRefused(errorText(error))
    } finally {
      void queryClient.invalidateQueries({ queryKey: boardKey(projectId) })
    }
  }

  /** Отказ повтора из формы заполнения — в ней же. */
  const fillingRefused = (text: string) =>
    setFilling((current) => current && { ...current, busy: false, error: text })

  /** Ответственный из формы заполнения сделки не увидит (тикет crm-build/33) — уведомление. */
  const warnFilledOwner = (answer: DealWarnings, { fill }: FilledValues) =>
    warnOwner(answer, assignees.find((o) => o.id === fill?.ownerId)?.name ?? '')

  function moveDeal(deal: BoardDeal, stage: StageSummary, filled?: Filled) {
    // Выигранную и проигранную открывают заново в карточке сделки, не на канбане.
    if (deal.stageId === stage.id || deal.status !== 'open') return
    const moved = { ...deal, stageId: stage.id }
    void perform(
      async () => {
        if (!filled) {
          await api.changeStage(projectId, deal.id, stage.id)
          return
        }
        const answer = await filled.attempt.create(filled.values, ({ custom, fill }, key) =>
          api.changeStage(projectId, deal.id, stage.id, custom, fill, key),
        )
        warnFilledOwner(answer, filled.values)
        setFilling(null)
      },
      () => {
        const remove = withoutDeal(deal.id)
        editColumns((page, stageId, index) => {
          const rest = remove(page)
          return stageId === stage.id && index === 0
            ? { ...rest, items: [moved, ...rest.items] }
            : rest
        })
      },
      t('kanban.moved', { title: deal.title, stage: stage.name }),
      (missing) =>
        setFilling({
          title: t('fill.stage', { stage: stage.name }),
          deal,
          missing,
          retry: (values) => moveDeal(deal, stage, values),
        }),
      filled ? fillingRefused : undefined,
    )
  }

  function winDeal(deal: BoardDeal, filled?: Filled) {
    void perform(
      async () => {
        if (!filled) {
          await api.win(projectId, deal.id)
          return
        }
        const answer = await filled.attempt.create(filled.values, ({ custom, fill }, key) =>
          api.win(projectId, deal.id, custom, fill, key),
        )
        warnFilledOwner(answer, filled.values)
        setFilling(null)
      },
      () => editColumns(withoutDeal(deal.id)),
      t('kanban.won', { title: deal.title }),
      (missing) =>
        setFilling({
          title: t('fill.win'),
          deal,
          missing,
          retry: (values) => winDeal(deal, values),
        }),
      filled ? fillingRefused : undefined,
    )
  }

  /** Карточка уходит с доски сразу; ответ — null или текст отказа: его показывает окно. */
  async function loseDeal(deal: BoardDeal, input: LoseInput): Promise<string | null> {
    let refused: string | null = null
    await perform(
      () => api.lose(projectId, deal.id, input),
      () => editColumns(withoutDeal(deal.id)),
      t('kanban.lost', { title: deal.title }),
      undefined,
      (text) => {
        refused = text
      },
    )
    return refused
  }

  function takeDeal(deal: BoardDeal) {
    void perform(
      () => api.take(projectId, deal.id),
      () => undefined,
      t('kanban.taken', { title: deal.title }),
    )
  }

  function actionsFor(deal: BoardDeal): MenuItem[] {
    if (deal.status !== 'open') return []
    return [
      ...stages
        .filter((stage) => stage.id !== deal.stageId)
        .map((stage) => ({
          id: `stage-${stage.id}`,
          label: t('card.moveTo', { stage: stage.name }),
          onSelect: () => moveDeal(deal, stage),
        })),
      { id: 'win', label: t('card.win'), onSelect: () => winDeal(deal) },
      { id: 'lose', label: t('card.lose'), danger: true, onSelect: () => setLosing(deal) },
    ]
  }

  const column = (stage: StageSummary) => (
    <StageColumn
      key={stage.id}
      api={api}
      projectId={projectId}
      userId={userId}
      projectCode={projectCode}
      pipeline={pipeline}
      stage={stage}
      menu={menu}
      scope={scope}
      sort={sort}
      ready={ready}
      aggregate={aggregateOf(stage.id)}
      rateDate={aggregates.data?.rateDate ?? null}
      phone={phone}
      dragged={dragged}
      onDragStart={setDragged}
      onDragEnd={() => setDragged(null)}
      onDrop={(deal) => {
        // Карточка уезжает из колонки сразу: dragend с убранного узла может не прийти.
        setDragged(null)
        moveDeal(deal, stage)
      }}
      actionsFor={actionsFor}
      onTake={takeDeal}
      cardFields={cardFields}
      cardFormat={cardFormat}
      openDealId={openDealId}
      {...(panel
        ? { onOpen: (deal: BoardDeal, index: number) => openDeal(deal, stage.id, index) }
        : {})}
    />
  )

  return (
    <section className="kanban">
      {header}
      {notice && (
        <p className="ui-notice" role={notice.kind}>
          {notice.text}
        </p>
      )}
      <StaleNotice queryKey={boardKey(projectId)} />
      {stages.length === 0 ? (
        <p>{t('kanban.noStages')}</p>
      ) : phone ? (
        <Tabs
          label={t('kanban.stages')}
          tabs={stages.map((stage) => ({
            id: stage.id,
            label: (
              <>
                {stage.name} <Badge>{aggregateOf(stage.id)?.count ?? 0}</Badge>
              </>
            ),
            content: column(stage),
          }))}
        />
      ) : (
        <section className="kanban-board" aria-label={t('kanban.board', { name: pipeline.name })}>
          {stages.map(column)}
        </section>
      )}
      {dragged && !phone && (
        <DropZones
          onWin={() => {
            winDeal(dragged)
            setDragged(null)
          }}
          onLose={() => {
            setLosing(dragged)
            setDragged(null)
          }}
        />
      )}
      {filling && (
        <RequiredFieldsDialog
          // Другое действие — новая форма; новый отказ на то же — та же, введённое остаётся.
          key={`${filling.deal.id}:${filling.title}`}
          projectId={projectId}
          title={filling.title}
          missing={filling.missing}
          fields={customFields}
          values={filling.deal.custom ?? {}}
          deal={filling.deal}
          userId={userId}
          permissions={access.data?.permissions ?? null}
          members={assignees.map((o) => ({
            userId: o.id,
            name: o.name,
            disabled: false,
          }))}
          busy={filling.busy ?? false}
          error={filling.error ?? null}
          onCancel={() => setFilling(null)}
          onSubmit={(values, attempt) => {
            setFilling({ ...filling, busy: true, error: null })
            filling.retry({ values, attempt })
          }}
        />
      )}
      {losing && (
        <KanbanLostDialog
          api={api}
          projectId={projectId}
          groups={lostReasons.data}
          onClose={() => setLosing(null)}
          lose={(input) => loseDeal(losing, input)}
          onLateRefusal={(text) => setNotice({ kind: 'alert', text })}
        />
      )}
      {sidePanel}
    </section>
  )
}

/**
 * Окно проигрыша канбана: требует ли проект причину — спрашивается при каждом открытии. Окно ждёт
 * ответа API: успех его закрывает, отказ виден в нём, а набранное остаётся.
 */
function KanbanLostDialog({
  api,
  projectId,
  groups,
  onClose,
  lose,
  onLateRefusal,
}: Pick<ComponentProps<typeof LostDialog>, 'groups' | 'onClose'> & {
  api: DealsApi
  projectId: string
  /** Проиграть; ответ — null или текст отказа. */
  lose: (input: LoseInput) => Promise<string | null>
  /** Отказ пришёл, когда окно уже закрыли. */
  onLateRefusal: (text: string) => void
}) {
  const required = useLostReasonRequired(projectId, api.lostReasonRequired)
  const [busy, setBusy] = useState(false)
  const [refused, setRefused] = useState<string | null>(null)
  const open = useRef(true)
  useEffect(() => {
    open.current = true
    return () => {
      open.current = false
    }
  }, [])

  async function submit(input: LoseInput) {
    setBusy(true)
    setRefused(null)
    const text = await lose(input)
    // Окно закрыли, не дождавшись ответа: на его месте может быть окно другой сделки.
    if (!open.current) {
      if (text !== null) onLateRefusal(text)
      return
    }
    setBusy(false)
    if (text === null) return onClose()
    setRefused(text)
    // Требование могли включить, пока окно открыто.
    void required.refetch()
  }

  return (
    <LostDialog
      groups={groups}
      reasonRequired={required.data === true}
      busy={busy}
      error={
        refused !== null && (
          <p className="ui-notice" role="alert">
            {refused}
          </p>
        )
      }
      onClose={onClose}
      onSubmit={(input) => void submit(input)}
    />
  )
}

/** Цель перетаскивания: dragover с preventDefault разрешает бросить сюда. */
function dropTarget(onDrop: () => void, setOver: (over: boolean) => void) {
  return {
    onDragOver: (event: DragEvent) => {
      event.preventDefault()
      setOver(true)
    },
    onDragLeave: () => setOver(false),
    onDrop: (event: DragEvent) => {
      event.preventDefault()
      setOver(false)
      onDrop()
    },
  }
}

function DropZones({ onWin, onLose }: { onWin: () => void; onLose: () => void }) {
  const { t } = useTranslation('deals')
  const [over, setOver] = useState<'won' | 'lost' | null>(null)
  return (
    <div className="kanban-dropzones">
      <div
        className={cx('kanban-dropzone', over === 'won' && 'kanban-dropzone--over')}
        {...dropTarget(onWin, (on) => setOver(on ? 'won' : null))}
      >
        {t('kanban.dropWon')}
      </div>
      <div
        className={cx(
          'kanban-dropzone',
          'kanban-dropzone--lost',
          over === 'lost' && 'kanban-dropzone--over',
        )}
        {...dropTarget(onLose, (on) => setOver(on ? 'lost' : null))}
      >
        {t('kanban.dropLost')}
      </div>
    </div>
  )
}

/** Где в колонке открытая в панели сделка: этап колонки и последнее известное место. */
interface PanelAnchor {
  stageId: string
  index: number
}

/**
 * Запрос страниц колонки: им пользуются колонка и стрелки боковой панели — один ключ, один кэш.
 * `enabled` задаёт тот, кто вызывает.
 */
function columnQuery({
  api,
  projectId,
  pipelineId,
  stageId,
  scope,
  sort,
}: {
  api: DealsApi
  projectId: string
  pipelineId: string
  stageId: string
  scope: BoardScope
  sort: KanbanSort | null
}) {
  return infiniteQueryOptions({
    queryKey: boardKey(
      projectId,
      'column',
      pipelineId,
      stageId,
      JSON.stringify(scope),
      sort && sortName(sort),
    ),
    queryFn: ({ pageParam }) =>
      api.stagePage(projectId, {
        pipelineId,
        stageId,
        ...scope,
        ...(sort === null ? {} : { sort: sortName(sort) }),
        ...(pageParam === null ? {} : { cursor: pageParam }),
      }),
    initialPageParam: null as string | null,
    getNextPageParam: (last: DealsPage) => last.nextCursor,
    retry: false,
  })
}

function StageColumn({
  api,
  projectId,
  userId,
  projectCode,
  pipeline,
  stage,
  menu,
  scope,
  sort,
  ready,
  aggregate,
  rateDate,
  phone,
  dragged,
  onDragStart,
  onDragEnd,
  onDrop,
  actionsFor,
  onTake,
  cardFields,
  cardFormat,
  openDealId,
  onOpen,
}: {
  api: DealsApi
  projectId: string
  /** Кто смотрит: ответственный новой задачи из метки следующей задачи. */
  userId: string
  projectCode: string
  pipeline: PipelineSummary
  stage: StageSummary
  /** Выбор меню — для ссылки «ще N — відкрити списком». */
  menu: ListMenuState
  scope: BoardScope
  /** null — настройка пользователя ещё не пришла: колонка ждёт. */
  sort: KanbanSort | null
  /** false — выбранный сохранённый фильтр ещё не проверен по списку фильтров. */
  ready: boolean
  aggregate: StageAggregate | undefined
  /** Дата курса НБУ итогов колонок (тикет crm-rates/02); null — курсов нет. */
  rateDate: string | null
  phone: boolean
  dragged: BoardDeal | null
  onDragStart: (deal: BoardDeal) => void
  onDragEnd: () => void
  onDrop: (deal: BoardDeal) => void
  actionsFor: (deal: BoardDeal) => MenuItem[]
  onTake: (deal: BoardDeal) => void
  /** Поля карточки канбана воронки, видимые пользователю, по порядку. */
  cardFields: readonly FieldDefinitionSummary[]
  cardFormat: CustomFormat
  /** Сделка, открытая в боковой панели: её карточка обведена. */
  openDealId: string | undefined
  /** Открыть сделку в панели; `index` — её место в колонке. Без панели — переход по ссылке. */
  onOpen?: (deal: BoardDeal, index: number) => void
}) {
  const { t } = useTranslation('deals')
  const failureText = useReadFailureText()
  const format = useFormat()
  const [over, setOver] = useState(false)
  const deals = useInfiniteQuery({
    ...columnQuery({ api, projectId, pipelineId: pipeline.id, stageId: stage.id, scope, sort }),
    enabled: sort !== null && ready,
  })
  // Справочник меток для полосок карточек: кэш по проекту — один запрос на весь канбан, сколько
  // бы ни было колонок. Пока он не пришёл (или не пришёл совсем), карточки без полосок.
  const labels = useDealLabels(projectId).data ?? NO_LABELS
  // Дата на карточке — «Час оновлення», когда канбан им и отсортирован, иначе «Створено».
  const date = sort?.column === 'updatedAt' ? 'updatedAt' : 'createdAt'
  // Не пришла следующая страница: загруженные карточки остаются, сообщение — под ними. Пока колонка
  // перечитывается целиком, её ошибка — ещё та же, о странице: карточки ждут нового ответа.
  const pageError = useRef<Error | null>(null)
  useEffect(() => {
    if (deals.isFetchNextPageError) pageError.current = deals.error
  }, [deals.isFetchNextPageError, deals.error])
  const rereading =
    deals.fetchStatus !== 'idle' && deals.error !== null && deals.error === pageError.current
  const moreFailed = deals.data !== undefined && (deals.isFetchNextPageError || rereading)
  const failed = !moreFailed && loadFailed(deals)
  const items = deals.data?.pages.flatMap((page) => page.items) ?? []
  const count = aggregate?.count ?? 0
  const { sums = {}, totalUah, unrated } = aggregate ?? {}
  // Все деньги — в валютах без курса: итога нет, а в первой строке шапки — только число сделок.
  const onlyUnrated = unrated !== undefined && totalUah === undefined
  const canLoadMore = deals.hasNextPage && items.length < COLUMN_LIMIT
  const rest = count - items.length

  // Подгрузка при прокрутке: метка в конце колонки показалась — следующая страница. Метка видна
  // и при прокрутке самой колонки, и при прокрутке страницы (телефон). После отказа метки нет:
  // она всё ещё на виду и просила бы страницу без остановки. Повторяет человек — кнопкой.
  const autoLoad = canLoadMore && !deals.isError
  const sentinel = useRef<HTMLDivElement>(null)
  const { fetchNextPage, isFetchingNextPage } = deals
  useEffect(() => {
    const node = sentinel.current
    if (!node || !autoLoad || isFetchingNextPage) return
    if (typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) void fetchNextPage()
      },
      { rootMargin: '200px' },
    )
    observer.observe(node)
    return () => observer.disconnect()
  }, [autoLoad, isFetchingNextPage, fetchNextPage])

  const dropProps =
    phone || !dragged
      ? {}
      : dropTarget(() => {
          if (dragged) onDrop(dragged)
        }, setOver)

  return (
    <section
      className={cx('kanban-col', over && 'kanban-col--over')}
      aria-label={t('kanban.column', { name: stage.name })}
      {...dropProps}
    >
      {/* Шапка как в Pipedrive (тикет crm-pipedrive-look/11): шеврон, название с «…» и полным
          в подсказке, под ним серым одной строкой «≈ N ₴ · M угод». */}
      <header className="kanban-col__head">
        <h2 className="kanban-col__name" title={stage.name}>
          {stage.name}
        </h2>
        <p className="kanban-col__sums">
          {Object.keys(sums).length === 0 ? (
            // Пустой этап — тот же вид «≈ N ₴», что у остальных (тикет crm-pipedrive-look/61,
            // решение владельца по итогу): ноль в любой валюте — ноль, подсказка не нужна.
            <span className="uah-total">
              {t('totals.uah', { amount: format.formatMoney(0, 'UAH') })}
            </span>
          ) : (
            !onlyUnrated && (
              <UahTotal
                sums={sums}
                totalUah={totalUah}
                unrated={unrated}
                rateDate={rateDate}
                compact
              />
            )
          )}
          {!onlyUnrated && ' · '}
          {/* Число — отдельным узлом: по нему e2e сверяет колонку со списком. */}
          <span className="kanban-col__count">{count}</span> {t('kanban.deals', { count })}
        </p>
        {/* Своими строками и с переносом: сумма, которой нет в итоге, не прячется за «…». */}
        {unrated && (
          <p className="kanban-col__unrated">
            <UnratedSums unrated={unrated} />
          </p>
        )}
      </header>
      <div className="kanban-col__cards">
        {deals.isPending ? (
          <Skeleton lines={2} />
        ) : failed ? (
          <p className="ui-notice" role="alert">
            {failureText(deals.error, t('kanban.loadFailed'))}
          </p>
        ) : items.length === 0 ? (
          <p className="kanban-col__empty">{t('kanban.empty')}</p>
        ) : (
          items.map((deal, index) => {
            // Выигранная и проигранная — без перетаскивания; плашку статуса рисует карточка.
            const open = deal.status === 'open'
            return (
              <div
                key={deal.id}
                data-deal-id={deal.id}
                className={cx(
                  'kanban-card',
                  deal.rottenSince !== null && 'kanban-card--rotten',
                  !open && 'kanban-card--closed',
                )}
              >
                {deal.rottenSince !== null && <RottenMark updatedAt={deal.updatedAt} />}
                <DealCard
                  deal={deal}
                  href={projectHref(projectCode, `/deals/${deal.id}`)}
                  draggable={!phone && open}
                  dragging={dragged?.id === deal.id}
                  {...(open ? { onDragStart: () => onDragStart(deal), onDragEnd } : {})}
                  actions={actionsFor(deal)}
                  {...(deal.ownerId === null && open ? { onTake: () => onTake(deal) } : {})}
                  {...(onOpen ? { onOpen: () => onOpen(deal, index) } : {})}
                  active={deal.id === openDealId}
                  labels={labels}
                  date={date}
                  nextTask={
                    <NextTaskBadge
                      nextTask={deal.nextTask}
                      projectId={projectId}
                      currentUserId={userId}
                      deal={deal}
                    />
                  }
                />
                <CardFieldValues deal={deal} fields={cardFields} format={cardFormat} />
              </div>
            )
          })
        )}
        {moreFailed && (
          <p className="ui-notice" role="alert">
            {t('kanban.loadMoreFailed')}
          </p>
        )}
        {canLoadMore && (
          <div ref={autoLoad ? sentinel : null} className="kanban-col__more">
            <Button
              variant="quiet"
              size="sm"
              disabled={isFetchingNextPage}
              onClick={() => void fetchNextPage()}
            >
              {isFetchingNextPage ? t('kanban.loadingMore') : t('kanban.loadMore')}
            </Button>
          </div>
        )}
        {!canLoadMore && deals.hasNextPage && rest > 0 && (
          <a
            className="kanban-col__list"
            href={listHref(projectCode, pipeline.id, stage.id, menu, scope.closed === true)}
          >
            {t('kanban.openAsList', { count: rest })}
          </a>
        )}
      </div>
    </section>
  )
}

const DAY_MS = 86_400_000

/** Пустой справочник меток — одна ссылка, чтобы карточки не получали новый массив на каждый рендер. */
const NO_LABELS: readonly DealLabelSummary[] = []

/**
 * Красная отметка застоявшейся сделки (тикет crm-filters/14) с подсказкой «Неактивна N днів»,
 * как в Pipedrive. N — целые сутки от «Часу оновлення» до текущего момента: канбан не знает
 * срока этапа, а «дни с rottenSince плюс срок» дают то же число, кроме часа на переходе
 * времени (решено без владельца — подтвердить; см. «Результат» тикета 14).
 */
function RottenMark({ updatedAt }: { updatedAt: string }) {
  const { t } = useTranslation('deals')
  const days = Math.max(0, Math.floor((Date.now() - Date.parse(updatedAt)) / DAY_MS))
  const text = t('card.rotting', { count: days })
  return <span className="kanban-card__rotten" role="img" aria-label={text} title={text} />
}

/**
 * Значения полей карточки канбана (до 7, тикеты crm-fields/07 и 10) под карточкой сделки. Пустое
 * поле не показывается; скрытое от роли сервер не отдаёт. Нет ни одного значения — ничего.
 */
function CardFieldValues({
  deal,
  fields,
  format,
}: {
  deal: BoardDeal
  fields: readonly FieldDefinitionSummary[]
  format: CustomFormat
}) {
  const shown = fields
    .map((field) => ({ field, text: formatCustomValue(field, deal.custom?.[field.code], format) }))
    .filter((item) => item.text !== '')
  if (shown.length === 0) return null
  return (
    <dl className="kanban-card__fields">
      {shown.map(({ field, text }) => {
        const name = customFieldName(field, format.language)
        return (
          <div key={field.id} className="kanban-card__field" title={`${name}: ${text}`}>
            <dt>{name}</dt>
            <dd>{text}</dd>
          </div>
        )
      })}
    </dl>
  )
}

/**
 * «Сортувати за: …» и стрелка направления, как в нашем Pipedrive (тикет crm-filters/19; поля —
 * KANBAN_SORT_COLUMNS тикета 24). Новое поле сохраняет направление; стрелка его меняет.
 */
function SortChoice({
  sort,
  onChange,
  columnLabel,
}: {
  sort: KanbanSort
  onChange: (sort: KanbanSort) => void
  columnLabel: (column: KanbanSort['column']) => string
}) {
  const { t } = useTranslation('deals')
  const desc = sort.direction === 'desc'
  const direction = desc ? t('kanban.sort.desc') : t('kanban.sort.asc')
  return (
    // «↓ Сортувати за: … ▾», как в Pipedrive §2.1: стрелка направления — перед полем.
    <span className="kanban-sort">
      <Button
        size="sm"
        variant="quiet"
        icon
        aria-label={direction}
        title={direction}
        onClick={() => onChange({ ...sort, direction: desc ? 'asc' : 'desc' })}
      >
        <span aria-hidden="true">{desc ? '↓' : '↑'}</span>
      </Button>
      <Menu
        label={t('kanban.sort.label', { column: columnLabel(sort.column) })}
        size="sm"
        variant="quiet"
        align="end"
        items={KANBAN_SORT_COLUMNS.map((column) => ({
          id: column,
          label: columnLabel(column),
          onSelect: () => onChange({ column, direction: sort.direction }),
        }))}
      />
    </span>
  )
}
