import type {
  CurrencyCode,
  DealProductSummary,
  DealRegistrationField,
  FieldDefinitionSummary,
  FieldEntity,
  FilterEntity,
  FilterGroup,
  ListCount,
  LostReasonGroupSummary,
  Page,
  PipelineRequiredFields,
  PipelineSummary,
  ProjectAccess,
} from '@alpi/shared'
import { CUSTOM_FIELD_VIAS, readPage } from '@alpi/shared'
import {
  type SavedPhone,
  savedPrimaryPhone,
} from '../../../components/contact-form/contacts-api.ts'
import type { DealFill } from '../../../components/custom-fields/system-fields-form.tsx'
import {
  createFilterMenuApi,
  type FilterMenuApi,
} from '../../../components/filter-menu/filter-menu-api.ts'
import type { NextTaskLabel } from '../../../components/next-task/next-task-badge.tsx'
import { projectHeaders } from '../../../components/project-switcher/projects-api.ts'
import type { DealChange } from '../$dealId/deal-card-api.ts'
import type { DealWarnings } from '../owner-warning.ts'
import type { CustomValues } from './custom-values.ts'

// Запросы списков сделок, контактов и организаций (тикет crm-deals/12) к API: страницы с
// фильтром, сортировкой и курсором, счётчик, выгрузка CSV, массовые операции и корзина. Всё —
// `/api/v1/...` в контексте проекта; отказ — ListsApiError с кодом. Сохранённые фильтры, «Обране»
// и закреплённые — `/v1/filters` через клиент меню «Фільтр» (`menu`, тикет crm-filters/08).
// Выбор колонок — настройка вида пользователя `/v1/view-settings/columns/<список>` (тикет
// crm-pipedrive-look/14).

/** Строка списка сделок (apps/api/src/deals/board.ts, BoardDeal). */
export interface DealRow {
  id: string
  title: string
  pipelineId: string
  stageId: string
  amount: number
  currency: string
  ownerId: string | null
  ownerName: string | null
  status: 'open' | 'won' | 'lost'
  /** null — сделка без контакта (тикет crm-deals/20). */
  primaryContactId: string | null
  contactName: string | null
  stageChangedAt: string
  organizationId: string | null
  organizationName: string | null
  lostReasonId: string | null
  /** Причина свободным вводом; оба null у проигранной — причина не указана. */
  lostReasonText: string | null
  createdAt: string
  wonAt: string | null
  lostAt: string | null
  archivedAt: string | null
  /** Ожидаемая дата закрытия, ГГГГ-ММ-ДД, и время последнего изменения (тикет crm-filters/43). */
  expectedCloseDate: string | null
  updatedAt: string
  /** Значения видимых пользователю пользовательских полей (тикет crm-fields/07). */
  custom?: CustomValues
  /** Метка следующей задачи (тикет crm-tasks/07); у выигранной и проигранной — null. */
  nextTask: NextTaskLabel | null
  /** id меток сделки в порядке справочника (тикет crm-pipedrive-look/42; колонка — тикет 27). */
  labelIds: string[]
  // Колонки полей основного контакта и организации (тикет crm-pipedrive-look/16): сервер отдаёт
  // свойство, только когда его колонка есть в `columns` запроса; контакт вне охвата — null и {}.
  contactPhone?: string | null
  contactEmail?: string | null
  /** Свои поля контакта по коду — только запрошенные `contact.custom.<id>`. */
  contactCustom?: CustomValues
  organizationAddress?: string | null
  organizationWebsite?: string | null
  /** Свои поля организации по коду — только запрошенные `organization.custom.<id>`. */
  organizationCustom?: CustomValues
  /** Товары сделки — только с колонкой `products` в запросе (тикет crm-filters/43). */
  productSummary?: DealProductSummary
  /** Последняя заявка сделки — запрошенные поля; null — заявок нет. */
  lastRegistration?: Partial<Record<DealRegistrationField, string | null>> | null
}

/**
 * Правка сделки из ячейки списка (тикет crm-pipedrive-look/17) — `PUT /v1/deals/:id`, тот же
 * запрос, что у карточки сделки: только названные поля; `ownerId: null` — в общую очередь,
 * `organizationId: null` — без организации, в `custom` — один код (null — убрать значение).
 */
export type DealCellChange = DealChange & {
  organizationId?: string | null
  custom?: CustomValues
}

/**
 * Правка поля основного контакта или организации сделки из ячейки списка (тикет 17): телефон и
 * email — основной (первый) у контакта, остальные остаются; адрес и сайт — у организации;
 * `custom` — один код своего поля записи. null или пустая строка — убрать значение.
 */
export interface RelatedCellChange {
  phone?: string | null
  email?: string | null
  address?: string | null
  website?: string | null
  custom?: CustomValues
}

/** Строка списка контактов (apps/api/src/contacts/list.ts). */
export interface ContactRow {
  id: string
  firstName: string
  lastName: string | null
  phone: string | null
  email: string | null
  organizationId: string | null
  organizationName: string | null
  language: string | null
  /** Должность и день рождения ГГГГ-ММ-ДД (тикет crm-deals/23). */
  jobTitle: string | null
  birthday: string | null
  possibleDuplicate: boolean
  /** Владелец (тикет crm-pipedrive-look/46): id участника проекта; null — нет. */
  ownerId: string | null
  /** Имя владельца — колонка «Власник» (тикет crm-pipedrive-look/19); null — владельца нет. */
  ownerName: string | null
  /**
   * Сделки, где контакт основной, в охвате сделок пользователя (тикет crm-pipedrive-look/19):
   * закрытые — выигранные и проигранные. Нет — сервер колонку не считал.
   */
  closedDeals?: number
  openDeals?: number
  /** Дата ближайшей невыполненной задачи контакта (YYYY-MM-DD) в охвате задач; null — нет. */
  nextTaskDate?: string | null
  /** Невыполненные задачи есть, но все без даты (тикет crm-tasks/16). */
  nextTaskUndated?: true
  createdAt: string
  updatedAt: string
  custom?: CustomValues
}

/** Строка списка организаций (apps/api/src/organizations/list.ts). */
export interface OrganizationRow {
  id: string
  name: string
  address: string | null
  website: string | null
  /** Владелец (тикет crm-pipedrive-look/46): id участника проекта; null — нет. */
  ownerId: string | null
  /** Имя владельца — колонка «Власник»; null — владельца нет. */
  ownerName: string | null
  createdAt: string
  updatedAt: string
  custom?: CustomValues
}

export interface ListRows {
  deals: DealRow
  contacts: ContactRow
  organizations: OrganizationRow
}

export interface ListPage<Row> {
  items: Row[]
  nextCursor: string | null
}

/**
 * Что выбрано над списком (тикет crm-filters/08): сохранённый фильтр `filter_id` и дерево
 * `filter=` — сервер складывает их через «І».
 */
export interface ListScope {
  filter: FilterGroup
  /** id выбранного сохранённого фильтра; нет — фильтр не выбран. */
  filterId?: string
  /**
   * Сделки: «Показати закриті угоди» (тикет crm-pipedrive-look/37) — выигранные и проигранные
   * вместе с открытыми (`status=any`). Нет — сервер отдаёт открытые, пока фильтр не ставит
   * условие по статусу.
   */
  closed?: boolean
}

export interface ListQuery extends ListScope {
  /** `<колонка>:<asc|desc>`. */
  sort: string
  cursor?: string
  /** Размер страницы; нет — LIST_PAGE_SIZE («Попередній перегляд» редактора — 10). */
  limit?: number
  /**
   * Колонки полей контакта и организации, которые показывает список сделок (`columns=`, тикет
   * crm-pipedrive-look/16): их значения сервер отдаёт только по запросу. Пусто — параметра нет.
   */
  columns?: readonly string[]
}

export interface ExportQuery extends ListScope {
  sort: string
  columns: readonly string[]
  lang: 'uk' | 'ru'
}

export interface ListOwner {
  id: string
  name: string
}

/** Запись массовой операции с ошибкой; `title` — null, если смотрящий её не видит. */
export interface BulkJobError {
  position: number
  recordId: string
  title: string | null
  code: string
  message: string | null
}

/** Массовая операция (apps/api/src/bulk/routes.ts). */
export interface BulkJob {
  id: string
  action: string
  status: 'queued' | 'running' | 'done' | 'failed'
  total: number | null
  processed: number
  failed: number
  failure: string | null
  errors?: BulkJobError[]
}

export interface BulkStart {
  action: string
  selection: { ids: string[] } | { filter: FilterGroup }
  params?: Record<string, unknown>
}

/** Запись с корзиной: сделка, контакт, организация. */
export type TrashRecordType = 'deal' | 'contact' | 'organization'
/**
 * Вкладки корзины: записи, задачи (тикет crm-tasks/04), а ещё заметки и файлы (тикет
 * crm-history/02).
 */
export type TrashType = TrashRecordType | 'task' | 'note' | 'file'

export interface TrashItem {
  type: TrashType
  id: string
  /** Название записи; у заметки — начало текста, у файла — имя. */
  title: string
  deletedAt: string
  deletedByName: string | null
  purgeAt: string
  /** Заметка и файл: запись, к которой они относятся (у файла — и задача). У записей — null. */
  record: { type: TrashRecordType | 'task'; id: string } | null
  /**
   * Контакт: сколько его заявок, видимых роли, сотрётся с окончательным удалением. У остальных —
   * null или нет.
   */
  registrations?: number | null
  /** Контакт: сотрутся и заявки, закрытые от роли, — без числа (тикет crm-deals/30). */
  registrationsHidden?: boolean | null
}

export class ListsApiError extends Error {
  readonly status: number
  readonly code: string
  readonly details: Record<string, unknown>
  /** Сохранённый отказ прошлого запроса с тем же `Idempotency-Key` (create-attempt.ts). */
  readonly replayed: boolean

  constructor(
    status: number,
    code: string,
    details: Record<string, unknown> = {},
    replayed = false,
  ) {
    super(`API ответил ${status} ${code}`)
    this.name = 'ListsApiError'
    this.status = status
    this.code = code
    this.details = details
    this.replayed = replayed
  }
}

/** Итог списка сделок по фильтру (`GET /api/v1/deals/totals`, тикет crm-rates/02). */
export interface DealTotals {
  /** Все сделки фильтра, не только загруженная страница. */
  count: number
  sums: Partial<Record<CurrencyCode, number>>
  /** Итог в гривнах по курсу НБУ на `rateDate`; нет — курсов нет или вся сумма — в `unrated`. */
  totalUah?: number
  /** Суммы в валютах без курса: в `totalUah` не входят (тикет crm-build/40). */
  unrated?: Partial<Record<CurrencyCode, number>>
  /** Дата курса НБУ (ГГГГ-ММ-ДД); null — курсов нет. */
  rateDate: string | null
}

export interface ListsApi {
  access(projectId: string): Promise<ProjectAccess>
  pipelines(projectId: string): Promise<PipelineSummary[]>
  /** Обязательные поля воронки, кроме своих полей сделки, — форме массового переноса. */
  requiredFields(projectId: string, pipelineId: string): Promise<PipelineRequiredFields>
  /** Кому ответственный может передать свою сделку: все действующие участники. */
  transferOwners(projectId: string): Promise<ListOwner[]>
  lostReasons(projectId: string): Promise<LostReasonGroupSummary[]>
  /** Пользовательские поля сущности, видимые пользователю, без архивных. */
  fields(projectId: string, entity: FieldEntity): Promise<FieldDefinitionSummary[]>
  page<E extends FilterEntity>(
    projectId: string,
    entity: E,
    query: ListQuery,
  ): Promise<ListPage<ListRows[E]>>
  count(projectId: string, entity: FilterEntity, scope: ListScope): Promise<ListCount>
  /** Итог сделок по выбору: число, суммы по валютам и итог в гривнах по курсу НБУ. */
  dealTotals(projectId: string, scope: ListScope): Promise<DealTotals>
  exportCsv(projectId: string, entity: FilterEntity, query: ExportQuery): Promise<Blob>
  /**
   * Колонки списка пользователя на сервере (`/v1/view-settings/columns/<entity>`, тикет
   * crm-pipedrive-look/14): упорядоченные ключи; null — не выбирались (по умолчанию).
   */
  columns(projectId: string, entity: FilterEntity): Promise<string[] | null>
  /** Записать колонки списка; null — сбросить к колонкам по умолчанию. Ответ — после записи. */
  saveColumns(
    projectId: string,
    entity: FilterEntity,
    columns: readonly string[] | null,
  ): Promise<string[] | null>
  /** Меню «Фільтр»: сохранённые фильтры, «Обране», закреплённые, люди и команды. */
  menu: FilterMenuApi
  /** Правка полей сделки из ячейки списка (тикет crm-pipedrive-look/17). */
  updateDeal(projectId: string, dealId: string, change: DealCellChange): Promise<DealWarnings>
  /**
   * Смена этапа из ячейки (`POST /v1/deals/:id/stage`); `custom` и `fill` — значения окна
   * обязательных полей. Этап с незаполненными обязательными полями — 422 STAGE_REQUIREMENTS_MISSING.
   */
  changeDealStage(
    projectId: string,
    dealId: string,
    stageId: string,
    custom?: CustomValues,
    fill?: DealFill,
    /** Один на открытую форму обязательных полей (components/custom-fields/fill-attempt.ts). */
    idempotencyKey?: string,
  ): Promise<DealWarnings>
  /**
   * Правка поля основного контакта или организации сделки из ячейки списка (тикет 17). Ответ —
   * записанный телефон и у кого он ещё есть (тикет crm-deals/33); правили не телефон — null.
   */
  updateRelated(
    projectId: string,
    record: 'contact' | 'organization',
    id: string,
    change: RelatedCellChange,
  ): Promise<SavedPhone | null>
  /** `idempotencyKey` — один на попытку: повтор с ним второй операции не запускает. */
  startBulk(projectId: string, input: BulkStart, idempotencyKey: string): Promise<BulkJob>
  bulkJob(projectId: string, id: string): Promise<BulkJob>
  trash(projectId: string, type: TrashType, cursor?: string): Promise<ListPage<TrashItem>>
  /** `returnedDeals` — скольким сделкам вернулся восстановленный контакт; у остальных записей 0. */
  restore(projectId: string, item: TrashItem): Promise<{ returnedDeals: number }>
  purge(projectId: string, item: TrashItem): Promise<void>
}

/** Ответ `/v1/view-settings/columns/<список>` (apps/api/src/view-settings/routes.ts). */
interface ListColumnsSetting {
  columns: string[] | null
}

/** Размер страницы списка. */
export const LIST_PAGE_SIZE = 50

/** Путь выдачи списка: у сделок — общая выдача канбана и списка, статус и архив по фильтру. */
const PAGE_PATH: Record<FilterEntity, string> = {
  deals: '/deals',
  contacts: '/contacts/list',
  organizations: '/organizations/list',
}
const COUNT_PATH: Record<FilterEntity, string> = {
  deals: '/deals/count',
  contacts: '/contacts/count',
  organizations: '/organizations/count',
}
const EXPORT_PATH: Record<FilterEntity, string> = {
  deals: '/deals/export.csv',
  contacts: '/contacts/export.csv',
  organizations: '/organizations/export.csv',
}
const RECORD_PATH: Record<TrashRecordType | 'task', string> = {
  deal: '/deals',
  contact: '/contacts',
  organization: '/organizations',
  task: '/tasks',
}

/**
 * Путь записи корзины в `/api/v1`: у записи — `/deals/<id>`, у задачи — `/tasks/<id>`; у заметки
 * и файла — внутри их записи, `/deals/<id записи>/notes/<id>` (маршруты API заметок и файлов,
 * тикет crm-history/02).
 */
export function trashItemPath(item: TrashItem): string {
  if (item.type !== 'note' && item.type !== 'file') return `${RECORD_PATH[item.type]}/${item.id}`
  if (!item.record) throw new Error(`у ${item.type} ${item.id} в корзине нет записи`)
  const kind = item.type === 'note' ? 'notes' : 'files'
  return `${RECORD_PATH[item.record.type]}/${item.record.id}/${kind}/${item.id}`
}

/** Пользовательское поле связанной записи в редакторе условий: `via` — чья запись. */
export type RelatedFieldDefinition = FieldDefinitionSummary & { via: FieldEntity }

/**
 * Пользовательские поля связанных записей списка для редактора условий (тикет crm-filters/34),
 * как каталог фильтра на сервере (CUSTOM_FIELD_VIAS): у сделок — контакта и организации, у
 * контактов — организации и сделок, у организаций — людей и сделок; ключ условия —
 * `<via>.custom.<id>`. Поля скрытых от роли групп сервер не отдаёт; без права смотреть записи
 * он отвечает отказом — полей этой записи нет. Поля в архиве и на удалении не предлагаются.
 */
export async function relatedConditionFields(
  api: Pick<ListsApi, 'fields'>,
  projectId: string,
  entity: FilterEntity,
): Promise<RelatedFieldDefinition[]> {
  const lists = await Promise.all(
    CUSTOM_FIELD_VIAS[entity].map(async (via) => {
      try {
        const fields = await api.fields(projectId, via)
        return fields
          .filter((field) => field.archivedAt === null && field.purgeRequestedAt === null)
          .map((field) => ({ ...field, via }))
      } catch (error) {
        if (error instanceof ListsApiError) return []
        throw error
      }
    }),
  )
  return lists.flat()
}

/**
 * Параметры статуса и архива сделок. Архив решает фильтр (архивные скрыты по умолчанию). Статус:
 * без `status` сервер отдаёт открытые, а условие по статусу в фильтре снимает это умолчание;
 * `closed` — все статусы (тикет crm-pipedrive-look/37, как канбан).
 */
const dealParams = (closed: boolean | undefined) => ({
  status: closed ? 'any' : undefined,
  archived: 'any',
})

/**
 * Основной (первый) телефон или email контакта заменён, остальные — как были; пусто — основной
 * убран, следующий становится основным.
 */
export function replaceFirst(list: readonly string[], value: string | null): string[] {
  const rest = list.slice(1)
  return value === null || value.trim() === '' ? rest : [value.trim(), ...rest]
}

/** Пустая строка поля ввода — «убрать значение». */
const orNull = (value: string | null) =>
  value === null || value.trim() === '' ? null : value.trim()

function search(params: Record<string, string | undefined>): string {
  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) query.set(key, value)
  }
  return query.toString()
}

export function createListsApi(fetchImpl: typeof fetch = (...args) => fetch(...args)): ListsApi {
  async function request(
    projectId: string,
    method: string,
    path: string,
    body?: unknown,
    base = '/api/v1',
    idempotencyKey?: string,
  ): Promise<Response> {
    const headers = projectHeaders(projectId)
    if (idempotencyKey !== undefined) headers.set('idempotency-key', idempotencyKey)
    if (body !== undefined) headers.set('content-type', 'application/json')
    const res = await fetchImpl(`${base}${path}`, {
      method,
      headers,
      credentials: 'same-origin',
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    if (!res.ok) {
      const payload = (await res.json().catch(() => null)) as {
        code?: unknown
        details?: unknown
      } | null
      throw new ListsApiError(
        res.status,
        typeof payload?.code === 'string' ? payload.code : '',
        typeof payload?.details === 'object' && payload.details !== null
          ? (payload.details as Record<string, unknown>)
          : {},
        res.headers.get('idempotent-replayed') === 'true',
      )
    }
    return res
  }
  const json = async <T>(
    projectId: string,
    method: string,
    path: string,
    body?: unknown,
    base?: string,
    idempotencyKey?: string,
  ) => (await (await request(projectId, method, path, body, base, idempotencyKey)).json()) as T

  const listParams = (entity: FilterEntity, { filter, filterId, closed }: ListScope) => ({
    ...(entity === 'deals' ? dealParams(closed) : {}),
    filter: JSON.stringify(filter),
    filter_id: filterId,
  })

  return {
    access: (projectId) => json(projectId, 'GET', '/project/access', undefined, '/api'),
    pipelines: (projectId) => json(projectId, 'GET', '/pipelines'),
    requiredFields: (projectId, pipelineId) =>
      json(projectId, 'GET', `/pipelines/${encodeURIComponent(pipelineId)}/required-fields`),
    transferOwners: (projectId) => json(projectId, 'GET', '/deals/owners?for=write'),
    lostReasons: (projectId) => json(projectId, 'GET', '/lost-reasons'),
    fields: (projectId, entity) => json(projectId, 'GET', `/fields?${search({ entity })}`),
    // Страница `/api/v1` — `{ data, next_cursor }` (тикет crm-api/02); экраны держат её как ListPage.
    page: async (projectId, entity, { sort, cursor, limit = LIST_PAGE_SIZE, columns, ...scope }) =>
      readPage(
        await json<Page<ListRows[typeof entity]>>(
          projectId,
          'GET',
          `${PAGE_PATH[entity]}?${search({
            ...listParams(entity, scope),
            sort,
            limit: String(limit),
            cursor,
            // Колонки контакта и организации (тикет crm-pipedrive-look/16): только у сделок.
            columns: columns && columns.length > 0 ? columns.join(',') : undefined,
          })}`,
        ),
      ),
    count: (projectId, entity, scope) =>
      json(projectId, 'GET', `${COUNT_PATH[entity]}?${search(listParams(entity, scope))}`),
    dealTotals: (projectId, scope) =>
      json(projectId, 'GET', `/deals/totals?${search(listParams('deals', scope))}`),
    exportCsv: async (projectId, entity, { sort, columns, lang, ...scope }) =>
      (
        await request(
          projectId,
          'GET',
          `${EXPORT_PATH[entity]}?${search({
            ...listParams(entity, scope),
            sort,
            columns: columns.join(','),
            lang,
          })}`,
        )
      ).blob(),
    columns: async (projectId, entity) =>
      (await json<ListColumnsSetting>(projectId, 'GET', `/view-settings/columns/${entity}`))
        .columns,
    saveColumns: async (projectId, entity, columns) =>
      (
        await json<ListColumnsSetting>(projectId, 'PUT', `/view-settings/columns/${entity}`, {
          columns,
        })
      ).columns,
    menu: createFilterMenuApi(fetchImpl),
    updateDeal: (projectId, dealId, change) =>
      json(projectId, 'PUT', `/deals/${encodeURIComponent(dealId)}`, change),
    changeDealStage: (projectId, dealId, stageId, custom, fill, idempotencyKey) =>
      json(
        projectId,
        'POST',
        `/deals/${encodeURIComponent(dealId)}/stage`,
        { stageId, ...(custom ? { custom } : {}), ...(fill ? { fill } : {}) },
        undefined,
        idempotencyKey,
      ),
    updateRelated: async (projectId, record, id, change) => {
      const path = `/${record === 'contact' ? 'contacts' : 'organizations'}/${encodeURIComponent(id)}`
      const body: Record<string, unknown> = {}
      if (change.custom) body.custom = change.custom
      if (record === 'organization') {
        if (change.address !== undefined) body.address = orNull(change.address)
        if (change.website !== undefined) body.website = orNull(change.website)
      } else if (change.phone !== undefined || change.email !== undefined) {
        // Телефоны и email контакта — списки, а в строке сделки только основной: остальные
        // берутся из записи, чтобы правка ячейки их не потеряла.
        const contact = await json<{ phones: string[]; emails: string[] }>(projectId, 'GET', path)
        if (change.phone !== undefined) body.phones = replaceFirst(contact.phones, change.phone)
        if (change.email !== undefined) body.emails = replaceFirst(contact.emails, change.email)
      }
      const res = await request(projectId, 'PUT', path, body)
      return body.phones === undefined ? null : savedPrimaryPhone(await res.json())
    },
    startBulk: (projectId, input, idempotencyKey) =>
      json(projectId, 'POST', '/bulk-jobs', input, undefined, idempotencyKey),
    bulkJob: (projectId, id) => json(projectId, 'GET', `/bulk-jobs/${id}`),
    trash: async (projectId, type, cursor) =>
      readPage(
        await json<Page<TrashItem>>(
          projectId,
          'GET',
          `/trash?${search({ type, cursor, limit: String(LIST_PAGE_SIZE) })}`,
        ),
      ),
    restore: async (projectId, item) => {
      const path = `${trashItemPath(item)}/restore`
      if (item.type !== 'contact') {
        await request(projectId, 'POST', path, {})
        return { returnedDeals: 0 }
      }
      const { returnedDeals } = await json<{ returnedDeals: number }>(projectId, 'POST', path, {})
      return { returnedDeals }
    },
    purge: async (projectId, item) => {
      await request(projectId, 'DELETE', `${trashItemPath(item)}/permanent`)
    },
  }
}
