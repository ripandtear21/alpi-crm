import {
  can,
  EMPTY_FILTER,
  type FilterGroup,
  formatPhone,
  mentionsField,
  type SavedFilterResponse,
  type SavedFilterVisibility,
  TASK_COLUMNS,
  type TaskColumn,
} from '@alpi/shared'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Fragment, type ReactNode, useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  type ColumnOption,
  ColumnPanel,
  ColumnTableFrame,
} from '../../components/column-panel/column-panel.tsx'
import { FilterMenu } from '../../components/filter-menu/filter-menu.tsx'
import {
  filterMenuKeys,
  useSavedFilters,
} from '../../components/filter-menu/filter-menu-queries.ts'
import { useOwnerOptions } from '../../components/filter-menu/filter-owners.ts'
import { QuickConditions } from '../../components/filter-menu/quick-conditions.tsx'
import { RecordLookupProvider } from '../../components/filter-menu/record-picker.tsx'
import {
  ALL_SELECTION,
  allowedVisibilities,
  type FilterSelection,
} from '../../components/filter-menu/selection.ts'
import { PageToolbar, ToolbarRow } from '../../components/page-toolbar/page-toolbar.tsx'
import { projectQueryKey } from '../../components/project-switcher/current-project.tsx'
import { TaskDialog } from '../../components/task-form/task-dialog.tsx'
import { useTaskErrorText } from '../../components/task-form/task-errors.ts'
import { type Task, TasksApiError } from '../../components/task-form/tasks-api.ts'
import { tasksQueryKey, useTasksApi } from '../../components/task-form/tasks-api-context.tsx'
import { useCompleteTask } from '../../components/task-form/use-complete-task.ts'
import { TaskTypeChips } from '../../components/task-type-chips/task-type-chips.tsx'
import { useTaskTypeChoice } from '../../components/task-type-chips/task-type-choice.ts'
import { TaskTypeIcon } from '../../components/task-type-icon/task-type-icon.tsx'
import { useFormat } from '../../format/format-provider.tsx'
import { useReadFailureText } from '../../query-timeout.ts'
import { Badge } from '../../ui/badge.tsx'
import { Button } from '../../ui/button.tsx'
import { Checkbox } from '../../ui/checkbox.tsx'
import { cx } from '../../ui/cx.ts'
import { EmailLink } from '../../ui/email-link.tsx'
import { ExternalLink, httpsUrl } from '../../ui/external-link.tsx'
import { Notice, useAutoHide } from '../../ui/feedback.tsx'
import { Field, Input } from '../../ui/field.tsx'
import { PhoneLink } from '../../ui/phone-number.tsx'
import {
  conditionCount,
  FilterEditor,
  type FilterPreview,
  type SaveFilterRequest,
} from '../deals/list/filter-editor.tsx'
import { taskFilterOptions, useConditionDirectories } from '../deals/list/filter-options.ts'
import { type ListMenuState, listScope, previewTree } from '../deals/list/list-selection.ts'
import {
  DEFAULT_TASK_COLUMNS,
  SORTABLE_TASK_COLUMNS,
  type TaskSortColumn,
  useTaskColumns,
} from './task-columns.ts'
import { AssignDialog, TasksToolbarStart } from './tasks-page-parts.tsx'
import {
  type BulkTaskRequest,
  BulkTasksError,
  MAX_BULK_TASKS,
  type TaskListRow,
  type TaskPeriod,
  type TasksScreenApi,
  type TasksScreenQuery,
} from './tasks-screen-api.ts'
import {
  hasTasksSearch,
  initialTasksMenu,
  storeTasksMenu,
  type TasksSearch,
  tasksMenuFromSearch,
  tasksSearchOf,
} from './tasks-selection.ts'
import '../deals/list/lists.css'
import './tasks-page.css'

// Экран «Задачі» (тикет crm-tasks/09; .scratch/crm-tasks/spec.md, пункт 8): переключатель
// «Список / Календар» (календарь — отдельный экран тикета 10, ссылкой), быстрые фильтры, фильтры по типу и ответственному,
// «показати виконані», настраиваемые колонки, сортировка, массовые «Виконано» и «Передати».
// Ответственного выбирает меню «Фільтр» в режиме задач (тикет crm-filters/18): «Обране»,
// «Власники» (`GET /v1/tasks/owners?for=filter`), «Фільтри» задач, «+ Новий фільтр», строка
// «Додати умову» и счётчик; выбор меню складывается с быстрыми фильтрами и типом через «І»
// (`filter_id` и `filter=` того же `GET /v1/tasks`). Выбор — в адресе и в памяти браузера
// (tasks-selection.ts), по умолчанию — «Власники → Я».
// Панель как в Pipedrive (тикет crm-pipedrive-look/35): зелёная «+ Задача» рядом с «Список /
// Календар» (окно задачи без связей, при праве «задачі: створювати») и ряд чипов типов вместо
// списка «Тип: усі»; выбор чипов идёт в тот же `types` запроса.
// Колонки и строки как в Pipedrive (тикет crm-pipedrive-look/36): 13 колонок по умолчанию, у темы
// — значок типа; телефон и email человека задачи (их и просрочку считает API) — ссылками
// `tel:` и `mailto:`; у просроченной открытой задачи тема, сделка и люди — цветом опасности, у
// темы — доступное описание «Прострочено»; у созданной за последние 24 часа — метка «Нове».
//
// - «Сьогодні», «Тиждень», «Прострочено» считает API в часовом поясе проекта (`period`,
//   `overdue`): пояс проекта у клиента — только для показа дат (тикет crm-pipedrive-look/48).
// - Задачи без даты (тикет crm-tasks/16) при сортировке по дате — всегда последней группой «Без дати»,
//   в обе стороны; кнопка «Без дати» показывает только их.
// - Экран загружает все задачи отбора (до MAX_SCREEN_TASKS) и сортирует их сам: по началу, теме
//   или имени ответственного.
// - Подписи сделок, людей и организаций приходят вместе с задачами (`include=names`, тикет
//   crm-build/24); запись вне охвата — «Немає доступу», как в форме задачи.
// - «Виконано» одной задачи — только через useCompleteTask; массовые действия — одним запросом
//   `POST /v1/tasks/bulk`: все или ничего, до MAX_BULK_TASKS задач.

export interface TasksPageProps {
  api: TasksScreenApi
  projectId: string
  /** Код проекта — для ссылки «Календар» (`/p/<код>/tasks/calendar`, тикет crm-tasks/10). */
  projectCode: string
  /** Вошедший пользователь: ключ сохранённых колонок и выбора меню «Фільтр». */
  userId: string
  /** Выбор меню «Фільтр» из адреса; нет — из памяти браузера, а без неё — «Я». */
  search?: TasksSearch
  /** Выбор меню сменился: адрес меняется без новой записи истории. */
  onSearchChange?: (search: TasksSearch) => void
}

/** Открытый редактор условий: сохранённый фильтр (карандаш) или новый / незбережений. */
interface EditorState {
  saved: SavedFilterResponse | null
  value: FilterGroup
}

const NO_SEARCH: TasksSearch = {}

const QUICK_FILTERS = [
  'todo',
  'overdue',
  'today',
  'tomorrow',
  'this_week',
  'next_week',
  'undated',
  'period',
] as const
type QuickFilter = (typeof QUICK_FILTERS)[number]

const PERIODS: readonly string[] = ['today', 'tomorrow', 'this_week', 'next_week', 'undated']
const isPeriod = (filter: QuickFilter): filter is QuickFilter & TaskPeriod =>
  PERIODS.includes(filter)

type Sort = { column: TaskSortColumn; direction: 'asc' | 'desc' }

/**
 * Колонки полей контакта — во вкладке «Контакт» невидимых панели «Налаштування стовпців», как
 * «Email (Person)» и «Телефон (Person)» в Pipedrive; остальные — во вкладке «Задача» (тикет
 * crm-pipedrive-look/15).
 */
const CONTACT_TASK_COLUMNS: ReadonlySet<TaskColumn> = new Set(['contactEmail', 'contactPhone'])

const isTaskColumn = (key: string): key is TaskColumn =>
  (TASK_COLUMNS as readonly string[]).includes(key)

/** Часть отбора от быстрого фильтра. */
function quickQuery(
  filter: QuickFilter,
  range: { from: string; to: string },
): Partial<TasksScreenQuery> {
  if (filter === 'overdue') return { overdue: true }
  if (isPeriod(filter)) return { period: filter }
  if (filter === 'period') {
    return {
      ...(range.from ? { from: range.from } : {}),
      ...(range.to ? { to: range.to } : {}),
    }
  }
  return {}
}

/** Сколько задач показывает «Попередній перегляд» редактора. */
const PREVIEW_ROWS = 10

/** Задача «новая» — создана меньше суток назад (метка «Нове»). */
const NEW_TASK_MS = 24 * 60 * 60_000

/** Начало задачи для сравнения; без даты — позже любой даты. */
const startKey = (task: Task) => `${task.startDate ?? '9999-99-99'}T${task.startTime ?? '00:00'}`

/** Минуты между началом и концом задачи со временем; иначе null. */
function durationMinutes(task: Task): number | null {
  if (task.startTime === null || task.endTime === null) return null
  const start = Date.parse(`${task.startDate}T${task.startTime}:00Z`)
  const end = Date.parse(`${task.endDate}T${task.endTime}:00Z`)
  return end > start ? Math.round((end - start) / 60_000) : null
}

export function TasksPage({
  api,
  projectId,
  projectCode,
  userId,
  search = NO_SEARCH,
  onSearchChange,
}: TasksPageProps) {
  const { t } = useTranslation('tasks')
  const { t: tLists } = useTranslation('lists')
  const { t: tFilters } = useTranslation('filters')
  const failureText = useReadFailureText()
  const tasksApi = useTasksApi()
  const queryClient = useQueryClient()
  const errorText = useTaskErrorText()
  const completeTask = useCompleteTask(projectId)
  const format = useFormat()

  const [quick, setQuick] = useState<QuickFilter>('todo')
  const [range, setRange] = useState({ from: '', to: '' })
  const [menu, setMenu] = useState<ListMenuState>(() => initialTasksMenu(search, userId, projectId))
  const [editor, setEditor] = useState<EditorState | null>(null)
  // Строка «Додати умову» держит черновики у себя: новый ключ — черновики заново из выбора.
  const [quickKey, setQuickKey] = useState(0)
  const [withDone, setWithDone] = useState(false)
  const doneHintId = useId()
  // Префикс id описаний строк («Прострочено»): id задачи уникален только в пределах экрана.
  const rowIdPrefix = useId()
  // Подпись таблицы — и имя прокручиваемой области вокруг неё.
  const captionId = useId()
  // Колонки — настройка вида пользователя на сервере (тикет crm-pipedrive-look/14).
  const { columns, choose: setColumns } = useTaskColumns(api, projectId, userId)
  const [columnsOpen, setColumnsOpen] = useState(false)
  const [sort, setSort] = useState<Sort>({ column: 'start', direction: 'asc' })
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [notice, setNotice] = useState<{
    kind: 'status' | 'alert'
    text: string
    autoHide?: true
  } | null>(null)
  useAutoHide(notice?.autoHide ? notice : null, setNotice)
  const [openTaskId, setOpenTaskId] = useState<string | null>(null)
  const [creating, setCreating] = useState(false)
  const [assignOpen, setAssignOpen] = useState(false)

  const saved = useSavedFilters(api.menu, projectId, 'tasks')
  const chosenId = menu.selection.kind === 'filter' ? menu.selection.id : null
  // Выбранного фильтра нет среди видимых (удалён или стал невидим) — выдачу с ним не просим.
  const gone =
    chosenId !== null && saved.isSuccess && !saved.data.some((filter) => filter.id === chosenId)
  const scope = listScope(menu)
  // Условие по `done` в выбранном фильтре — выдачу решает фильтр, галочка недоступна.
  const chosenConditions = saved.data?.find((filter) => filter.id === chosenId)?.conditions
  const doneByFilter =
    mentionsField(scope.filter, 'done') ||
    (chosenConditions !== undefined && mentionsField(chosenConditions, 'done'))
  const taskTypes = useQuery({
    queryKey: tasksQueryKey(projectId, 'types'),
    queryFn: () => tasksApi.types(projectId),
  })
  // Чипы типов — один выбор на список и календарь (тикет crm-pipedrive-look/67).
  const { types, choose: chooseTypes } = useTaskTypeChoice(userId, projectId, taskTypes.data)
  // Отбор панели, который остаётся при любом фильтре: чипы типов, галочка и быстрый фильтр. Один на
  // список и «Попередній перегляд» редактора (тикет crm-filters/42).
  const toolbarQuery = { types, withDone, ...quickQuery(quick, range) }
  const query: TasksScreenQuery = {
    ...toolbarQuery,
    ...(scope.filterId === undefined ? {} : { filterId: scope.filterId }),
    ...(conditionCount(scope.filter) === 0 ? {} : { filter: scope.filter }),
    ...(doneByFilter ? { doneByFilter } : {}),
  }
  const list = useQuery({
    queryKey: tasksQueryKey(projectId, 'screen', query),
    queryFn: () => api.list(projectId, query),
    placeholderData: keepPreviousData,
    enabled: chosenId === null || (!saved.isPending && !gone),
  })
  const filterOwners = useQuery({
    queryKey: tasksQueryKey(projectId, 'owners', 'filter'),
    queryFn: () => api.filterOwners(projectId),
  })
  // Команды, воронки и права — для меню «Фільтр» и редактора условий.
  const teams = useQuery({
    queryKey: projectQueryKey(projectId, 'lists', 'teams'),
    queryFn: () => api.menu.teams(projectId),
    retry: false,
  })
  const pipelines = useQuery({
    queryKey: projectQueryKey(projectId, 'lists', 'pipelines'),
    queryFn: () => api.pipelines(projectId),
    retry: false,
  })
  const access = useQuery({
    queryKey: projectQueryKey(projectId, 'access'),
    queryFn: () => api.access(projectId),
    retry: false,
  })
  // Товары, причины проигрыша и метки — у условий «Угода: Товар», «Угода: Причина програшу»
  // (crm-filters/32), «Угода: Мітки» (crm-pipedrive-look/27).
  const { products, lostReasons, labels } = useConditionDirectories(api.menu, projectId)
  const ownerOptions = useOwnerOptions(filterOwners.data ?? [])
  const options = taskFilterOptions(pipelines.data ?? [], ownerOptions, {
    teams: teams.data ?? [],
    taskTypes: taskTypes.data ?? [],
    products,
    lostReasons,
    labels,
  })
  // «Моя команда» — по своей команде из GET /project/access (тикет crm-filters/31).
  const visibilities: readonly SavedFilterVisibility[] = access.data
    ? allowedVisibilities(access.data)
    : ['personal']
  const canCreate = access.data !== undefined && can(access.data.permissions, 'tasks', 'create')

  // Адрес, который экран записал сам: другой адрес на том же экране — переход по ссылке.
  const written = useRef<string | null>(null)
  const searchKey = JSON.stringify(search)

  useEffect(() => storeTasksMenu(userId, projectId, menu), [userId, projectId, menu])

  // Адрес сменился без нового экрана (пункт «Задачі» меню, «назад»): ссылка с выбором открывает
  // его, адрес без выбора получает текущий выбор.
  // biome-ignore lint/correctness/useExhaustiveDependencies: реакция только на смену адреса
  useEffect(() => {
    if (!onSearchChange) return
    if (written.current === null) {
      written.current = searchKey
      // Выбор из памяти браузера — в адрес, чтобы «назад» и закладка вернули его же.
      if (!hasTasksSearch(search)) writeSearch(menu)
      return
    }
    if (searchKey === written.current) return
    if (!hasTasksSearch(search)) {
      writeSearch(menu)
      return
    }
    written.current = searchKey
    const next = tasksMenuFromSearch(search)
    if (JSON.stringify(tasksSearchOf(next)) === JSON.stringify(tasksSearchOf(menu))) return
    setMenu(next)
    setQuickKey((n) => n + 1)
    setSelected(new Set())
  }, [searchKey])

  function writeSearch(next: ListMenuState) {
    const params = tasksSearchOf(next)
    written.current = JSON.stringify(params)
    onSearchChange?.(params)
  }

  /** Новый выбор меню — новый список: выбор строк прежнего списка не переносится. */
  function changeMenu(next: ListMenuState) {
    setMenu(next)
    setSelected(new Set())
    writeSearch(next)
  }

  // Удалённый или ставший невидимым фильтр (нет среди фильтров или выдача ответила 404) —
  // «Усі задачі» с сообщением; быстрые условия остаются.
  const notFound =
    list.error instanceof TasksApiError &&
    list.error.status === 404 &&
    list.error.code === 'FILTER_NOT_FOUND'
  const lost = gone || (chosenId !== null && notFound)
  // biome-ignore lint/correctness/useExhaustiveDependencies: сброс — один раз на пропавший фильтр
  useEffect(() => {
    if (!lost) return
    setNotice({ kind: 'status', text: tLists('menu.gone', { all: tFilters('menu.all.tasks') }) })
    changeMenu({ ...menu, selection: ALL_SELECTION })
  }, [lost])

  /** Пункт меню «Фільтр»; снимает незбережений фильтр — в меню выбран один пункт. */
  function select(selection: FilterSelection) {
    setNotice(null)
    const filter =
      selection.kind === 'filter' ? saved.data?.find((f) => f.id === selection.id) : undefined
    if (filter && filter.unavailableConditions > 0) {
      setNotice({
        kind: 'status',
        text: tLists('menu.unavailable', {
          name: filter.name,
          count: filter.unavailableConditions,
        }),
      })
    }
    // Столбцы фильтра (тикет crm-filters/23) — вместо текущих, по порядку фильтра, и на сервер,
    // как ручной выбор; незнакомые ключи пропускаются.
    const filterColumns = (filter?.columns ?? []).filter((key): key is TaskColumn =>
      (TASK_COLUMNS as readonly string[]).includes(key),
    )
    if (filterColumns.length > 0) setColumns(filterColumns)
    changeMenu({ ...menu, selection, tree: EMPTY_FILTER })
  }

  /**
   * «Попередній перегляд» редактора — то, что список покажет после «Застосувати» или «Зберегти»:
   * условия редактора, быстрые условия меню и отбор панели (тикет crm-filters/42). Владельца и
   * команду меню фильтр заменяет, и в предпросмотр они не идут — как у сделок (previewTree).
   * Выполненные — по галочке «Показати виконані»; условие по `done` — решает фильтр (тикет
   * crm-filters/39). Счётчика задач у API нет — число — длина ответа (до MAX_SCREEN_TASKS, дальше
   * «1 000+»), строки — первые PREVIEW_ROWS.
   */
  async function previewFilter(conditions: FilterGroup): Promise<FilterPreview> {
    const filter = previewTree(menu, conditions)
    const found = await api.list(projectId, {
      ...toolbarQuery,
      filter,
      ...(mentionsField(filter, 'done') ? { doneByFilter: true } : {}),
    })
    const keys = ['subject', 'start', 'owner'] as const
    return {
      headers: keys.map(columnLabel),
      rows: found.tasks.slice(0, PREVIEW_ROWS).map((task) => ({
        id: task.id,
        cells: [task.subject, cells.start(task), cells.owner(task)],
      })),
      count: found.tasks.length,
      approximate: found.truncated,
    }
  }

  /** «Застосувати» редактора — незбережений фильтр, меню переходит на «Усі». */
  function applyTree(tree: FilterGroup) {
    setEditor(null)
    setNotice(null)
    changeMenu({ ...menu, selection: ALL_SELECTION, tree })
  }

  async function refreshFilters() {
    await queryClient.invalidateQueries({ queryKey: filterMenuKeys.all(projectId, 'tasks') })
  }

  /** «Зберегти» и «Зберегти як новий» редактора: сохранённый фильтр задач становится выбором. */
  async function saveFilter({ id, ...input }: SaveFilterRequest) {
    const result =
      id === null
        ? await api.menu.createFilter(projectId, { type: 'tasks', ...input })
        : await api.menu.updateFilter(projectId, id, input)
    await refreshFilters()
    // Условия фильтра могли измениться: выдача с тем же filter_id перечитывается.
    void queryClient.invalidateQueries({ queryKey: tasksQueryKey(projectId, 'screen') })
    setEditor(null)
    setNotice({ kind: 'status', text: tLists('menu.saved', { name: result.name }), autoHide: true })
    changeMenu({ ...menu, selection: { kind: 'filter', id: result.id }, tree: EMPTY_FILTER })
  }

  async function deleteFilter(filter: SavedFilterResponse) {
    await api.menu.deleteFilter(projectId, filter.id)
    await refreshFilters()
    setEditor(null)
    setNotice({ kind: 'status', text: tLists('menu.deleted'), autoHide: true })
    if (chosenId === filter.id) changeMenu({ ...menu, selection: ALL_SELECTION })
  }

  const rows = list.data?.tasks ?? []
  const ownerNames = new Map((filterOwners.data ?? []).map((o) => [o.id, o.name] as const))
  const typeNames = new Map((taskTypes.data ?? []).map((type) => [type.id, type.name] as const))
  const typeIcons = new Map((taskTypes.data ?? []).map((type) => [type.id, type.icon] as const))

  const collator = format.createCollator()
  const byStart = sort.column === 'start'
  const sorted = [...rows].sort((a, b) => {
    // Без даты — в конце и при сортировке от дальних к ближним.
    if (byStart && (a.startDate === null) !== (b.startDate === null)) {
      return a.startDate === null ? 1 : -1
    }
    const by =
      sort.column === 'subject'
        ? collator.compare(a.subject, b.subject)
        : sort.column === 'owner'
          ? collator.compare(ownerNames.get(a.ownerId) ?? '', ownerNames.get(b.ownerId) ?? '')
          : startKey(a).localeCompare(startKey(b))
    const tie = by === 0 ? startKey(a).localeCompare(startKey(b)) || a.id.localeCompare(b.id) : by
    return sort.direction === 'asc' ? tie : -tie
  })

  /** С этой строки начинается группа «Без дати»; -1 — группы нет. */
  const undatedFrom = byStart ? sorted.findIndex((task) => task.startDate === null) : -1

  const bulk = useMutation({
    mutationFn: (request: BulkTaskRequest) => api.bulk(projectId, request),
    onSuccess: (result, request) => {
      setSelected(new Set())
      setAssignOpen(false)
      setNotice({
        kind: 'status',
        text: t(request.action === 'assign' ? 'screen.bulk.assigned' : 'screen.bulk.completed', {
          count: result.changed.length,
        }),
      })
      return Promise.all([
        queryClient.invalidateQueries({ queryKey: tasksQueryKey(projectId) }),
        queryClient.invalidateQueries({ queryKey: projectQueryKey(projectId, 'timeline') }),
      ])
    },
    onError: (error) => {
      if (error instanceof BulkTasksError && error.status === 403 && error.ids.length > 0) {
        const subjects = error.ids.map((id) => rows.find((row) => row.id === id)?.subject ?? id)
        setAssignOpen(false)
        setNotice({
          kind: 'alert',
          text: t('screen.bulk.denied', { subjects: subjects.join(', ') }),
        })
        return
      }
      // Отказ по новому ответственному показывает окно «Передати» у своего поля.
      if (!assignOpen) setNotice({ kind: 'alert', text: errorText(error) })
    },
  })

  /** Название связи; записи не видно — «Немає доступу». */
  const linkName = (name: string | null) => name ?? t('screen.hidden')

  const durationText = (minutes: number) => {
    const h = Math.floor(minutes / 60)
    const m = minutes % 60
    if (h === 0) return t('duration.minutes', { m })
    return m === 0 ? t('duration.hours', { h }) : t('duration.hoursMinutes', { h, m })
  }

  const now = Date.now()
  /**
   * Текст ячейки — в одну строку: не влез — многоточие, полный текст — в подсказке title (тикет
   * crm-pipedrive-look/60). Пустой ячейке подсказка не нужна.
   */
  const clip = (text: string, className?: string, content: ReactNode = text) => (
    <span className={cx('tasks-clip', className)} title={text === '' ? undefined : text}>
      {content}
    </span>
  )
  /** Сделка и люди просроченной задачи — цветом опасности, как тема (класс строки). */
  const overdueClip = (task: TaskListRow, text: string, className?: string) =>
    clip(text, cx(className, task.overdue && text !== '' && 'tasks-overdue'))

  const cells: Record<TaskColumn, (task: TaskListRow) => ReactNode> = {
    done: (task) => (
      <Checkbox
        label={
          <span className="visually-hidden">{t('screen.markDone', { subject: task.subject })}</span>
        }
        checked={task.doneAt !== null}
        disabled={task.doneAt !== null || completeTask.isPending}
        onChange={() => {
          setNotice(null)
          completeTask.mutate(
            { taskId: task.id, result: null },
            { onError: (error) => setNotice({ kind: 'alert', text: errorText(error) }) },
          )
        }}
      />
    ),
    subject: (task) => {
      const icon = typeIcons.get(task.typeId)
      const overdueId = `${rowIdPrefix}-${task.id}-overdue`
      return (
        <span className="tasks-subject-cell">
          {icon && <TaskTypeIcon icon={icon} size={16} />}
          <button
            type="button"
            className="tasks-subject"
            title={task.subject}
            aria-describedby={task.overdue ? overdueId : undefined}
            onClick={() => setOpenTaskId(task.id)}
          >
            {task.subject}
          </button>
          {task.overdue && (
            <span id={overdueId} className="visually-hidden">
              {t('screen.overdue')}
            </span>
          )}
          {now - Date.parse(task.createdAt) < NEW_TASK_MS && (
            <Badge tone="win" className="tasks-new">
              {t('screen.new')}
            </Badge>
          )}
        </span>
      )
    },
    type: (task) => clip(typeNames.get(task.typeId) ?? ''),
    // Пустая сделка — тоже блок 180 px: колонка не сужается, даже если сделки нет ни у одной задачи.
    deal: (task) =>
      overdueClip(task, task.dealId ? linkName(task.names.deal) : '', 'tasks-clip--deal'),
    contact: (task) => overdueClip(task, task.names.contacts.map(linkName).join(', ')),
    contactEmail: (task) =>
      task.contactEmail
        ? clip(task.contactEmail, undefined, <EmailLink value={task.contactEmail} />)
        : '',
    contactPhone: (task) =>
      task.contactPhone
        ? clip(formatPhone(task.contactPhone), undefined, <PhoneLink value={task.contactPhone} />)
        : '',
    organization: (task) => clip(task.organizationId ? linkName(task.names.organization) : ''),
    start: (task) => {
      if (task.startDate === null || task.endDate === null) return t('screen.undated')
      // Дата — календарный день проекта, время — на часах: модуль формата не сдвигает их поясом
      // (тикет crm-pipedrive-look/39). Между ними — как в formatDateTime: «08.12.2026 15:13»,
      // «Dec 8, 2026, 3:13 PM».
      const date = format.formatDate(task.startDate)
      const gap = format.settings.dateFormat === 'us' ? ', ' : ' '
      const start = task.startTime ? `${date}${gap}${format.formatTime(task.startTime)}` : date
      return task.endDate === task.startDate
        ? start
        : `${start} – ${format.formatDate(task.endDate)}`
    },
    duration: (task) => {
      const minutes = durationMinutes(task)
      return minutes === null ? '' : durationText(minutes)
    },
    owner: (task) => clip(ownerNames.get(task.ownerId) ?? ''),
    priority: (task) => (task.priority ? t(`priority.${task.priority}`) : ''),
    result: (task) => (task.result ? t(`result.${task.result}`) : ''),
    note: (task) => (
      <span className="tasks-note" title={task.note || undefined}>
        {task.note ?? ''}
      </span>
    ),
    location: (task) => {
      const url = httpsUrl(task.location)
      return task.location ? (
        <span className="tasks-note" title={task.location}>
          {url ? <ExternalLink href={url.href}>{task.location}</ExternalLink> : task.location}
        </span>
      ) : (
        ''
      )
    },
    createdAt: (task) => format.formatDateTime(task.createdAt),
    doneAt: (task) => (task.doneAt ? format.formatDateTime(task.doneAt) : ''),
  }
  const columnLabel = (column: TaskColumn) => t(`screen.column.${column}`)

  /** Новый отбор — новый список: выбор и сообщение прежнего списка не переносятся. */
  const refilter = (change: () => void) => {
    change()
    setSelected(new Set())
    setNotice(null)
  }

  const unsaved = conditionCount(menu.tree)
  const visibleIds = sorted.map((task) => task.id)
  const allSelected = visibleIds.length > 0 && visibleIds.every((id) => selected.has(id))
  const overLimit = selected.size > MAX_BULK_TASKS
  const toggle = (id: string) =>
    setSelected((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })

  return (
    <section className="tasks-page">
      {/* Панель как в Pipedrive §5.1 (тикет crm-pipedrive-look/52): строки 1–2 — как в календаре
          (tasks-page-parts.tsx); третья — «Додати умову» | «Вибрано» и «Показати виконані». */}
      <PageToolbar className="tasks-toolbar">
        <ToolbarRow
          start={
            <TasksToolbarStart
              current="list"
              projectCode={projectCode}
              heading={<h1 className="visually-hidden">{t('screen.title')}</h1>}
              onCreate={canCreate ? () => setCreating(true) : undefined}
            />
          }
          end={
            <>
              {list.data && (
                <span className="tasks-count" aria-live="polite">
                  {t('screen.count', { count: rows.length })}
                </span>
              )}
              <div className="tasks-filters">
                <FilterMenu
                  api={api.menu}
                  projectId={projectId}
                  type="tasks"
                  selection={menu.selection}
                  onSelect={select}
                  owners={{ users: filterOwners.data ?? [], teams: teams.data ?? [] }}
                  userId={userId}
                  onCreate={() => setEditor({ saved: null, value: EMPTY_FILTER })}
                  onEdit={(filter) => setEditor({ saved: filter, value: filter.conditions })}
                />
                {unsaved > 0 && (
                  <span className="list-unsaved">
                    <Button size="sm" onClick={() => setEditor({ saved: null, value: menu.tree })}>
                      {tLists('menu.unsaved', { count: unsaved })}
                    </Button>
                    <Button
                      size="sm"
                      variant="quiet"
                      aria-label={tLists('menu.clearUnsaved')}
                      title={tLists('menu.clearUnsaved')}
                      onClick={() => applyTree(EMPTY_FILTER)}
                    >
                      ×
                    </Button>
                  </span>
                )}
              </div>
            </>
          }
        />
        <ToolbarRow
          start={
            <TaskTypeChips
              types={taskTypes.data ?? []}
              value={types}
              onChange={(next) => refilter(() => chooseTypes(next))}
            />
          }
          end={
            <div className="tasks-period">
              <fieldset className="tasks-quick">
                <legend className="visually-hidden">{t('screen.quick.label')}</legend>
                {QUICK_FILTERS.map((filter) => (
                  <Button
                    key={filter}
                    size="sm"
                    variant={quick === filter ? 'primary' : 'secondary'}
                    aria-pressed={quick === filter}
                    onClick={() => refilter(() => setQuick(filter))}
                  >
                    {t(`screen.quick.${filter}`)}
                  </Button>
                ))}
              </fieldset>
              {quick === 'period' && (
                <>
                  <Field label={t('screen.from')} className="tasks-date">
                    <Input
                      type="date"
                      size="sm"
                      value={range.from}
                      onChange={(event) =>
                        refilter(() => setRange((r) => ({ ...r, from: event.target.value })))
                      }
                    />
                  </Field>
                  <Field label={t('screen.to')} className="tasks-date">
                    <Input
                      type="date"
                      size="sm"
                      value={range.to}
                      onChange={(event) =>
                        refilter(() => setRange((r) => ({ ...r, to: event.target.value })))
                      }
                    />
                  </Field>
                </>
              )}
            </div>
          }
        />
        <ToolbarRow
          start={
            // Поиск записи у условий «Угода», «Організація», «Контакт» (тикет crm-filters/32).
            <RecordLookupProvider api={api.menu} projectId={projectId}>
              <QuickConditions
                key={quickKey}
                api={api.menu}
                projectId={projectId}
                entity="tasks"
                value={{ selection: menu.selection, quick: menu.quick }}
                onChange={(next) => {
                  setNotice(null)
                  changeMenu({ ...menu, quick: next })
                }}
                options={options}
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
              />
            </RecordLookupProvider>
          }
          end={
            <>
              {/* «Вибрано» не сдвигает таблицу (crm-tasks/15): от 1281 px без условий — в этой
                  строке, иначе — плашкой у низа экрана поверх страницы (tasks-page.css). */}
              {selected.size > 0 && (
                <section className="list-selection" aria-label={t('screen.select.actions')}>
                  <span>{t('screen.select.count', { count: selected.size })}</span>
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={overLimit}
                    busy={bulk.isPending && !assignOpen}
                    onClick={() => bulk.mutate({ action: 'complete', ids: [...selected] })}
                  >
                    {t('screen.bulk.complete')}
                  </Button>
                  <Button
                    size="sm"
                    disabled={overLimit}
                    onClick={() => {
                      bulk.reset()
                      setAssignOpen(true)
                    }}
                  >
                    {t('screen.bulk.assign')}
                  </Button>
                  <Button size="sm" variant="quiet" onClick={() => setSelected(new Set())}>
                    {t('screen.select.clear')}
                  </Button>
                  {overLimit && (
                    <span className="tasks-limit" role="status">
                      {t('screen.select.limit', { max: MAX_BULK_TASKS })}
                    </span>
                  )}
                </section>
              )}
              <Checkbox
                label={t('screen.withDone')}
                checked={withDone}
                disabled={doneByFilter}
                aria-describedby={doneByFilter ? doneHintId : undefined}
                onChange={() => refilter(() => setWithDone((current) => !current))}
              />
              {doneByFilter && (
                <span id={doneHintId} className="ui-field__hint">
                  {t('screen.doneByFilter')}
                </span>
              )}
            </>
          }
        />
      </PageToolbar>

      {notice && <Notice kind={notice.kind}>{notice.text}</Notice>}
      {list.data?.truncated && (
        <Notice kind="status">{t('screen.truncated', { count: rows.length })}</Notice>
      )}

      {list.isError && (
        <Notice kind="alert">{failureText(list.error, t('screen.loadFailed'))}</Notice>
      )}
      <ColumnTableFrame onOpen={() => setColumnsOpen(true)}>
        {/* Таблица шире экрана прокручивается вбок (тикет crm-pipedrive-look/60): область в порядке
            Tab, чтобы прокрутить её стрелками, и с именем таблицы (<section> с именем — region). */}
        <section
          className="ui-table-wrap tasks-table-wrap"
          aria-labelledby={captionId}
          // biome-ignore lint/a11y/noNoninteractiveTabindex: прокручиваемая область должна быть доступна с клавиатуры (axe scrollable-region-focusable)
          tabIndex={0}
        >
          <table className="ui-table list-table">
            <caption id={captionId} className="visually-hidden">
              {t('screen.caption')}
            </caption>
            <thead>
              <tr>
                <th scope="col" className="list-table__check">
                  <Checkbox
                    label={<span className="visually-hidden">{t('screen.select.all')}</span>}
                    checked={allSelected}
                    disabled={visibleIds.length === 0}
                    onChange={() => setSelected(allSelected ? new Set() : new Set(visibleIds))}
                  />
                </th>
                {columns.map((column) => {
                  const sortable = (SORTABLE_TASK_COLUMNS as readonly string[]).includes(column)
                  const active = sort.column === column
                  return (
                    <th
                      key={column}
                      scope="col"
                      aria-sort={
                        sortable
                          ? active
                            ? sort.direction === 'asc'
                              ? 'ascending'
                              : 'descending'
                            : 'none'
                          : undefined
                      }
                    >
                      {sortable ? (
                        <button
                          type="button"
                          className="ui-table__sort"
                          onClick={() =>
                            setSort({
                              column: column as TaskSortColumn,
                              direction: active && sort.direction === 'asc' ? 'desc' : 'asc',
                            })
                          }
                        >
                          {columnLabel(column)}
                          <span aria-hidden="true">
                            {active ? (sort.direction === 'asc' ? '↑' : '↓') : '↕'}
                          </span>
                        </button>
                      ) : (
                        columnLabel(column)
                      )}
                    </th>
                  )
                })}
              </tr>
            </thead>
            <tbody>
              {list.isPending ? (
                <tr>
                  <td colSpan={columns.length + 1}>{t('screen.loading')}</td>
                </tr>
              ) : sorted.length === 0 ? (
                <tr>
                  <td colSpan={columns.length + 1}>{t('screen.empty')}</td>
                </tr>
              ) : (
                sorted.map((task, index) => (
                  <Fragment key={task.id}>
                    {index === undatedFrom && (
                      <tr className="tasks-group">
                        <th scope="rowgroup" colSpan={columns.length + 1}>
                          <span>{t('screen.undated')}</span>
                        </th>
                      </tr>
                    )}
                    <tr
                      data-subject={task.subject}
                      className={cx(
                        task.doneAt !== null && 'tasks-row--done',
                        task.overdue && 'tasks-row--overdue',
                      )}
                    >
                      <td className="list-table__check">
                        <Checkbox
                          label={
                            <span className="visually-hidden">
                              {t('screen.select.row', { subject: task.subject })}
                            </span>
                          }
                          checked={selected.has(task.id)}
                          onChange={() => toggle(task.id)}
                        />
                      </td>
                      {columns.map((column) => (
                        <td key={column}>{cells[column](task)}</td>
                      ))}
                    </tr>
                  </Fragment>
                ))
              )}
            </tbody>
          </table>
        </section>
      </ColumnTableFrame>

      {columnsOpen && (
        <ColumnPanel
          options={TASK_COLUMNS.map(
            (key): ColumnOption => ({
              key,
              label: columnLabel(key),
              group: CONTACT_TASK_COLUMNS.has(key) ? 'contact' : 'task',
            }),
          )}
          value={columns}
          defaults={DEFAULT_TASK_COLUMNS}
          onSave={(next) => {
            setColumns(next?.filter(isTaskColumn) ?? null)
            setColumnsOpen(false)
          }}
          onClose={() => setColumnsOpen(false)}
        />
      )}
      {assignOpen && (
        <AssignDialog
          projectId={projectId}
          count={selected.size}
          busy={bulk.isPending}
          error={
            bulk.isError && !(bulk.error instanceof BulkTasksError && bulk.error.ids.length > 0)
              ? errorText(bulk.error)
              : null
          }
          onSubmit={(ownerId) => bulk.mutate({ action: 'assign', ids: [...selected], ownerId })}
          onClose={() => {
            setAssignOpen(false)
            bulk.reset()
          }}
        />
      )}
      {editor && (
        <RecordLookupProvider api={api.menu} projectId={projectId}>
          <FilterEditor
            entity="tasks"
            open
            value={editor.value}
            options={options}
            saved={editor.saved}
            visibilities={visibilities}
            ownTeams={access.data?.teams ?? []}
            onApply={applyTree}
            onClose={() => setEditor(null)}
            onSave={saveFilter}
            onDelete={deleteFilter}
            columns={columns}
            preview={previewFilter}
            userId={userId}
          />
        </RecordLookupProvider>
      )}
      {/* Окно задачи: клик по теме — эта задача, «+ Задача» — новая без связей. */}
      <TaskDialog
        open={openTaskId !== null || creating}
        onClose={() => {
          setOpenTaskId(null)
          setCreating(false)
        }}
        projectId={projectId}
        currentUserId={userId}
        {...(openTaskId === null ? {} : { taskId: openTaskId })}
      />
    </section>
  )
}
