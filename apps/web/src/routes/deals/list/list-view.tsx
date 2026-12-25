import {
  CUSTOM_FIELD_PREFIX,
  DEAL_RELATED_COLUMNS,
  DEFAULT_LIST_COLUMNS,
  type DealRelatedStandardColumn,
  EMPTY_FILTER,
  FILTER_FIELD_ENTITY,
  type FilterEntity,
  type FilterGroup,
  hasStandalone,
  LIST_COLUMNS,
  type ListCount,
  type PipelineSummary,
  type ProjectAccess,
  parseDealRelatedColumn,
  type SavedFilterResponse,
  type SavedFilterVisibility,
  SORTABLE_COLUMNS,
  todayIn,
} from '@alpi/shared'
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query'
import { type ReactNode, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  type ColumnGroup,
  ColumnPanel,
  ColumnTableFrame,
} from '../../../components/column-panel/column-panel.tsx'
import { RecordIcon } from '../../../components/column-panel/record-icon.tsx'
import { FilterMenu } from '../../../components/filter-menu/filter-menu.tsx'
import type { OwnerDirectory } from '../../../components/filter-menu/filter-menu-api.ts'
import {
  filterMenuKeys,
  useSavedFilters,
} from '../../../components/filter-menu/filter-menu-queries.ts'
import {
  filterOwnersQuery,
  useAssignees,
  useFilterOwners,
} from '../../../components/filter-menu/filter-owners.ts'
import { QuickConditions } from '../../../components/filter-menu/quick-conditions.tsx'
import {
  ALL_SELECTION,
  allowedVisibilities,
  type FilterSelection,
} from '../../../components/filter-menu/selection.ts'
import { PageToolbar, ToolbarRow } from '../../../components/page-toolbar/page-toolbar.tsx'
import { projectQueryKey } from '../../../components/project-switcher/current-project.tsx'
import { useFormat, useZones } from '../../../format/format-provider.tsx'
import { useReadFailureText } from '../../../query-timeout.ts'
import { Button } from '../../../ui/button.tsx'
import { Checkbox } from '../../../ui/checkbox.tsx'
import { cx } from '../../../ui/cx.ts'
import { EmailLink } from '../../../ui/email-link.tsx'
import { Notice, Skeleton, useAutoHide } from '../../../ui/feedback.tsx'
import { Select } from '../../../ui/field.tsx'
import { Menu } from '../../../ui/menu.tsx'
import { PhoneLink } from '../../../ui/phone-number.tsx'
import { customCell } from './custom-cell.tsx'
import {
  customColumn,
  customColumnSortable,
  customFieldName,
  customFieldOf,
  liveFields,
  relatedColumn,
} from './custom-values.ts'
import {
  conditionCount,
  FilterEditor,
  type FilterOptions,
  type FilterPreview,
  type SaveFilterRequest,
} from './filter-editor.tsx'
import { useDealInlineEdit, useRecordInlineEdit } from './inline-cell.tsx'
import {
  bulkFilter,
  EMPTY_MENU_STATE,
  type ListMenuState,
  listScope,
  previewTree,
} from './list-selection.ts'
import {
  type ContactRow,
  type DealRow,
  type ListRows,
  type ListScope,
  type ListsApi,
  ListsApiError,
  type OrganizationRow,
  type RelatedFieldDefinition,
  relatedConditionFields,
} from './lists-api.ts'
import { useStoredColumns } from './stored-columns.ts'
import './lists.css'

// Список с колонками, сортировкой, курсорной подгрузкой и счётчиком (тикет crm-deals/12) —
// общий для сделок, контактов и организаций. Над таблицей — меню «Фільтр» (тикет crm-filters/08):
// пункт меню (все, сохранённый фильтр, владелец, команда) или незбережений фильтр из редактора,
// у сделок — воронка, и строка быстрых условий «Додати умову» (list-selection.ts); сохранённые
// фильтры — `/v1/filters`. Выбор колонок запоминается за пользователем на сервере, у каждого
// списка свой (stored-columns.ts, тикет crm-pipedrive-look/14). На узком экране (375 px) таблица прокручивается по горизонтали.
// Пользовательские поля (тикет crm-fields/07): колонки и сортировка `custom.<id>`, условия
// фильтра; сохранённый фильтр с недоступным полем отмечен в меню «умова недоступна».

export interface ListColumnDef<Row> {
  key: string
  cell: (row: Row) => ReactNode
  numeric?: boolean
  /** Подпись колонки, если её нет в переводах списков (`lists:column.*`). */
  label?: string
  /**
   * Колонка поля основного контакта или организации сделки (тикет crm-pipedrive-look/16): перед
   * названием — значок человека или здания.
   */
  record?: 'contact' | 'organization'
  /** Значение сервер отдаёт только для колонки из запроса (`columns=`, тикет crm-filters/43). */
  onRequest?: true
}

/** Что показать над таблицей при выборе строк (массовые действия сделок). */
export interface SelectionActions {
  selection: { ids: string[] } | { filter: FilterGroup }
  /**
   * Сколько записей выбрано — текст: у выбора по фильтру это счётчик списка, и он бывает нижней
   * границей («10 000+»), ещё считается («Рахуємо…») или не известен («кількість невідома»).
   * Действие получает сам фильтр, не число.
   */
  total: string
  clear: () => void
}

/** Вид списка: выбор меню «Фільтр» и сортировка. */
export interface ListViewState {
  menu: ListMenuState
  sort: string
}

/** Открытый редактор условий: сохранённый фильтр (карандаш) или новый / незбережений. */
interface EditorState {
  saved: SavedFilterResponse | null
  value: FilterGroup
}

/** Ключ старого выбора колонок в браузере (до тикета crm-pipedrive-look/14): переносится на сервер. */
const COLUMNS_KEY = 'alpi.list.columns'

/**
 * Вкладка «Невидимі» панели «Налаштування стовпців» для колонок списка (тикет
 * crm-pipedrive-look/15): колонки и свои поля списка — его типа записи. Колонки полей контакта и
 * организации в списке сделок (тикет 16) — во вкладках «Контакт» и «Організація» (`record`).
 */
const COLUMN_GROUP: Record<FilterEntity, ColumnGroup> = {
  deals: 'deal',
  contacts: 'contact',
  organizations: 'organization',
}

/**
 * Стандартные поля основного контакта и организации сделки (тикет crm-pipedrive-look/16): ячейка
 * и подпись поля в переводах списков контактов и организаций. Телефон и email — ссылки `tel:` и
 * `mailto:`.
 */
const DEAL_RELATED_CELLS: Record<
  DealRelatedStandardColumn,
  { label: string; cell: (row: DealRow) => ReactNode }
> = {
  'contact.phone': {
    label: 'column.contacts.phone',
    cell: (row) => (row.contactPhone ? <PhoneLink value={row.contactPhone} /> : ''),
  },
  'contact.email': {
    label: 'column.contacts.email',
    cell: (row) => (row.contactEmail ? <EmailLink value={row.contactEmail} /> : ''),
  },
  'organization.address': {
    label: 'column.organizations.address',
    cell: (row) => row.organizationAddress ?? '',
  },
  'organization.website': {
    label: 'column.organizations.website',
    cell: (row) => row.organizationWebsite ?? '',
  },
}

/** Колонка своего поля контакта или организации сделки: `contact.custom.<id>`… (тикет 16). */
const isRelatedCustomColumn = (key: string) => {
  const related = parseDealRelatedColumn(key)
  return related !== null && 'custom' in related
}

/** Сколько записей показывает «Попередній перегляд» редактора. */
const PREVIEW_ROWS = 10

/** Скачать файл из Blob: ссылка на объект в памяти, щелчок, освобождение. */
function download(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.append(link)
  link.click()
  link.remove()
  URL.revokeObjectURL(url)
}

export function ListView<E extends FilterEntity>({
  entity,
  api,
  projectId,
  userId,
  title,
  views,
  create,
  columns,
  defaultSort,
  initialMenu = EMPTY_MENU_STATE,
  initialSort = defaultSort,
  onViewChange,
  onViewRejected,
  options,
  fieldLabels,
  rowTitle,
  selectable = false,
  renderSelection,
  footer,
  ownersTab = false,
  pipelines,
  countLabel,
  closed = false,
  conditionsAside,
}: {
  entity: E
  api: ListsApi
  projectId: string
  userId: string
  title: string
  /**
   * Переключатель видов — первым слева в первой строке панели, перед заголовком (тикет
   * crm-pipedrive-look/12; только у сделок).
   */
  views?: ReactNode
  /**
   * Кнопка создания и сообщение о созданной записи — слева в первой строке панели, за заголовком
   * (тикет crm-pipedrive-look/51): «+ Угода», «+ Людина», «+ Організація» (CreateToolbar).
   */
  create?: ReactNode
  columns: Record<string, ListColumnDef<ListRows[E]>>
  defaultSort: string
  /** Выбор меню «Фільтр» при открытии (из адреса или памяти браузера). */
  initialMenu?: ListMenuState
  /** Сортировка при открытии (из адреса); нет — `defaultSort`. */
  initialSort?: string
  /**
   * Пользователь сменил выбор меню или сортировку: список сделок пишет их в адрес и память
   * браузера (тикеты crm-filters/12, 08). Без свойства вид живёт только в списке.
   */
  onViewChange?: (view: ListViewState) => void
  /**
   * Сервер отказал в выдаче из-за фильтра или сортировки (400, 422 — например, условие по полю,
   * которое убрали в архив): список сделок сбрасывает вид, с которым открылся (тикет
   * crm-filters/12). Без свойства остаётся сообщение об ошибке, как раньше.
   */
  onViewRejected?: (view: ListViewState) => void
  options: FilterOptions
  /** Подписи полей фильтра, которых нет в переводах списков (FilterEditor). */
  fieldLabels?: Partial<Record<string, string>>
  /** Название строки для доступного имени флажка выбора. */
  rowTitle: (row: ListRows[E]) => string
  selectable?: boolean
  /** `rows` — загруженные строки: среди них отмеченные. */
  renderSelection?: (
    actions: SelectionActions,
    access: ProjectAccess,
    rows: readonly ListRows[E][],
  ) => ReactNode
  /** Строка под таблицей по текущему выбору (итог сделок, тикет crm-rates/02). */
  footer?: (scope: ListScope) => ReactNode
  /** Вкладка «Власники» меню: люди `/deals/owners` и команды проекта (только сделки). */
  ownersTab?: boolean
  /** Выбор воронки рядом с меню: «Усі воронки» или одна (только сделки). */
  pipelines?: readonly PipelineSummary[]
  /** Подпись счётчика (`total` — число текстом, «10 000+»); нет — «Знайдено: N». */
  countLabel?: (count: ListCount, total: string) => string
  /**
   * Сделки: выигранные и проигранные вместе с открытыми (тикет crm-pipedrive-look/37) — в
   * выдаче, счётчике, итоге и выгрузке (ListScope.closed).
   */
  closed?: boolean
  /** Справа во второй строке панели, напротив «Додати умову» («Показати закриті угоди»). */
  conditionsAside?: ReactNode
}) {
  const { t, i18n } = useTranslation('lists')
  const formatter = useFormat()
  const { viewer } = useZones()
  const { t: tFilters } = useTranslation('filters')
  const failureText = useReadFailureText()
  const queryClient = useQueryClient()
  const [menu, setMenu] = useState<ListMenuState>(initialMenu)
  const [sort, setSort] = useState(initialSort)
  const [editor, setEditor] = useState<EditorState | null>(null)
  // Строка «Додати умову» держит черновики у себя: новый ключ — черновики заново из выбора.
  const [quickKey, setQuickKey] = useState(0)
  const [columnsOpen, setColumnsOpen] = useState(false)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [allByFilter, setAllByFilter] = useState(false)
  const [notice, setNotice] = useState<{
    kind: 'status' | 'alert'
    text: string
    autoHide?: true
  } | null>(null)
  useAutoHide(notice?.autoHide ? notice : null, setNotice)

  const listKey = projectQueryKey(projectId, 'lists', entity)
  const access = useQuery({
    queryKey: projectQueryKey(projectId, 'access'),
    queryFn: () => api.access(projectId),
    retry: false,
  })
  const saved = useSavedFilters(api.menu, projectId, entity)
  const teams = useQuery({
    queryKey: projectQueryKey(projectId, 'lists', 'teams'),
    queryFn: () => api.menu.teams(projectId),
    retry: false,
  })
  const people = useAssignees(
    filterOwnersQuery(api.menu, projectId),
    // У контактов и организаций участники — варианты своего поля «користувач» при правке в
    // ячейке (тикет crm-pipedrive-look/18); страницы этих списков уже читают тот же ключ.
    ownersTab || entity !== 'deals',
  )
  const filterOwners = useFilterOwners(api.menu, projectId, ownersTab)
  const owners: OwnerDirectory | undefined = ownersTab
    ? { users: filterOwners, teams: teams.data ?? [] }
    : undefined

  const chosenId = menu.selection.kind === 'filter' ? menu.selection.id : null
  // Выбранного фильтра нет среди видимых (удалён или стал невидим) — выдачу с ним не просим.
  const gone =
    chosenId !== null && saved.isSuccess && !saved.data.some((filter) => filter.id === chosenId)
  const ready = chosenId === null || (!saved.isPending && !gone)
  const scope: ListScope = closed ? { ...listScope(menu), closed } : listScope(menu)
  const scopeKey = JSON.stringify(scope)
  const fields = useQuery({
    queryKey: projectQueryKey(projectId, 'lists', 'fields', entity),
    queryFn: () => api.fields(projectId, FILTER_FIELD_ENTITY[entity]),
    retry: false,
  })
  const customFields = liveFields(fields.data)
  // Поля связанных записей (тикет crm-filters/34) — в условиях фильтра; у сделок свои поля
  // основного контакта и организации — ещё и колонки (тикет crm-pipedrive-look/16).
  const related = useQuery({
    queryKey: projectQueryKey(projectId, 'lists', 'fields', entity, 'related'),
    queryFn: () => relatedConditionFields(api, projectId, entity),
    retry: false,
  })
  const relatedFields: (RelatedFieldDefinition & { via: 'contact' | 'organization' })[] =
    entity === 'deals'
      ? (related.data ?? []).filter(
          (f): f is RelatedFieldDefinition & { via: 'contact' | 'organization' } =>
            f.via === 'contact' || f.via === 'organization',
        )
      : []
  // Поля контакта и организации сделки ещё грузятся (ответ или отказ — уже нет).
  const relatedPending = entity === 'deals' && related.isPending
  // Все поля колонок известны: свои поля списка и, у сделок, поля контакта и организации.
  const fieldsKnown = fields.isSuccess && !relatedPending
  const builtInColumns: readonly string[] = LIST_COLUMNS[entity]
  // Выбор колонок — настройка вида пользователя на сервере (тикет crm-pipedrive-look/14). Сервер
  // принимает колонки списка и поля из каталога роли (`fields` — уже без скрытых от роли);
  // пока поля не загрузились, это неизвестно, и старый выбор браузера на сервер не переносится.
  const stored = useStoredColumns(
    {
      queryKey: projectQueryKey(projectId, 'view-columns', entity),
      read: () => api.columns(projectId, entity),
      save: (columns) => api.saveColumns(projectId, entity, columns),
      legacyKey: `${COLUMNS_KEY}.${userId}.${entity}`,
      writable: fieldsKnown
        ? (key) =>
            builtInColumns.includes(key) ||
            customFields.some((f) => customColumn(f) === key) ||
            relatedFields.some((f) => relatedColumn(f, f.via) === key)
        : null,
    },
    (key) =>
      builtInColumns.includes(key) ||
      key.startsWith(CUSTOM_FIELD_PREFIX) ||
      (entity === 'deals' && isRelatedCustomColumn(key)),
    DEFAULT_LIST_COLUMNS[entity],
  )
  const visible = stored.columns
  const conditionFields = [...customFields, ...(related.data ?? [])]

  const permissions = access.data?.permissions
  const canExport = permissions ? hasStandalone(permissions, 'export') : false
  // «Моя команда» — по своей команде из GET /project/access (тикет crm-filters/31).
  const visibilities: readonly SavedFilterVisibility[] = access.data
    ? allowedVisibilities(access.data)
    : ['personal']
  const users = new Map(
    (options.owner ?? options.createdBy ?? []).map((u) => [u.value, u.label] as const),
  )
  const format = {
    language: i18n.language,
    formatter,
    users,
    yes: t('filter.yes'),
    no: t('filter.no'),
  }
  const allColumns: Record<string, ListColumnDef<ListRows[E]>> = { ...columns }
  for (const field of customFields) {
    allColumns[customColumn(field)] = {
      key: customColumn(field),
      numeric: field.type === 'number' || field.type === 'money',
      cell: (row) =>
        customCell(
          field,
          (row as { custom?: Record<string, unknown> }).custom?.[field.code],
          format,
        ),
    }
  }
  // Поля основного контакта и организации сделки (тикет crm-pipedrive-look/16): подпись —
  // «Телефон (Контакт)», значения сервер отдаёт только для колонок из запроса (`columns`).
  const relatedLabel = (record: 'contact' | 'organization', name: string) =>
    t('column.related', { name, record: t(`columnPanel.group.${record}`) })
  if (entity === 'deals') {
    for (const key of DEAL_RELATED_COLUMNS) {
      const record = key.startsWith('contact.') ? 'contact' : 'organization'
      const { label, cell } = DEAL_RELATED_CELLS[key]
      allColumns[key] = {
        key,
        record,
        label: relatedLabel(record, t(label as 'column.deals.title')),
        cell: (row) => cell(row as unknown as DealRow),
      }
    }
    for (const field of relatedFields) {
      const key = relatedColumn(field, field.via)
      const values = field.via === 'contact' ? 'contactCustom' : 'organizationCustom'
      allColumns[key] = {
        key,
        record: field.via,
        label: relatedLabel(field.via, customFieldName(field, i18n.language)),
        numeric: field.type === 'number' || field.type === 'money',
        cell: (row) => customCell(field, (row as unknown as DealRow)[values]?.[field.code], format),
      }
    }
  }
  const shownColumns = visible.filter((key) => allColumns[key])
  // Набор по умолчанию (или его часть) помещается на 1440 px: .list-shrink в lists.css. Набор со
  // своими колонками показан как есть и прокручивается вбок (тикет crm-pipedrive-look/84).
  const defaultColumns: readonly string[] = DEFAULT_LIST_COLUMNS[entity]
  const defaultSet = shownColumns.every((key) => defaultColumns.includes(key))
  // Колонки контакта, организации, товаров и последней заявки на экране — в запрос выдачи: без
  // них сервер их не отдаёт.
  const isRequested = (key: string) =>
    allColumns[key]?.record !== undefined || allColumns[key]?.onRequest === true
  const requestedColumns = shownColumns.filter(isRequested)
  const page = useInfiniteQuery({
    queryKey: [...listKey, 'page', scopeKey, sort, requestedColumns.join(',')],
    queryFn: ({ pageParam }) =>
      api.page(projectId, entity, {
        ...scope,
        sort,
        ...(requestedColumns.length > 0 ? { columns: requestedColumns } : {}),
        ...(pageParam === null ? {} : { cursor: pageParam }),
      }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    retry: false,
    // Выбранная колонка своего поля контакта или организации ждёт, пока грузятся поля
    // связанных записей: иначе выдача ушла бы без неё и тут же повторилась. Только пока запрос
    // идёт: упал — выдача без колонок, которые не удалось разобрать (их нет в allColumns), а не
    // вечная загрузка. От полей самой сделки выдача не зависит, как до тикета 16.
    enabled: ready && !(relatedPending && visible.some(isRelatedCustomColumn)),
  })
  const count = useQuery({
    queryKey: [...listKey, 'count', scopeKey],
    queryFn: () => api.count(projectId, entity, scope),
    // Без повторов: 404 удалённого фильтра сразу сбрасывает выбор на «Усі».
    retry: false,
    enabled: ready,
  })
  const notFound =
    page.error instanceof ListsApiError &&
    page.error.status === 404 &&
    page.error.code === 'FILTER_NOT_FOUND'
  const rejected =
    page.error instanceof ListsApiError && (page.error.status === 400 || page.error.status === 422)
  useEffect(() => {
    if (rejected) onViewRejected?.({ menu, sort })
  }, [rejected, menu, sort, onViewRejected])
  const rows = page.data?.pages.flatMap((p) => p.items) ?? []
  const sortableColumns: readonly string[] = SORTABLE_COLUMNS[entity]
  const isSortable = (key: string) =>
    sortableColumns.includes(key) || customColumnSortable(key, customFields)
  const columnLabel = (key: string) => {
    const custom = customFieldOf(key, customFields)
    return custom
      ? customFieldName(custom.field, i18n.language)
      : (allColumns[key]?.label ?? t(`column.${entity}.${key}` as 'column.deals.title'))
  }
  const [sortColumn, sortDirection] = sort.split(':')
  // Отказ правки в ячейке: ответ снимает своё сообщение и не трогает показанное после него.
  const showFailure = (text: string) => {
    const failure = { kind: 'alert' as const, text }
    setNotice(failure)
    return () => setNotice((shown) => (shown === failure ? null : shown))
  }
  // Правка в ячейке (тикет crm-pipedrive-look/17): только список сделок; отказ — в live-область.
  const inline = useDealInlineEdit({
    enabled: entity === 'deals',
    api,
    projectId,
    access: access.data,
    fields: customFields,
    relatedFields,
    pipelines: pipelines ?? [],
    owners: people ?? [],
    columnLabel,
    onFailed: showFailure,
    onTransferred: (text) => setNotice({ kind: 'status', text, autoHide: true }),
  })
  // Правка в ячейке списков контактов и организаций (тикет crm-pipedrive-look/18).
  const recordInline = useRecordInlineEdit({
    entity: entity === 'deals' ? null : entity,
    api,
    projectId,
    access: access.data,
    fields: customFields,
    owners: people ?? [],
    columnLabel,
    onFailed: showFailure,
  })

  function changeMenu(next: ListMenuState) {
    setMenu(next)
    setSelected(new Set())
    setAllByFilter(false)
    onViewChange?.({ menu: next, sort })
  }

  // Удалённый или ставший невидимым фильтр (нет в списке фильтров или выдача ответила 404) —
  // «Усі» с сообщением; воронка и быстрые условия остаются.
  const lost = gone || (chosenId !== null && notFound)
  // biome-ignore lint/correctness/useExhaustiveDependencies: сброс — один раз на пропавший фильтр
  useEffect(() => {
    if (!lost) return
    setNotice({ kind: 'status', text: t('menu.gone', { all: tFilters(`menu.all.${entity}`) }) })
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
        text: t('menu.unavailable', { name: filter.name, count: filter.unavailableConditions }),
      })
    }
    // Столбцы фильтра (тикет crm-filters/23) — вместо текущих и на сервер, как ручной выбор
    // (тикет crm-pipedrive-look/14). Столбец поля, которого нет среди полей списка (удалено,
    // скрыто от роли), не показывается (shownColumns); пока поля не загрузились, `custom.<id>`
    // остаётся.
    const known: readonly string[] = LIST_COLUMNS[entity]
    const columns = (filter?.columns ?? []).filter((key) =>
      fieldsKnown
        ? allColumns[key] !== undefined
        : known.includes(key) ||
          key.startsWith(CUSTOM_FIELD_PREFIX) ||
          (entity === 'deals' && isRelatedCustomColumn(key)),
    )
    if (columns.length > 0) stored.choose(columns)
    changeMenu({ ...menu, selection, tree: EMPTY_FILTER })
  }

  /**
   * «Попередній перегляд» редактора: первые 10 записей и число, мимо выдачи списка. Условия
   * редактора — с воронкой и быстрыми условиями выбора (тикет crm-filters/36), как выдача после
   * сохранения фильтра.
   */
  async function previewFilter(conditions: FilterGroup): Promise<FilterPreview> {
    // «Закрытые» — как у выдачи списка (тикет crm-pipedrive-look/48): предпросмотр считает то же,
    // что список покажет после «Застосувати».
    const scoped: ListScope = {
      filter: previewTree(menu, conditions),
      ...(closed ? { closed } : {}),
    }
    const keys = shownColumns.slice(0, 3)
    const requestedKeys = keys.filter(isRequested)
    const [page, total] = await Promise.all([
      api.page(projectId, entity, {
        ...scoped,
        sort: defaultSort,
        limit: PREVIEW_ROWS,
        ...(requestedKeys.length > 0 ? { columns: requestedKeys } : {}),
      }),
      api.count(projectId, entity, scoped),
    ])
    return {
      headers: keys.map(columnLabel),
      rows: page.items.map((row) => ({
        id: (row as { id: string }).id,
        cells: keys.map((key) => allColumns[key]?.cell(row)),
      })),
      count: total.count,
      approximate: total.approximate,
    }
  }

  /**
   * «Застосувати» редактора — незбережений фильтр, меню переходит на «Усі»: и у нового фильтра,
   * и у отредактированного сохранённого (тогда это все его условия с правками).
   */
  function applyTree(tree: FilterGroup) {
    setEditor(null)
    changeMenu({ ...menu, selection: ALL_SELECTION, tree })
  }

  async function refreshFilters() {
    await queryClient.invalidateQueries({ queryKey: filterMenuKeys.all(projectId, entity) })
  }

  /** «Зберегти» и «Зберегти як новий» редактора: сохранённый фильтр становится выбором меню. */
  async function saveFilter({ id, ...input }: SaveFilterRequest) {
    const result =
      id === null
        ? await api.menu.createFilter(projectId, { type: entity, ...input })
        : await api.menu.updateFilter(projectId, id, input)
    await refreshFilters()
    // Условия фильтра могли измениться: выдача с тем же filter_id перечитывается.
    void queryClient.invalidateQueries({ queryKey: listKey })
    setEditor(null)
    setNotice({ kind: 'status', text: t('menu.saved', { name: result.name }), autoHide: true })
    changeMenu({ ...menu, selection: { kind: 'filter', id: result.id }, tree: EMPTY_FILTER })
  }

  async function deleteFilter(filter: SavedFilterResponse) {
    await api.menu.deleteFilter(projectId, filter.id)
    await refreshFilters()
    setEditor(null)
    setNotice({ kind: 'status', text: t('menu.deleted'), autoHide: true })
    if (chosenId === filter.id) changeMenu({ ...menu, selection: ALL_SELECTION })
  }

  function toggleSort(column: string) {
    const direction = sortColumn === column && sortDirection === 'asc' ? 'desc' : 'asc'
    const next = `${column}:${direction}`
    setSort(next)
    onViewChange?.({ menu, sort: next })
  }

  async function exportCsv() {
    setNotice(null)
    try {
      const blob = await api.exportCsv(projectId, entity, {
        ...scope,
        sort,
        // Все колонки экрана, и поля контакта и организации тоже (тикет crm-filters/43).
        columns: shownColumns,
        lang: i18n.language === 'ru' ? 'ru' : 'uk',
      })
      download(blob, `${entity}-${todayIn(viewer)}.csv`)
      setNotice({ kind: 'status', text: t('export.done') })
    } catch {
      setNotice({ kind: 'alert', text: t('export.failed') })
    }
  }

  const loadedIds = rows.map((row) => (row as { id: string }).id)
  const allLoadedSelected = loadedIds.length > 0 && loadedIds.every((id) => selected.has(id))
  // Счётчик не обновился — прежнее число не показывается: оно могло устареть (тикет crm-build/24).
  const known = count.isError ? undefined : count.data
  /** Число текстом — одно на счётчик, выбор и массовое действие; ещё считается или не вышло — словами. */
  const total = known
    ? `${formatter.formatNumber(known.count)}${known.approximate ? '+' : ''}`
    : t(count.isError ? 'countUnknown' : 'countPending')
  // «Все по фильтру» — весь выбор одним деревом: API массовых операций не принимает filter_id.
  const byFilter = bulkFilter(menu, saved.data ?? [])
  /** Снимает и «все по фильтру», и отмеченные до него строки: иначе повторный запуск пошёл бы по ним. */
  const clearSelection = () => {
    setSelected(new Set())
    setAllByFilter(false)
  }
  const selection: SelectionActions | null =
    allByFilter && byFilter
      ? { selection: { filter: byFilter }, total, clear: clearSelection }
      : selected.size > 0
        ? {
            selection: { ids: [...selected] },
            total: String(selected.size),
            clear: clearSelection,
          }
        : null

  const denied = page.error instanceof ListsApiError && page.error.status === 403
  const unsaved = conditionCount(menu.tree)
  const activePipelines = (pipelines ?? []).filter((p) => p.archivedAt === null)
  const lostPipeline =
    menu.pipeline !== null && !activePipelines.some((p) => p.id === menu.pipeline)
      ? menu.pipeline
      : null

  return (
    <section className="list-page">
      {/*
       * Панель в две строки, как в Pipedrive §2.4 (тикет crm-pipedrive-look/51, общий компонент
       * тикета 50): виды, заголовок и кнопка создания | счётчик, воронка, фильтр, «⋯»;
       * «Додати умову» | «Показати закриті угоди». <h1> — только для чтения с экрана: название
       * раздела — в верхней панели (тикет 63).
       */}
      <PageToolbar className="list-toolbar">
        <ToolbarRow
          start={
            <>
              {views}
              <h1 className="visually-hidden">{title}</h1>
              {create}
            </>
          }
          end={
            <>
              {/* Счётчик — своим запросом, строки его не ждут: на его месте «Рахуємо…», а если
                  посчитать не вышло — «Кількість невідома» (тикет crm-build/24). Сервер отказал в
                  списке — о числе не говорится ничего. Стиля у list-count--none нет: по нему
                  браузерные проверки (e2e/support/app.ts) ждут настоящего числа. */}
              {!denied && !known && (
                <span className="list-count list-count--none">
                  {t(count.isError ? 'countFailed' : 'countPending')}
                </span>
              )}
              {!denied && known && (
                <span className="list-count" aria-live="polite">
                  {countLabel ? countLabel(known, total) : t('count', { total })}
                </span>
              )}
              {pipelines && (
                <Select
                  size="sm"
                  aria-label={t('menu.pipeline')}
                  className="list-toolbar__pipeline"
                  value={menu.pipeline ?? ''}
                  onChange={(event) =>
                    changeMenu({
                      ...menu,
                      pipeline: event.target.value === '' ? null : event.target.value,
                    })
                  }
                >
                  <option value="">{t('menu.allPipelines')}</option>
                  {activePipelines.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name}
                    </option>
                  ))}
                  {/* Воронка из адреса, которую убрали в архив, остаётся выбранной. */}
                  {lostPipeline !== null && (
                    <option value={lostPipeline}>
                      {pipelines.find((p) => p.id === lostPipeline)?.name ?? lostPipeline}
                    </option>
                  )}
                </Select>
              )}
              <FilterMenu
                api={api.menu}
                projectId={projectId}
                type={entity}
                selection={menu.selection}
                onSelect={select}
                {...(owners ? { owners } : {})}
                userId={userId}
                onCreate={() => setEditor({ saved: null, value: EMPTY_FILTER })}
                onEdit={(filter) => setEditor({ saved: filter, value: filter.conditions })}
              />
              {unsaved > 0 && (
                <span className="list-unsaved">
                  <Button size="sm" onClick={() => setEditor({ saved: null, value: menu.tree })}>
                    {t('menu.unsaved', { count: unsaved })}
                  </Button>
                  <Button
                    size="sm"
                    variant="quiet"
                    icon
                    aria-label={t('menu.clearUnsaved')}
                    title={t('menu.clearUnsaved')}
                    onClick={() => applyTree(EMPTY_FILTER)}
                  >
                    ×
                  </Button>
                </span>
              )}
              {/* «Вивантажити CSV» — в «⋯», как «Экспортировать результаты фильтра» в Pipedrive
                  §2.4; других пунктов нет, поэтому без права выгрузки нет и меню. */}
              {canExport && (
                <Menu
                  label={t('toolbar.more')}
                  icon={<span aria-hidden="true">⋯</span>}
                  align="end"
                  items={[
                    { id: 'export', label: t('export.button'), onSelect: () => void exportCsv() },
                  ]}
                />
              )}
            </>
          }
        />
        <ToolbarRow
          start={
            <QuickConditions
              key={quickKey}
              api={api.menu}
              projectId={projectId}
              entity={entity}
              value={{ selection: menu.selection, quick: menu.quick }}
              onChange={(quick) => changeMenu({ ...menu, quick })}
              options={options}
              customFields={conditionFields}
              {...(fieldLabels ? { fieldLabels } : {})}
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
              aside={conditionsAside}
            />
          }
        />
      </PageToolbar>
      {notice && <Notice kind={notice.kind}>{notice.text}</Notice>}
      {selectable && selection && access.data && (
        <section className="list-selection" aria-label={t('select.actions')}>
          <span>
            {allByFilter
              ? t('select.allByFilterChosen', { total })
              : t('select.selected', { count: selected.size })}
          </span>
          {!allByFilter && byFilter && known && known.count > selected.size && (
            <Button size="sm" variant="quiet" onClick={() => setAllByFilter(true)}>
              {t('select.allByFilter', { total })}
            </Button>
          )}
          <Button size="sm" variant="quiet" onClick={clearSelection}>
            {t('select.clear')}
          </Button>
          {renderSelection?.(selection, access.data, rows)}
        </section>
      )}
      {page.isPending || lost ? (
        <Skeleton label={t('loading')} />
      ) : page.isError ? (
        <Notice kind="alert">
          {denied ? t('noAccess') : failureText(page.error, t('loadFailed'))}
        </Notice>
      ) : (
        <ColumnTableFrame onOpen={() => setColumnsOpen(true)}>
          <div className="ui-table-wrap">
            <table className={cx('ui-table list-table', defaultSet && 'list-table--default')}>
              <caption className="visually-hidden">
                {t(`${entity}.caption` as 'deals.caption')}
              </caption>
              <thead>
                <tr>
                  {selectable && (
                    <th scope="col" className="list-table__check">
                      <Checkbox
                        label={<span className="visually-hidden">{t('select.all')}</span>}
                        checked={allLoadedSelected || allByFilter}
                        onChange={() => {
                          setAllByFilter(false)
                          setSelected(allLoadedSelected ? new Set() : new Set(loadedIds))
                        }}
                      />
                    </th>
                  )}
                  {shownColumns.map((key) => {
                    const record = allColumns[key]?.record
                    const header = record ? (
                      <>
                        <RecordIcon record={record} />
                        {columnLabel(key)}
                      </>
                    ) : (
                      columnLabel(key)
                    )
                    const active = sortColumn === key
                    return (
                      <th
                        key={key}
                        scope="col"
                        className={cx(allColumns[key]?.numeric && 'ui-table__num')}
                        aria-sort={
                          isSortable(key)
                            ? active
                              ? sortDirection === 'asc'
                                ? 'ascending'
                                : 'descending'
                              : 'none'
                            : undefined
                        }
                      >
                        {isSortable(key) ? (
                          <button
                            type="button"
                            className="ui-table__sort"
                            onClick={() => toggleSort(key)}
                          >
                            {header}
                            <span aria-hidden="true">
                              {active ? (sortDirection === 'asc' ? '↑' : '↓') : '↕'}
                            </span>
                          </button>
                        ) : (
                          header
                        )}
                      </th>
                    )
                  })}
                </tr>
              </thead>
              <tbody>
                {rows.length === 0 ? (
                  <tr>
                    <td colSpan={shownColumns.length + (selectable ? 1 : 0)}>{t('empty')}</td>
                  </tr>
                ) : (
                  rows.map((row) => {
                    const id = (row as { id: string }).id
                    return (
                      <tr key={id}>
                        {selectable && (
                          <td className="list-table__check">
                            <Checkbox
                              label={
                                <span className="visually-hidden">
                                  {t('select.row', { title: rowTitle(row) })}
                                </span>
                              }
                              checked={allByFilter || selected.has(id)}
                              onChange={() => {
                                setAllByFilter(false)
                                setSelected((current) => {
                                  const next = new Set(current)
                                  if (next.has(id)) next.delete(id)
                                  else next.add(id)
                                  return next
                                })
                              }}
                            />
                          </td>
                        )}
                        {shownColumns.map((key) => (
                          <td key={key} className={cx(allColumns[key]?.numeric && 'ui-table__num')}>
                            {entity === 'deals'
                              ? inline.cell(
                                  key,
                                  row as unknown as DealRow,
                                  allColumns[key]?.cell(row),
                                )
                              : recordInline.cell(
                                  key,
                                  row as ContactRow | OrganizationRow,
                                  allColumns[key]?.cell(row),
                                )}
                          </td>
                        ))}
                      </tr>
                    )
                  })
                )}
              </tbody>
            </table>
          </div>
        </ColumnTableFrame>
      )}
      {/* Сервер отказал в списке или не принял отбор — итога под отказом нет. */}
      {!denied && !rejected && footer?.(scope)}
      {page.hasNextPage && (
        <Button
          size="sm"
          disabled={page.isFetchingNextPage}
          onClick={() => void page.fetchNextPage()}
        >
          {t('more')}
        </Button>
      )}

      {editor && (
        <FilterEditor
          entity={entity}
          open
          value={editor.value}
          options={options}
          {...(fieldLabels ? { fieldLabels } : {})}
          customFields={conditionFields}
          onApply={applyTree}
          onClose={() => setEditor(null)}
          saved={editor.saved}
          visibilities={visibilities}
          ownTeams={access.data?.teams ?? []}
          onSave={saveFilter}
          onDelete={deleteFilter}
          columns={shownColumns}
          preview={previewFilter}
          userId={userId}
        />
      )}
      {inline.dialog}
      {columnsOpen && (
        <ColumnPanel
          options={Object.keys(allColumns).map((key) => ({
            key,
            label: columnLabel(key),
            group: allColumns[key]?.record ?? COLUMN_GROUP[entity],
          }))}
          value={shownColumns}
          defaults={DEFAULT_LIST_COLUMNS[entity]}
          onSave={(next) => {
            stored.choose(next)
            setColumnsOpen(false)
          }}
          onClose={() => setColumnsOpen(false)}
        />
      )}
    </section>
  )
}
