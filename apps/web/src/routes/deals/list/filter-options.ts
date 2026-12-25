import {
  type DealLabelSummary,
  EMPTY_FILTER,
  type FilterGroup,
  type FilterNode,
  type LostReasonGroupSummary,
  NEXT_TASK_STATES,
  type NextTaskState,
  type PipelineSummary,
  parseFilter,
} from '@alpi/shared'
import { useQuery } from '@tanstack/react-query'
import { useCurrencyOptions } from '../../../components/currencies/currencies-api.tsx'
import { useDealLabels } from '../../../components/deal-labels/deal-labels-api.tsx'
import {
  type FilterOption,
  type FilterOptions,
  TEAMS_OPTION_KEY,
} from '../../../components/filter-menu/condition-row.tsx'
import type { FilterMenuApi } from '../../../components/filter-menu/filter-menu-api.ts'
import { projectQueryKey } from '../../../components/project-switcher/current-project.tsx'
import { useValueList } from '../../../components/value-lists/value-lists-api.tsx'

// Варианты значений полей-справочников фильтра сделок и начальный фильтр из адреса — общие
// для канбана и списка (тикет crm-deals/12); поле «Наступна задача» (тикет crm-tasks/07).

/** Справочники фильтра сделок сверх воронок и людей (тикет crm-filters/07). */
export interface DealFilterDirectories {
  /** Команды проекта: «належить команді» у полей-пользователей. */
  teams?: readonly { id: string; name: string }[]
  /** Товары каталога: «Товар» сделки. */
  products?: readonly { id: string; name: string }[]
  /** Типы задач: «Тип задачі». */
  taskTypes?: readonly { id: string; name: string }[]
  /** Причины проигрыша: «Причина програшу» (тикет crm-filters/32). */
  lostReasons?: readonly { id: string; name: string }[]
  /** Метки сделок проекта по порядку справочника: «Мітки» (тикет crm-pipedrive-look/27). */
  labels?: readonly DealLabelSummary[]
  /** Результаты задач и языки контакта, вместе с архивными (тикет crm-tasks/19). */
  taskResults?: readonly FilterOption[]
  contactLanguages?: readonly FilterOption[]
  /** Валюты проекта, вместе с архивными (тикет crm-build/38). */
  currencies?: readonly FilterOption[]
}

/** Причины проигрыша всех групп по порядку — справочник `lostReasons`. */
export function lostReasonItems(
  groups: readonly LostReasonGroupSummary[],
): { id: string; name: string }[] {
  return groups.flatMap((group) => group.reasons.map(({ id, name }) => ({ id, name })))
}

/**
 * Справочники условий-ссылок экрана (тикет crm-filters/32): товары каталога, типы задач (с
 * архивными — название в старом фильтре) и причины проигрыша — через клиент меню «Фільтр»;
 * метки сделок (тикет crm-pipedrive-look/27) — через клиент меток (deal-labels-api.tsx), тот же
 * кэш, что у карточек канбана; результаты задач и языки контакта (тикет crm-tasks/19) — через
 * клиент value-lists-api.tsx, валюты — currencies-api.tsx; пока не пришли — начальные. Справочник без права на него не приходит —
 * условие показывает пустой список, а не ввод id.
 */
export function useConditionDirectories(
  menu: Pick<FilterMenuApi, 'products' | 'taskTypes' | 'lostReasons'>,
  projectId: string,
): Required<Omit<DealFilterDirectories, 'teams'>> {
  const key = (name: string) => projectQueryKey(projectId, 'filter-directories', name)
  const products = useQuery({
    queryKey: key('products'),
    queryFn: () => menu.products(projectId),
    retry: false,
  })
  const taskTypes = useQuery({
    queryKey: key('task-types'),
    queryFn: () => menu.taskTypes(projectId),
    retry: false,
  })
  const lostReasons = useQuery({
    queryKey: key('lost-reasons'),
    queryFn: () => menu.lostReasons(projectId),
    retry: false,
  })
  const labels = useDealLabels(projectId)
  const taskResults = useValueList(projectId, 'taskResults')
  const contactLanguages = useValueList(projectId, 'contactLanguages')
  const currencies = useCurrencyOptions(projectId)
  return {
    products: products.data ?? [],
    taskTypes: taskTypes.data ?? [],
    lostReasons: lostReasonItems(lostReasons.data ?? []),
    labels: labels.data ?? [],
    taskResults: taskResults.all,
    contactLanguages: contactLanguages.all,
    currencies,
  }
}

/**
 * Воронки, этапы всех воронок (с именем воронки), люди и справочники `directories` — для
 * выпадающих списков фильтра сделок. Этапы — и у «Етап — був» и «Увійшов на етап».
 */
export function dealFilterOptions(
  pipelines: readonly PipelineSummary[],
  owners: readonly { id: string; name: string }[],
  directories: DealFilterDirectories = {},
): FilterOptions {
  const option = (item: { id: string; name: string }): FilterOption => ({
    value: item.id,
    label: item.name,
  })
  const stages = pipelines.flatMap((p) =>
    p.stages.map((s) => ({ value: s.id, label: `${p.name} — ${s.name}` })),
  )
  const people = owners.map(option)
  const { teams, products, taskTypes, lostReasons, labels, currencies } = directories
  return {
    ...valueListOptions(directories),
    pipeline: pipelines.map((p) => ({ value: p.id, label: p.name })),
    stage: stages,
    stageEntered: stages,
    // Люди — у всех полей-пользователей сделки и её связанных записей.
    ...Object.fromEntries(
      [
        'owner',
        'createdBy',
        'task.owner',
        'task.createdBy',
        'contact.createdBy',
        'organization.createdBy',
        // Владелец основного контакта и организации сделки (тикет crm-pipedrive-look/46).
        'contact.owner',
        'organization.owner',
      ].map((field) => [field, people]),
    ),
    ...(teams ? { [TEAMS_OPTION_KEY]: teams.map(option) } : {}),
    ...(products ? { product: products.map(option) } : {}),
    ...(taskTypes ? { 'task.type': taskTypes.map(option) } : {}),
    ...(currencies ? { currency: [...currencies] } : {}),
    ...(lostReasons ? { lostReason: lostReasons.map(option) } : {}),
    // «Мітки» (тикет crm-pipedrive-look/27): вариант с цветом — строка условия рисует чип метки.
    ...(labels
      ? { labels: labels.map((l) => ({ value: l.id, label: l.name, color: l.color })) }
      : {}),
  }
}

/**
 * Результат задачи и язык контакта — у своих полей списка (`result` задач, `language` контактов) и у
 * полей связанной записи: своих полей с такими именами у остальных списков нет.
 */
function valueListOptions({ taskResults, contactLanguages }: DealFilterDirectories): FilterOptions {
  return {
    ...(taskResults ? { result: [...taskResults], 'task.result': [...taskResults] } : {}),
    ...(contactLanguages
      ? { language: [...contactLanguages], 'contact.language': [...contactLanguages] }
      : {}),
  }
}

/**
 * Поле «Наступна задача» фильтра сделок (тикет crm-tasks/07): подпись поля и значения
 * состояний — из переводов сделок (`deals:nextTask`), их передаёт вызывающий.
 */
export function nextTaskFilter(labels: {
  field: string
  state: (state: NextTaskState) => string
}): { options: FilterOptions; fieldLabels: Record<string, string> } {
  return {
    options: { nextTask: NEXT_TASK_STATES.map((s) => ({ value: s, label: labels.state(s) })) },
    fieldLabels: { nextTask: labels.field },
  }
}

/**
 * Варианты значений полей связанных записей фильтров контактов и организаций (тикет
 * crm-filters/22): поля сделок `deal.*` (воронки, этапы, валюты, причины проигрыша, метки, люди), задач
 * `task.*`, товар `product`, люди у полей-пользователей организации и людей; этапы — и у «Угода:
 * етап — був» и «Угода: увійшов на етап».
 */
export function relatedFilterOptions(
  pipelines: readonly PipelineSummary[],
  owners: readonly { id: string; name: string }[],
  directories: DealFilterDirectories = {},
): FilterOptions {
  const deal = dealFilterOptions(pipelines, owners, directories)
  return {
    ...creatorFilterOptions(owners),
    ...valueListOptions(directories),
    // Этапы «був» и «увійшов на етап» строка условия берёт по общим ключам `stage`,
    // `stageEntered`: своих полей с такими именами у контактов и организаций нет.
    ...(deal.stage ? { stage: deal.stage } : {}),
    ...(deal.stageEntered ? { stageEntered: deal.stageEntered } : {}),
    ...Object.fromEntries(
      ['pipeline', 'stage', 'currency', 'lostReason', 'labels'].flatMap((field) =>
        deal[field] ? [[`deal.${field}`, deal[field]]] : [],
      ),
    ),
    ...Object.fromEntries(
      [TEAMS_OPTION_KEY, 'product', 'task.type'].flatMap((key) =>
        deal[key] ? [[key, deal[key]]] : [],
      ),
    ),
  }
}

/**
 * Варианты значений полей фильтра задач (тикет crm-filters/18): тип задачи — типы задач
 * (`GET /v1/task-types`), люди — у ответственного, автора и полей-пользователей сделки, контакта
 * и организации задачи; воронки и этапы — у полей сделки `deal.*`, этапы «був» и «увійшов на етап»
 * — по общим ключам `stage`, `stageEntered`, как у контактов.
 */
export function taskFilterOptions(
  pipelines: readonly PipelineSummary[],
  owners: readonly { id: string; name: string }[],
  directories: DealFilterDirectories = {},
): FilterOptions {
  const { taskTypes, ...rest } = directories
  const related = relatedFilterOptions(pipelines, owners, rest)
  const people = owners.map((o) => ({ value: o.id, label: o.name }))
  return {
    ...related,
    owner: people,
    // Товар сделки задачи — `deal.product` (у контактов и организаций — `product`).
    ...(related.product ? { 'deal.product': related.product } : {}),
    ...(taskTypes ? { type: taskTypes.map((t) => ({ value: t.id, label: t.name })) } : {}),
  }
}

/**
 * Ответственные и авторы — для контактов и организаций: «Хто створив», «Власник» (тикет
 * crm-pipedrive-look/46) и поля-пользователи их связанных записей (тикет crm-filters/22).
 */
export function creatorFilterOptions(
  owners: readonly { id: string; name: string }[],
): FilterOptions {
  const people = owners.map((o) => ({ value: o.id, label: o.name }))
  return Object.fromEntries(
    [
      'createdBy',
      'owner',
      'contact.owner',
      'organization.owner',
      'deal.owner',
      'deal.createdBy',
      'task.owner',
      'task.createdBy',
      'contact.createdBy',
      'organization.createdBy',
    ].map((field) => [field, people]),
  )
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Начальный фильтр списка сделок из адреса: `filter` (JSON того же формата, что у API) и/или
 * `pipeline`, `stage` — так открывает список ссылка «ще N» из колонки канбана. Негодный
 * фильтр в адресе молча отбрасывается: адрес мог прийти из старой закладки. С условиями по
 * пользовательским полям фильтр проверяет сервер.
 */
export function dealFilterFromSearch(search: {
  filter?: unknown
  pipeline?: unknown
  stage?: unknown
}): FilterGroup {
  const parts: FilterNode[] = []
  if (typeof search.filter === 'string') {
    try {
      const raw: unknown = JSON.parse(search.filter)
      const parsed = parseFilter('deals', raw)
      if (parsed.ok) parts.push(parsed.filter)
      // Условия по пользовательским полям (тикет crm-fields/07) здесь проверить не по чему:
      // полей ещё нет. Такой фильтр уходит как есть — его проверяет сервер (неверный — 400/422).
      else if (parsed.error.unknownCustomField) parts.push(raw as FilterGroup)
    } catch {
      // не JSON — без фильтра из адреса
    }
  }
  if (typeof search.pipeline === 'string' && UUID.test(search.pipeline)) {
    parts.push({ field: 'pipeline', op: 'eq', value: search.pipeline })
  }
  if (typeof search.stage === 'string' && UUID.test(search.stage)) {
    parts.push({ field: 'stage', op: 'eq', value: search.stage })
  }
  if (parts.length === 0) return EMPTY_FILTER
  const [only] = parts
  if (parts.length === 1 && only && 'and' in only) return only
  return { and: parts }
}
