import type { Database } from '@alpi/db'
import {
  type CurrencyCode,
  can,
  type DealProductSummary,
  type FilterGroup,
  type ListCount,
  type ListSort,
  mentionsField,
  NAMELESS,
  type Page,
  parseColumns,
  parseCustomRef,
  parseDealRelatedColumn,
  parseSort,
  type SortableColumn,
  type SortDirection,
} from '@alpi/shared'
import { type Expression, type ExpressionBuilder, type RawBuilder, type SqlBool, sql } from 'kysely'
import {
  type ContactsErrorCode,
  pipedriveIds,
  pipedriveLinked,
  readPipedriveId,
} from '../contacts/contacts.ts'
import { type Ctx, type Outcome, ok, readLimit, refuse, UUID } from '../contacts/http.ts'
import { type ContactKeyRows, keysOfContacts } from '../contacts/keys.ts'
import { bothFilters, readFilterId, savedListFilter, withUnavailable } from '../contacts/list.ts'
import {
  contactScopePredicate,
  contactSetPredicate,
  dealsShowTheirContacts,
} from '../contacts/scope.ts'
import { shownName } from '../contacts/shown-name.ts'
import { unknownColumnText } from '../export/csv.ts'
import { type CustomValues, visibleCustom } from '../fields/values.ts'
import { compileDealFilter, dealRottenSinceSql, readFilterParam } from '../filters/compile.ts'
import { type CatalogField, catalogFor, listSortKey, unknownCustomSort } from '../filters/custom.ts'
import {
  afterPosition,
  countRows,
  decodePageCursor,
  encodePageCursor,
  type SortCast,
  type SortKey,
  timeKey,
} from '../filters/page.ts'
import { listedOwner } from '../members/active-member.ts'
import { findPipeline } from '../pipelines/access.ts'
import { loadCardFields } from '../pipelines/card-fields.ts'
import { type IsoDate, todayIn } from '../rates/dates.ts'
import { RATE_CURRENCIES } from '../rates/nbu.ts'
import { type RateOnDate, ratesOn } from '../rates/store.ts'
import {
  cursorZone,
  pageZones,
  projectTimezone,
  requestZones,
  type TimeZones,
} from '../time-zone/zones.ts'
import {
  type DealLastRegistration,
  dealProductSummaries,
  lastRegistrations,
  registrationFieldsOf,
} from './list-columns.ts'
import { loadNextTasks, type NextTask, nextTaskSortKey } from './next-task.ts'
import { dealColumns, dealInScope, ownerInScope } from './scope.ts'
import { type DealContext, type DealStatus, type DealsErrorCode, dealLabelIds } from './store.ts'

// Выдача сделок для канбана и агрегаты его колонок (тикет crm-deals/11).
//
// `GET /v1/deals` — страница сделок, новые на этапе сверху, с курсором:
//   pipeline=<uuid>    воронка (необязательно);
//   stage=<uuid>       этап (необязательно);
//   owner=me|none|<id> ответственный: я, без ответственного (общая очередь), участник;
//   contact=<uuid>     контакт — основной или участник сделки (карточка контакта, тикет 14);
//   primary_contact=<uuid> только основной контакт (тикет crm-integrations-api/05): так сервис
//                      находит открытую сделку человека в воронке; с contact= — оба условия;
//   organization=<uuid> организация сделки (карточка организации, тикет 14);
//   status=open|won|lost|any   по умолчанию у ключа API any — все, кроме удалённых, как в
//                      Pipedrive (тикет crm-filters/37); у сессии open, а с условием по статусу
//                      в filter или filter_id — any (тикет crm-filters/05);
//   archived=false|true|any    по умолчанию false;
//   pipedrive_id=<число> сделка со ссылкой Pipedrive с этим id (тикет crm-pipedrive-sync/03;
//                      contacts/contacts.ts, pipedriveLinked): 0 или 1 сделка в охвате; без
//                      status и archived — любой статус, в архиве и нет; тот же параметр — у
//                      счётчика, канбана, агрегатов, итогов и выгрузки (общий readFilters);
//   limit=1…200        по умолчанию 50;
//   cursor=<строка>    next_cursor предыдущей страницы, как есть;
//   filter=<JSON>      дерево условий фильтра (packages/shared/src/filters, тикет 12) — то же
//                      для списка, канбана, агрегатов, счётчика, выгрузки и массовых действий;
//                      без условия на архив архивные скрыты, если archived=any;
//   filter_id=<uuid>   сохранённый фильтр сделок (contacts/list.ts, readFilterId; тикет
//                      crm-filters/05): невидимый автору запроса — 404 FILTER_NOT_FOUND, другой
//                      сущности — 422 FILTER_TYPE_MISMATCH; с filter= — через «І»; охват роли
//                      не расширяет. Ответ (выдача, счётчик, итоги, агрегаты) несёт
//                      unavailableConditions — сколько его условий не применено;
//   sort=<колонка>:<asc|desc>  сортировка списка и канбана (тикет crm-filters/24): любая
//                      колонка списка (SORTABLE_COLUMNS.deals), поля «Сортувати за» канбана
//                      (updatedAt, expectedCloseDate, doneTaskCount, openTaskCount,
//                      productCount; nextTask — начало ближайшей задачи, тикет crm-tasks/07)
//                      или пользовательское поле `custom.<id|код>`; по умолчанию
//                      stageChangedAt:desc. Пустые значения — в конце при обоих направлениях,
//                      равные — по id (DEAL_SORT_SPECS ниже);
//   view=kanban        выдача канбана (нужен pipeline): `custom` — только поля карточки канбана
//                      этой воронки (pipelines/card-fields.ts, тикет crm-fields/07);
//   columns=<a,b,…>    колонки списка (parseColumns): значения полей основного контакта и
//                      организации (`contact.phone`, `contact.email`, `organization.address`,
//                      `organization.website`, `contact.custom.<id|код>`,
//                      `organization.custom.<id|код>`) отдаются только для перечисленных — тем же
//                      запросом контактов и организаций страницы, что имена (тикет
//                      crm-pipedrive-look/16); товары (`products`) и поля последней заявки
//                      (`registration.<поле>`, тикет crm-filters/43) — тоже только для
//                      перечисленных. Незнакомая колонка — 400 с её названием;
//   include=contact    основной контакт строки со всеми телефонами и email — `contact` (тикет
//                      crm-integrations-api/04). Только у списка: канбан и счётчик пропускают.
// Условие, сортировка или колонка по пользовательскому полю, которого пользователь не видит
// (скрытая группа, архив, неизвестный код), — 422 CUSTOM_FIELD_UNKNOWN (filters/custom.ts).
// Ответ — { data: BoardDeal[], next_cursor: string | null } (тикет crm-api/02); null — конец.
// У каждой сделки — метка следующей задачи `nextTask` (deals/next-task.ts, тикет crm-tasks/07).
// и «Час оновлення» `updatedAt` с отметкой застоявшейся сделки `rottenSince` (тикет
// crm-filters/14: тем же выражением, что фильтр «час неактивності», filters/custom.ts).
// Порядок — (stage_changed_at desc, id desc); курсор — непрозрачная строка base64url с
// временем смены этапа (до микросекунд) и id последней сделки страницы: следующая страница
// начинается строго после неё, поэтому сделки с одинаковым временем не повторяются и не
// теряются. Курсор действует только с теми же фильтрами.
//
// `GET /v1/pipelines/:id/aggregates` — по каждому этапу воронки число сделок и суммы по каждой
// валюте отдельно, с тем же охватом и фильтрами (owner, status, archived), что у выдачи, —
// считает база, а не загруженные карточки. Этап без сделок в ответ не попадает.
// Итог этапа в гривнах (тикет crm-rates/02) — суммы по валютам × курс НБУ на «сегодня» в
// часовом поясе проекта; `rateDate` — дата курса, null — курсов нет (тогда итога нет).
//
// `GET /v1/deals/totals` (deals/list-routes.ts) — итог списка по всем сделкам фильтра, не по
// странице: число, суммы по валютам и итог в гривнах тем же расчётом, что у колонки канбана.
//
// Охват — как у карточки сделки (deals/scope.ts): ответственный в охвате чтения или общая
// очередь. Сделки в корзине не показываются никогда. Дополнительное условие WHERE
// (`DealCondition`) принимают listDealsPage и pipelineAggregates — точка, куда построитель
// фильтров списка (тикет 12) подключает свои условия.

/** Основной контакт строки (`include=contact`): основной телефон и email — первыми. */
export interface DealContact {
  id: string
  name: string
  /** Как введены (тикет crm-deals/18). */
  phones: { phone: string; isPrimary: boolean }[]
  emails: { email: string; isPrimary: boolean }[]
}

/** Карточка сделки на канбане. */
export interface BoardDeal {
  id: string
  title: string
  pipelineId: string
  stageId: string
  amount: number
  currency: CurrencyCode
  /** null — общая очередь. */
  ownerId: string | null
  ownerName: string | null
  status: DealStatus
  /** null — сделка без контакта (тикет crm-deals/20). */
  primaryContactId: string | null
  /**
   * «Ім'я Прізвище» основного контакта; null — контакт вне охвата контактов пользователя. У
   * контакта в корзине имя с телефоном или email — «Без імені» (тикет crm-integrations-api/22).
   */
  contactName: string | null
  stageChangedAt: string
  // Колонки списка (тикет 12).
  organizationId: string | null
  organizationName: string | null
  lostReasonId: string | null
  /** Причина проигрыша свободным вводом (тикет crm-pipedrive-look/23). */
  lostReasonText: string | null
  /** Комментарий к проигрышу. */
  lostComment: string | null
  createdAt: string
  wonAt: string | null
  lostAt: string | null
  archivedAt: string | null
  /** Ожидаемая дата закрытия, ГГГГ-ММ-ДД (тикет crm-filters/43). */
  expectedCloseDate: string | null
  /** Значения пользовательских полей по коду (fields/values.ts). */
  custom: CustomValues
  /** Метка следующей задачи (deals/next-task.ts); у выигранной и проигранной — null. */
  nextTask: NextTask | null
  /**
   * «Час оновлення» — момент последней активности (заметка, файл, выполненная задача, правка,
   * метка, строка товара; тикеты crm-filters/21, crm-integrations-api/20).
   */
  updatedAt: string
  /**
   * Момент, с которого сделка застоялась (тикет crm-filters/14, отметка канбана): «Час
   * оновлення» плюс срок неактивности этапа; null — у этапа нет срока, сделка не открыта или
   * ещё не застоялась. Тот же расчёт, что у фильтра «час неактивності» (filters/custom.ts,
   * dealRottenSinceSql).
   */
  rottenSince: string | null
  /**
   * Метки сделки (тикет crm-pipedrive-look/42): id в порядке справочника (`deal_label.position`),
   * одним запросом на страницу (store.ts, dealLabelIds).
   */
  labelIds: string[]
  /**
   * id сделки в Pipedrive (тикет crm-pipedrive-sync/03): внешняя ссылка проекта, одним запросом
   * на страницу (contacts/contacts.ts, pipedriveIds); null — ссылки нет.
   */
  pipedriveId: number | null
  // Колонки полей основного контакта и организации (тикет crm-pipedrive-look/16): свойство есть,
  // только когда его колонку просит `columns=`. Контакт вне охвата контактов роли или без права
  // «контакти: дивитись» (организация — без права «організації: дивитись», сделка без
  // организации) — null и `{}`, как у `contactName`. Контакт в корзине — телефон и email null
  // (тикет crm-integrations-api/17), своих полей этих типов нет (тикет 22), другие отдаются.
  /** Основной телефон контакта (`contact.phone`); нет основного — первый по алфавиту. */
  contactPhone?: string | null
  /** Основной email контакта (`contact.email`). */
  contactEmail?: string | null
  /** Свои поля контакта по коду — только запрошенные `contact.custom.<id>` (fields/values.ts). */
  contactCustom?: CustomValues
  /** Адрес организации (`organization.address`). */
  organizationAddress?: string | null
  /** Сайт организации (`organization.website`). */
  organizationWebsite?: string | null
  /** Свои поля организации по коду — только запрошенные `organization.custom.<id>`. */
  organizationCustom?: CustomValues
  /** Товары сделки — только с колонкой `products` (тикет crm-filters/43). */
  productSummary?: DealProductSummary
  /** Последняя заявка — только с колонками `registration.<поле>`, запрошенные поля; null — нет. */
  lastRegistration?: DealLastRegistration | null
  /**
   * Основной контакт — только с `include=contact` (тикет crm-integrations-api/04). null — у роли
   * нет права «контакти: дивитись», контакт вне её охвата контактов, в корзине или слит (карточка
   * такого контакта — 404).
   */
  contact?: DealContact | null
}

/** Страница выдачи `/api/v1` (packages/shared, Page). */
export type DealsPage = Page<BoardDeal>

/** Суммы по валютам: только валюты, где сделки есть. */
export type CurrencySums = Partial<Record<CurrencyCode, number>>

/** Итог в гривнах и то, что в него не вошло (uahTotal). */
export interface UahTotal {
  /**
   * Сумма в гривнах по курсу НБУ на `rateDate`, до копеек. Нет — либо курсов EUR и USD нет, либо все
   * деньги — в валютах без курса (`unrated`).
   */
  totalUah?: number
  /** Суммы в валютах без курса: в `totalUah` их нет. Нет поля — в итог вошло всё. */
  unrated?: CurrencySums
}

/** Колонка канбана: число сделок и суммы по валютам (только валюты, где сделки есть). */
export interface StageAggregate extends UahTotal {
  stageId: string
  count: number
  sums: CurrencySums
}

export interface PipelineAggregates {
  stages: StageAggregate[]
  /** Дата курса НБУ, по которому посчитан `totalUah` этапов; null — курсов нет. */
  rateDate: IsoDate | null
}

/** Итог списка сделок по фильтру (`GET /v1/deals/totals`): все сделки фильтра, не страница. */
export interface DealTotals extends UahTotal {
  count: number
  sums: CurrencySums
  /** Дата курса НБУ; null — курсов нет. */
  rateDate: IsoDate | null
}

/** Возможный ответственный для фильтра канбана: участник проекта в охвате пользователя. */
export interface DealOwner {
  id: string
  name: string
  /** Участие отключено; только с `withDisabled`. */
  disabled?: true
}

/** Дополнительное условие на строку `deal` (фильтры списка, тикет 12). */
export type DealCondition = (eb: ExpressionBuilder<Database, 'deal'>) => Expression<SqlBool>

export const STATUS_FILTERS = ['open', 'won', 'lost', 'any'] as const
export const ARCHIVED_FILTERS = ['false', 'true', 'any'] as const
/** Значения `include=` списка. */
export const DEAL_INCLUDES = ['contact'] as const

/** Фильтры выдачи и агрегатов из параметров запроса. */
export interface DealFilters {
  pipelineId?: string
  stageId?: string
  /** Ответственный: id пользователя; null — общая очередь; undefined — любой в охвате. */
  ownerId?: string | null
  /** Контакт — основной или участник сделки. */
  contactId?: string
  /** Только основной контакт сделки (`primary_contact`, тикет crm-integrations-api/05). */
  primaryContactId?: string
  organizationId?: string
  /**
   * Сделка со ссылкой Pipedrive с этим id (`pipedrive_id`, тикет crm-pipedrive-sync/03): 0 или 1
   * сделка; без `status` и `archived` в запросе — любого статуса, в архиве и нет.
   */
  pipedriveId?: number
  status: (typeof STATUS_FILTERS)[number]
  archived: (typeof ARCHIVED_FILTERS)[number]
  /** Фильтр списка (тикет 12), уже проверенный parseFilter. */
  filter?: FilterGroup
  /**
   * Пользовательские поля, которые видит пользователь (filters/custom.ts): по ним проверены
   * условия фильтра и сортировка `custom.<id>`.
   */
  custom?: readonly CatalogField[]
  /** Пояса запроса (time-zone/zones.ts): «сегодня» фильтра и метки задачи — день смотрящего. */
  zones: TimeZones
  /**
   * Только с `filter_id` (тикет crm-filters/05): сколько условий сохранённого фильтра не
   * применено — поле скрыто от роли, в архиве или удалено. Условия фильтра уже в `filter`.
   */
  unavailableConditions?: number
}

/**
 * Кто смотрит: охват сделок, id пользователя (значение «я» в фильтре) и права роли — по ним
 * условия фильтра по теме и результату задачи видят только задачи в его охвате (тикет
 * crm-filters/03, filters/compile.ts).
 */
export type DealViewer = Pick<DealContext, 'actorId' | 'scope' | 'viewer' | 'permissions'>

type Result<T> = Outcome<T, DealsErrorCode | ContactsErrorCode | 'CUSTOM_FIELD_UNKNOWN'>

const invalid = (path: string, message?: string) =>
  refuse(400, 'INVALID_DEAL', { path, ...(message ? { message } : {}) })
const unknownField = (field: string) => refuse(422, 'CUSTOM_FIELD_UNKNOWN', { field })

function oneOf<T extends string>(values: readonly T[], raw: string | undefined, fallback: T) {
  if (raw === undefined) return fallback
  return values.find((value) => value === raw)
}

function readUuidParam(c: Ctx, name: string): Result<string | undefined> {
  const raw = c.req.query(name)
  if (raw === undefined) return ok(undefined)
  return UUID.test(raw) ? ok(raw.toLowerCase()) : invalid(name)
}

/**
 * Пользовательские поля сделок для фильтра, сортировки, колонок запроса и сохранённого фильтра
 * `saved` (JSON его условий), если они их упоминают.
 */
function dealCatalog(
  c: Ctx,
  ctx: Pick<DealContext, 'db' | 'permissions'>,
  saved: string | undefined,
) {
  return catalogFor(
    ctx.db,
    ctx.permissions,
    'deal',
    c.req.query('filter'),
    c.req.query('sort'),
    c.req.query('columns'),
    saved,
  )
}

/** Фильтры из параметров запроса; `pipelineId` маршрута агрегатов передаёт вызывающий. */
async function readFilters(c: Ctx, ctx: DealContext): Promise<Result<DealFilters>> {
  const pipeline = readUuidParam(c, 'pipeline')
  if (!pipeline.ok) return pipeline
  const stage = readUuidParam(c, 'stage')
  if (!stage.ok) return stage
  const contact = readUuidParam(c, 'contact')
  if (!contact.ok) return contact
  const primaryContact = readUuidParam(c, 'primary_contact')
  if (!primaryContact.ok) return primaryContact
  const organization = readUuidParam(c, 'organization')
  if (!organization.ok) return organization
  // Сделка по id Pipedrive (тикет crm-pipedrive-sync/03): номер ищет одну сделку, какой бы она
  // ни была, поэтому без `status` и `archived` — любой статус, в архиве и нет.
  const pipedriveId = readPipedriveId(c.req.query('pipedrive_id'))
  if (pipedriveId === null) return invalid('pipedrive_id')
  const byPipedrive = pipedriveId !== undefined
  const rawStatus = c.req.query('status')
  // Умолчание: ключ API (actorId null) — any, сессия — open (комментарий в начале файла).
  const explicitStatus = oneOf(
    STATUS_FILTERS,
    rawStatus,
    byPipedrive || ctx.actorId === null ? 'any' : 'open',
  )
  if (explicitStatus === undefined) return invalid('status')
  const archived = oneOf(ARCHIVED_FILTERS, c.req.query('archived'), byPipedrive ? 'any' : 'false')
  if (archived === undefined) return invalid('archived')
  const owner = c.req.query('owner')
  if (owner !== undefined && (owner === '' || owner.length > 100)) return invalid('owner')
  // Сохранённый фильтр (тикет crm-filters/05): видимый автору запроса, фильтр сделок.
  const saved = await readFilterId(c, 'deals', invalid)
  if (!saved.ok) return saved
  const custom = await dealCatalog(c, ctx, saved.value && JSON.stringify(saved.value.filter))
  // У ключа API (actorId null) «я» нет — ни в owner=, ни в filter=, ни в сохранённом фильтре
  // (тикет crm-api/03).
  const me = ctx.actorId !== null
  const filter = await readFilterParam(ctx.db, 'deals', c.req.query('filter'), custom, { me })
  if (!filter.ok) {
    if (filter.unknownCustomField !== undefined) return unknownField(filter.unknownCustomField)
    return invalid(filter.path, filter.message)
  }
  const applied = saved.value && savedListFilter('deals', saved.value, custom, me, invalid)
  if (applied && !applied.ok) return applied
  const combined = bothFilters(filter.filter, applied?.value.filter)
  // Условие по статусу в фильтре снимает умолчание сессии open; status= сильнее фильтра.
  const status =
    rawStatus !== undefined || combined === undefined || !mentionsField(combined, 'status')
      ? explicitStatus
      : 'any'
  const zones = await requestZones(c)
  const filters: DealFilters = { status, archived, custom, zones }
  if (combined !== undefined) filters.filter = combined
  if (applied) filters.unavailableConditions = applied.value.unavailableConditions
  if (pipeline.value !== undefined) filters.pipelineId = pipeline.value
  if (stage.value !== undefined) filters.stageId = stage.value
  if (contact.value !== undefined) filters.contactId = contact.value
  if (primaryContact.value !== undefined) filters.primaryContactId = primaryContact.value
  if (organization.value !== undefined) filters.organizationId = organization.value
  if (pipedriveId !== undefined) filters.pipedriveId = pipedriveId
  if (owner !== undefined) {
    // У ключа API (actorId null) «я» нет: иначе owner=me выбрал бы общую очередь.
    if (owner === 'me' && ctx.actorId === null)
      return refuse(400, 'INVALID_DEAL', { path: 'owner' })
    filters.ownerId = owner === 'me' ? ctx.actorId : owner === 'none' ? null : owner
  }
  return ok(filters)
}

/**
 * Условие WHERE выдачи: охват, не в корзине, не слита с другой (тикет crm-intake/02), фильтры и
 * дополнительное условие `extra`. Одно на канбан, список, агрегаты, счётчик, выгрузку и выбор
 * массовой операции по фильтру. `firstRows` — запрос берёт только страницу (compileDealFilter).
 */
export function dealsWhere(
  eb: ExpressionBuilder<Database, 'deal'>,
  ctx: DealViewer,
  filters: DealFilters,
  extra: DealCondition | undefined,
  options: { firstRows?: boolean } = {},
): Expression<SqlBool> {
  const conditions: Expression<SqlBool>[] = [
    eb('deal.deleted_at', 'is', null),
    eb('deal.merged_into_id', 'is', null),
    dealInScope(dealColumns(), ctx.scope.read, ctx.viewer),
  ]
  if (filters.pipelineId !== undefined) {
    conditions.push(eb('deal.pipeline_id', '=', filters.pipelineId))
  }
  if (filters.stageId !== undefined) conditions.push(eb('deal.stage_id', '=', filters.stageId))
  if (filters.contactId !== undefined) {
    const contactId = filters.contactId
    conditions.push(
      eb.or([
        eb('deal.primary_contact_id', '=', contactId),
        eb.exists(
          eb
            .selectFrom('deal_participant as p')
            .select('p.id')
            .whereRef('p.deal_id', '=', 'deal.id')
            .where('p.contact_id', '=', contactId),
        ),
      ]),
    )
  }
  if (filters.primaryContactId !== undefined) {
    conditions.push(eb('deal.primary_contact_id', '=', filters.primaryContactId))
  }
  if (filters.organizationId !== undefined) {
    conditions.push(eb('deal.organization_id', '=', filters.organizationId))
  }
  if (filters.pipedriveId !== undefined) {
    conditions.push(eb('deal.id', 'in', pipedriveLinked('deal', filters.pipedriveId)))
  }
  if (filters.ownerId === null) conditions.push(eb('deal.owner_id', 'is', null))
  else if (filters.ownerId !== undefined) {
    conditions.push(eb('deal.owner_id', '=', filters.ownerId))
  }
  if (filters.status !== 'any') conditions.push(eb('deal.status', '=', filters.status))
  if (filters.archived !== 'any') {
    conditions.push(eb('deal.archived_at', filters.archived === 'true' ? 'is not' : 'is', null))
  }
  if (filters.filter !== undefined) {
    conditions.push(
      compileDealFilter(
        filters.filter,
        {
          actorId: ctx.actorId,
          custom: filters.custom ?? [],
          zones: filters.zones,
          tasks: { permissions: ctx.permissions, viewer: ctx.viewer },
        },
        filters.archived === 'any',
        options,
      ),
    )
  }
  if (extra) conditions.push(extra(eb))
  return eb.and(conditions)
}

// ---- Сортировка и курсор --------------------------------------------------------------------

export type DealSort = ListSort<'deals'>

/** Порядок канбана: недавно пришедшие на этап сверху. */
export const DEFAULT_DEAL_SORT: DealSort = { column: 'stageChangedAt', direction: 'desc' }

/** Ключ сортировки сделок; `nullable` — значение бывает пустым, пустые — в конце. */
interface DealSortKey extends SortKey {
  nullable: boolean
}

/** Колонка сортировки: тип значения в курсоре, бывает ли пустой, и ключ для запроса. */
interface DealSortSpec {
  cast: SortCast
  nullable: boolean
  key: () => Pick<SortKey, 'order' | 'text'>
}

const timeSpec = (column: string, nullable = false): DealSortSpec => ({
  cast: 'timestamptz',
  nullable,
  key: () => timeKey(column),
})
const textSpec = (order: RawBuilder<unknown>, nullable = false): DealSortSpec => ({
  cast: 'text',
  nullable,
  key: () => ({ order, text: sql<string>`${order}` }),
})
const numberSpec = (order: RawBuilder<unknown>): DealSortSpec => ({
  cast: 'numeric',
  nullable: false,
  key: () => ({ order, text: sql<string>`${order}::text` }),
})
/** Число задач сделки строки `deal` (не в корзине) с условием `done`. */
const taskCount = (done: RawBuilder<unknown>) =>
  sql`(select count(*) from task t where t.project_id = deal.project_id and t.deal_id = deal.id
    and t.deleted_at is null and ${done})::numeric`

/**
 * Имя `name` строки `contact` для сортировки: у контакта в корзине имя с телефоном или email —
 * «Без імені», как в ответе. Иначе закрытое имя выдали бы курсор страницы и порядок строк.
 * Условие шире hasPhoneOrEmail (packages/shared): «@» с точкой дальше или столько цифр, сколько
 * нужно телефону, — имя, закрытое в ответе, закрыто и здесь. Правило сравнения pg_unicode_fast
 * (только в базе UTF-8) — чтобы `\d` при любой локали значило цифры любой письменности, как
 * `\p{Nd}` в JavaScript. Расходятся они в 10 цифрах Unicode 17 (U+11DE0–U+11DE9): Node их знает,
 * PostgreSQL 18 ещё нет, и номер из одних таких цифр в курсоре остался бы.
 *
 * shortcut: имя из корзины, где такие цифры — не телефон (дата со временем), в ответе остаётся, а
 * в порядке стоит на месте «Без імені»; переделать, если на такой порядок пожалуются.
 */
const sortableContactName = (name: RawBuilder<string>) => sql<string>`case
  when contact.deleted_at is not null and (
    ${name} ~ '@[^@]+[.]'
    or regexp_count(${name} collate pg_unicode_fast, '\\d')
      >= case when ${name} ~ '[+＋]' then 7 else 9 end
  ) then ${NAMELESS}
  else ${name}
end`

/**
 * Имена контактов для сортировки по контакту — соединением, `sort_contact` (listDealsPage): имя
 * подзапросом у каждой сделки база искала сотни тысяч раз (тикет crm-build/26).
 */
const sortContact = (ctx: DealContext) => {
  const { read } = ctx.permissions.scopes.contacts
  // В выдаче — только видимые сделки (dealsWhere).
  const scope = dealsShowTheirContacts(ctx.scope.read, read) ? 'all' : read
  return ctx.db
    .selectFrom('contact')
    .select([
      'contact.id',
      sortableContactName(
        sql`concat_ws(' ', contact.first_name, nullif(contact.last_name, ''))`,
      ).as('name'),
    ])
    .where(contactSetPredicate(scope, ctx.viewer))
    .as('sort_contact')
}

/**
 * Колонки сортировки сделок → выражения (белый список, имя из запроса в SQL не идёт). Имя
 * ответственного, организации, воронки, причины — по связанной строке; этап — по порядку
 * воронки, затем этапа в ней; статус — открыта, выиграна, проиграна; задачи — не в корзине,
 * все, а не только видимые (как метка следующей задачи); товары — строки товаров сделки.
 */
const DEAL_SORT_SPECS: Record<Exclude<SortableColumn<'deals'>, 'nextTask'>, DealSortSpec> = {
  title: textSpec(sql.ref('deal.title')),
  pipeline: textSpec(sql`(select p.name from pipeline p where p.id = deal.pipeline_id)`),
  stage: numberSpec(sql`(select p.position::numeric * 100000 + s.position from stage s
    join pipeline p on p.id = s.pipeline_id where s.id = deal.stage_id)`),
  status: numberSpec(
    sql`(case deal.status when 'open' then 0 when 'won' then 1 else 2 end)::numeric`,
  ),
  amount: numberSpec(sql.ref('deal.amount')),
  currency: textSpec(sql.ref('deal.currency')),
  owner: textSpec(sql`(select u.name from "user" u where u.id = deal.owner_id)`, true),
  // Имя основного контакта — только в охвате контактов смотрящего: иначе порядок выдал бы имя,
  // которого нет в ответе (contactName: null). Такие сделки — как пустые.
  contact: textSpec(sql.ref('sort_contact.name'), true),
  // Организация в корзине — без имени, как в ответе.
  organization: textSpec(
    sql`(select o.name from organization o
      where o.id = deal.organization_id and o.deleted_at is null)`,
    true,
  ),
  createdAt: timeSpec('deal.created_at'),
  stageChangedAt: timeSpec('deal.stage_changed_at'),
  wonAt: timeSpec('deal.won_at', true),
  lostAt: timeSpec('deal.lost_at', true),
  // Причина из справочника — по названию, свободная (тикет crm-pipedrive-look/47) — по тексту:
  // у проигранной сделки не больше одной из них (0073_lost_without_reason); без причины — null.
  lostReason: textSpec(
    sql`coalesce(
      (select r.name from lost_reason r where r.id = deal.lost_reason_id),
      deal.lost_reason_text
    )`,
    true,
  ),
  archivedAt: timeSpec('deal.archived_at', true),
  updatedAt: timeSpec('deal.updated_at'),
  // Дата без пояса — как время без пояса (полночь): курсор того же вида, что у nextTask.
  expectedCloseDate: {
    cast: 'timestamp',
    nullable: true,
    key: () => ({
      order: sql`cast(deal.expected_close_date as timestamp)`,
      text: sql<string>`to_char(deal.expected_close_date, 'YYYY-MM-DD"T"00:00:00.000000')`,
    }),
  },
  doneTaskCount: numberSpec(taskCount(sql`t.done_at is not null`)),
  openTaskCount: numberSpec(taskCount(sql`t.done_at is null`)),
  productCount: numberSpec(
    sql`(select count(*) from deal_product dp
      where dp.project_id = deal.project_id and dp.deal_id = deal.id)::numeric`,
  ),
}

/**
 * Пользовательское поле сделки: пустое значение — в конце при обоих направлениях. Общий ключ
 * (filters/custom.ts) ставит на место пустого -Infinity или '' — здесь они снова пустые.
 * Контакты и организации сортируются по общему ключу, как прежде.
 */
function customEmptyLast(key: SortKey): DealSortKey {
  const empty = key.cast === 'float8' ? sql`cast('-Infinity' as double precision)` : sql`''`
  const order = sql`nullif(${key.order}, ${empty})`
  const text = key.cast === 'float8' ? sql<string>`${order}::text` : sql<string>`${order}`
  return { order, text, cast: key.cast, nullable: true }
}

const sortName = (sort: DealSort) => `${sort.column}:${sort.direction}`
const isDefaultSort = (sort: DealSort) => sortName(sort) === sortName(DEFAULT_DEAL_SORT)
const specOf = (column: string) => DEAL_SORT_SPECS[column as keyof typeof DEAL_SORT_SPECS]

/** Тип значения в курсоре и «бывает пустым» — без запроса (разбор курсора). */
function dealSortShape(
  sort: DealSort,
  custom: readonly CatalogField[],
): Pick<DealSortKey, 'cast' | 'nullable'> {
  if (sort.column === 'nextTask') return { cast: 'timestamp', nullable: false }
  if (parseCustomRef(sort.column)) {
    return { cast: listSortKey(sort.column, {}, 'deal', custom).cast, nullable: true }
  }
  const { cast, nullable } = specOf(sort.column)
  return { cast, nullable }
}

/** Ключ сортировки: системная колонка или пользовательское поле из каталога `custom`. */
function dealSortKey(
  sort: DealSort,
  { custom = [], zones }: Pick<DealFilters, 'custom' | 'zones'>,
): DealSortKey {
  // Ключ «Наступна задача» зависит от направления: сделки без задач — в конце при обоих.
  if (sort.column === 'nextTask') {
    return { ...nextTaskSortKey(sort.direction, zones), nullable: false }
  }
  if (parseCustomRef(sort.column)) {
    return customEmptyLast(listSortKey(sort.column, {}, 'deal', custom))
  }
  const spec = specOf(sort.column)
  return { ...spec.key(), cast: spec.cast, nullable: spec.nullable }
}

/** Позиция в выдаче: значение колонки сортировки (null — пустое) и id сделки. */
export interface Cursor {
  v: string | null
  id: string
  /** Личный пояс списка, как в PagePosition; читает его pageZones. */
  z?: string
}

/** Курсор строки с пустым значением: `{ s, v: null, id }`; не тот — undefined. */
function decodeEmptyPosition(raw: string, sort: string): Cursor | undefined {
  let value: unknown
  try {
    value = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
  } catch {
    return undefined
  }
  if (typeof value !== 'object' || value === null) return undefined
  const { s, v, id } = value as Record<string, unknown>
  if (s !== sort || v !== null || typeof id !== 'string' || !UUID.test(id)) return undefined
  return { v: null, id: id.toLowerCase() }
}

/**
 * Курсор из строки запроса для сортировки `sort`; не тот формат — undefined (ответ 400, а не
 * ошибка базы). У порядка канбана курсор прежний (тикет 11): `{ t, id }` — время смены этапа
 * до микросекунд и id последней сделки. У колонок с пустыми значениями позиция бывает пустой.
 */
export function decodeCursor(
  raw: string,
  sort: DealSort = DEFAULT_DEAL_SORT,
  custom: readonly CatalogField[] = [],
): Cursor | undefined {
  if (!isDefaultSort(sort)) {
    const shape = dealSortShape(sort, custom)
    return (
      decodePageCursor(raw, sortName(sort), shape.cast) ??
      (shape.nullable ? decodeEmptyPosition(raw, sortName(sort)) : undefined)
    )
  }
  let value: unknown
  try {
    value = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
  } catch {
    return undefined
  }
  if (typeof value !== 'object' || value === null) return undefined
  const { t, id } = value as Record<string, unknown>
  if (typeof t !== 'string' || typeof id !== 'string') return undefined
  // Та же проверка, что у курсоров списка: время существует, id — uuid.
  return decodePageCursor(
    encodePageCursor(sortName(sort), { v: t, id }),
    sortName(sort),
    'timestamptz',
  )
}

function encodeCursor(sort: DealSort, position: Cursor): string {
  const { v, id, z } = position
  if (isDefaultSort(sort)) {
    return Buffer.from(JSON.stringify({ t: v, id, z })).toString('base64url')
  }
  if (v === null) {
    const empty = { s: sortName(sort), v, id, z }
    return Buffer.from(JSON.stringify(empty)).toString('base64url')
  }
  return encodePageCursor(sortName(sort), { ...position, v })
}

/**
 * «Строка после позиции» в порядке (ключ, пустые в конце; id) по `direction`: после непустого
 * значения — дальше по ключу или любое пустое; после пустого — только пустые с id дальше.
 */
function afterCursor(key: DealSortKey, direction: SortDirection, cursor: Cursor) {
  if (cursor.v === null) {
    const cmp = direction === 'desc' ? sql`<` : sql`>`
    return sql<SqlBool>`(${key.order} is null and deal.id ${cmp} cast(${cursor.id} as uuid))`
  }
  const after = afterPosition(key, direction, 'deal.id', { v: cursor.v, id: cursor.id })
  return key.nullable ? sql<SqlBool>`(${key.order} is null or ${after})` : after
}

// ---- Выдача ---------------------------------------------------------------------------------

const isoOrNull = (value: Date | string | null) =>
  value === null ? null : new Date(value).toISOString()

/** Что из полей основного контакта и организации просят колонки выдачи (тикет 16). */
interface RelatedRequest {
  contactPhone: boolean
  contactEmail: boolean
  /** Свои поля контакта из каталога (видимые роли): их коды попадают в `contactCustom`. */
  contactCustom: CatalogField[] | null
  organizationAddress: boolean
  organizationWebsite: boolean
  organizationCustom: CatalogField[] | null
}

/**
 * Колонки контакта и организации из `columns` (ключи после parseColumns, поля — с id): поле,
 * которого нет в каталоге `custom`, не отдаётся (parseColumns такую колонку не пропускает).
 */
function relatedRequest(
  columns: readonly string[],
  custom: readonly CatalogField[],
): RelatedRequest {
  const request: RelatedRequest = {
    contactPhone: false,
    contactEmail: false,
    contactCustom: null,
    organizationAddress: false,
    organizationWebsite: false,
    organizationCustom: null,
  }
  for (const column of columns) {
    const related = parseDealRelatedColumn(column)
    if (!related) continue
    if ('custom' in related) {
      const field = custom.find((f) => f.via === related.record && f.id === related.custom)
      if (!field) continue
      const key = related.record === 'contact' ? 'contactCustom' : 'organizationCustom'
      request[key] = [...(request[key] ?? []), field]
    } else if (related.record === 'contact') {
      request[related.field === 'phone' ? 'contactPhone' : 'contactEmail'] = true
    } else {
      request[related.field === 'address' ? 'organizationAddress' : 'organizationWebsite'] = true
    }
  }
  return request
}

/** Значения своих полей `fields` записи по коду: только поля, у которых значение есть. */
function pickCustom(values: CustomValues | undefined, fields: readonly CatalogField[]) {
  if (!values) return {}
  return Object.fromEntries(
    fields.flatMap((f) => (Object.hasOwn(values, f.code) ? [[f.code, values[f.code]]] : [])),
  )
}

/** Основной телефон или email контакта: основной первым, дальше по алфавиту (как в списке контактов). */
const firstOf = (table: 'contact_phone' | 'contact_email', column: 'phone' | 'email') =>
  sql<string | null>`(select x.${sql.ref(column)} from ${sql.table(table)} x
    where x.contact_id = contact.id order by x.is_primary desc, x.${sql.ref(column)} limit 1)`

/**
 * Страница сделок по `filters` после курсора `cursor`, `limit` штук, в порядке `sort` (по
 * умолчанию — канбана), с дополнительным условием `extra`.
 */
export async function listDealsPage(
  ctx: DealContext,
  filters: DealFilters,
  {
    cursor,
    limit,
    extra,
    sort = DEFAULT_DEAL_SORT,
    customCodes,
    columns = [],
    includeContact = false,
  }: {
    cursor?: Cursor
    limit: number
    extra?: DealCondition
    sort?: DealSort
    /** Отдавать в `custom` только эти коды (карточка канбана); нет — все видимые. */
    customCodes?: readonly string[]
    /**
     * Колонки списка после parseColumns (ключи пользовательских полей — с id): по колонкам
     * контакта и организации (`contact.phone`, `organization.custom.<id>`…) строки получают их
     * значения (тикет crm-pipedrive-look/16); нет — без них.
     */
    columns?: readonly string[]
    /** Отдавать `contact` — основной контакт с телефонами и email (`include=contact`). */
    includeContact?: boolean
  },
): Promise<DealsPage> {
  const key = dealSortKey(sort, filters)
  // Один момент запроса на отметку «застоялась» и метку следующей задачи.
  const now = new Date()
  let query = ctx.db
    .selectFrom('deal')
    .$if(sort.column === 'contact', (qb) =>
      qb.leftJoin(sortContact(ctx), 'sort_contact.id', 'deal.primary_contact_id'),
    )
    .select([
      'deal.id',
      'deal.title',
      'deal.pipeline_id',
      'deal.stage_id',
      'deal.amount',
      'deal.currency',
      'deal.owner_id',
      'deal.status',
      'deal.primary_contact_id',
      'deal.organization_id',
      'deal.lost_reason_id',
      'deal.lost_reason_text',
      'deal.lost_comment',
      'deal.created_at',
      'deal.won_at',
      'deal.lost_at',
      'deal.archived_at',
      'deal.custom',
      'deal.updated_at',
    ])
    .select(timeKey('deal.stage_changed_at').text.as('stage_changed_at'))
    .select(
      sql<string | null>`to_char(deal.expected_close_date, 'YYYY-MM-DD')`.as('expected_close_date'),
    )
    // То же выражение, что у фильтра «час неактивності» (filters/custom.ts).
    .select(dealRottenSinceSql(now, filters.zones.project).as('rotten_since'))
    .select(key.text.as('sort_value'))
    .where((eb) => dealsWhere(eb, ctx, filters, extra, { firstRows: true }))
    // Пустые — в конце при обоих направлениях. У непустых колонок — без NULLS LAST: порядок
    // канбана (stage_changed_at desc, id desc) идёт по индексу.
    .orderBy(
      key.nullable ? sql`${key.order} ${sql.raw(sort.direction)} nulls last` : key.order,
      key.nullable ? undefined : sort.direction,
    )
    .orderBy('deal.id', sort.direction)
    // Одна лишняя строка — узнать, есть ли следующая страница.
    .limit(limit + 1)
  if (cursor) query = query.where(afterCursor(key, sort.direction, cursor))
  const rows = await query.execute()
  const page = rows.slice(0, limit)
  const last = page.at(-1)
  const nextCursor =
    rows.length > limit && last
      ? encodeCursor(sort, { v: last.sort_value, id: last.id, ...cursorZone(filters.zones) })
      : null

  const ownerIds = [...new Set(page.flatMap((row) => (row.owner_id ? [row.owner_id] : [])))]
  const owners = new Map(
    ownerIds.length === 0
      ? []
      : (
          await ctx.db
            .selectFrom('user')
            .select(['id', 'name'])
            .where('id', 'in', ownerIds)
            .execute()
        ).map((u) => [u.id, u.name]),
  )
  // Колонки контакта и организации (тикет crm-pipedrive-look/16) — тем же запросом, что имена:
  // число запросов не растёт со страницей. Стандартные поля — только с правом смотреть записи;
  // свои поля без этого права в каталог не попадают (filters/custom.ts, relatedRecordVisible).
  const want = relatedRequest(columns, filters.custom ?? [])
  const contactDetails =
    (want.contactPhone || want.contactEmail || want.contactCustom !== null) &&
    can(ctx.permissions, 'contacts', 'view')
  const organizationDetails =
    (want.organizationAddress || want.organizationWebsite || want.organizationCustom !== null) &&
    can(ctx.permissions, 'organizations', 'view')
  // Имя контакта — только если пользователь видит сам контакт (охват контактов бывает уже).
  const contactIds = [...new Set(page.flatMap((row) => row.primary_contact_id ?? []))]
  const contacts = new Map(
    contactIds.length === 0
      ? []
      : (
          await ctx.db
            .selectFrom('contact')
            .select(['contact.id', 'contact.first_name', 'contact.last_name', 'contact.deleted_at'])
            .$if(contactDetails, (qb) =>
              qb.select([
                'contact.custom',
                firstOf('contact_phone', 'phone').as('phone'),
                firstOf('contact_email', 'email').as('email'),
              ]),
            )
            .where('contact.id', 'in', contactIds)
            .where((eb) =>
              contactScopePredicate(eb, ctx.permissions.scopes.contacts.read, ctx.viewer),
            )
            .execute()
        ).map((row) => {
          const contact = {
            // Телефон или email вместо имени закрыты у контакта в корзине, как и сами колонки;
            // то же правило у сортировки (sortableContactName).
            name: shownName(row),
            phone: row.phone ?? null,
            email: row.email ?? null,
            custom: row.custom,
            inTrash: row.deleted_at !== null,
          }
          return [row.id, contact]
        }),
  )
  // Свои поля контакта в корзине — без типов «телефон» и «email».
  const trashedCustom = want.contactCustom?.filter((f) => f.type !== 'phone' && f.type !== 'email')
  // include=contact: право — до запроса телефонов, охват — уже в `contacts`; контакт в корзине
  // не отдаётся, как в его карточке (сделку на нём может оставить перенос из Pipedrive).
  const keys =
    includeContact && can(ctx.permissions, 'contacts', 'view')
      ? await keysOfContacts(
          ctx.db,
          [...contacts].flatMap(([id, contact]) => (contact.inTrash ? [] : [id])),
        )
      : new Map<string, ContactKeyRows>()
  const contactOf = (id: string | null): DealContact | null => {
    if (id === null) return null
    const contact = contacts.get(id)
    const found = keys.get(id)
    return contact && found ? { id, name: contact.name, ...found } : null
  }
  // Организации охвата нет; организация в корзине — без имени, как удалённая.
  const organizationIds = [
    ...new Set(page.flatMap((row) => (row.organization_id ? [row.organization_id] : []))),
  ]
  const organizations = new Map(
    organizationIds.length === 0
      ? []
      : (
          await ctx.db
            .selectFrom('organization')
            .select(['id', 'name'])
            .$if(organizationDetails, (qb) => qb.select(['address', 'website', 'custom']))
            .where('id', 'in', organizationIds)
            .where('deleted_at', 'is', null)
            .execute()
        ).map((row) => [row.id, row]),
  )
  /** Свойства колонок контакта и организации строки — только запрошенные. */
  const relatedOf = (contactId: string | null, organizationId: string | null) => {
    const contact = contactDetails && contactId ? contacts.get(contactId) : undefined
    const organization =
      organizationDetails && organizationId !== null ? organizations.get(organizationId) : undefined
    // Телефон и email контакта в корзине закрыты, как в `contact` (include=contact).
    const keysOf = contact?.inTrash ? undefined : contact
    return {
      ...(want.contactPhone ? { contactPhone: keysOf?.phone ?? null } : {}),
      ...(want.contactEmail ? { contactEmail: keysOf?.email ?? null } : {}),
      ...(want.contactCustom
        ? {
            contactCustom: pickCustom(
              contact?.custom,
              (contact?.inTrash ? trashedCustom : want.contactCustom) ?? [],
            ),
          }
        : {}),
      ...(want.organizationAddress ? { organizationAddress: organization?.address ?? null } : {}),
      ...(want.organizationWebsite ? { organizationWebsite: organization?.website ?? null } : {}),
      ...(want.organizationCustom
        ? { organizationCustom: pickCustom(organization?.custom, want.organizationCustom) }
        : {}),
    }
  }
  // Метка следующей задачи — на момент запроса, по дню смотрящего (deals/next-task.ts).
  const nextTasks = await loadNextTasks(
    ctx,
    page.map((row) => ({ id: row.id, status: row.status as DealStatus })),
    now,
    filters.zones,
  )
  const labels = await dealLabelIds(
    ctx.db,
    page.map((row) => row.id),
  )
  const pipedrive = await pipedriveIds(
    ctx.db,
    'deal',
    page.map((row) => row.id),
  )
  // Товары и последняя заявка (тикет crm-filters/43) — по запросу на страницу и только с колонкой.
  const dealIds = page.map((row) => row.id)
  const products = columns.includes('products') ? await dealProductSummaries(ctx, dealIds) : null
  const registrationFields = registrationFieldsOf(columns)
  const registrations =
    registrationFields.length > 0 ? await lastRegistrations(ctx, dealIds, registrationFields) : null
  const only = customCodes === undefined ? undefined : new Set(customCodes)
  const custom = await visibleCustom(
    ctx,
    'deal',
    page.map((row) =>
      only === undefined
        ? row.custom
        : Object.fromEntries(Object.entries(row.custom).filter(([code]) => only.has(code))),
    ),
  )

  return {
    data: page.map((row, index) => ({
      id: row.id,
      title: row.title,
      pipelineId: row.pipeline_id,
      stageId: row.stage_id,
      amount: Number(row.amount),
      currency: row.currency,
      ownerId: row.owner_id,
      ownerName: row.owner_id === null ? null : (owners.get(row.owner_id) ?? null),
      status: row.status as DealStatus,
      primaryContactId: row.primary_contact_id,
      contactName: contacts.get(row.primary_contact_id ?? '')?.name ?? null,
      stageChangedAt: row.stage_changed_at,
      organizationId: row.organization_id,
      organizationName:
        row.organization_id === null
          ? null
          : (organizations.get(row.organization_id)?.name ?? null),
      lostReasonId: row.lost_reason_id,
      lostReasonText: row.lost_reason_text,
      lostComment: row.lost_comment,
      createdAt: new Date(row.created_at).toISOString(),
      wonAt: isoOrNull(row.won_at),
      lostAt: isoOrNull(row.lost_at),
      archivedAt: isoOrNull(row.archived_at),
      expectedCloseDate: row.expected_close_date,
      custom: custom[index] ?? {},
      nextTask: nextTasks.get(row.id) ?? null,
      updatedAt: new Date(row.updated_at).toISOString(),
      rottenSince: isoOrNull(row.rotten_since as Date | string | null),
      labelIds: labels.get(row.id) ?? [],
      pipedriveId: pipedrive.get(row.id) ?? null,
      ...relatedOf(row.primary_contact_id, row.organization_id),
      ...(products ? { productSummary: products.get(row.id) ?? { names: [], lines: 0 } } : {}),
      ...(registrations ? { lastRegistration: registrations.get(row.id) ?? null } : {}),
      ...(includeContact ? { contact: contactOf(row.primary_contact_id) } : {}),
    })),
    next_cursor: nextCursor,
  }
}

/** Запрос выдачи: фильтры, сортировка, курсор и размер страницы из параметров. */
export interface DealsQuery {
  filters: DealFilters
  sort: DealSort
  cursor?: Cursor
  limit: number
  /**
   * `columns=` выдачи (тикет crm-pipedrive-look/16): колонки списка по parseColumns; нет
   * параметра — нет. Выдача берёт из них колонки контакта и организации.
   */
  columns?: string[]
}

/** Параметры выдачи `GET /v1/deals` (их же читают счётчик и выгрузка). */
export async function readDealsQuery(c: Ctx, ctx: DealContext): Promise<Result<DealsQuery>> {
  const filters = await readFilters(c, ctx)
  if (!filters.ok) return filters
  const custom = filters.value.custom ?? []
  const limit = readLimit(c.req.query('limit'))
  if (limit === undefined) return invalid('limit')
  const rawSort = c.req.query('sort')
  const sort = rawSort === undefined ? DEFAULT_DEAL_SORT : parseSort('deals', rawSort, custom)
  if (!sort) {
    const unknown = rawSort === undefined ? null : unknownCustomSort(rawSort, custom)
    return unknown === null ? invalid('sort') : unknownField(unknown)
  }
  const rawCursor = c.req.query('cursor')
  const cursor = rawCursor === undefined ? undefined : decodeCursor(rawCursor, sort, custom)
  if (rawCursor !== undefined && cursor === undefined) return invalid('cursor')
  // Список дочитывается в поясе первой страницы (time-zone/zones.ts).
  const zones = await pageZones(ctx.db, filters.value.zones, rawCursor)
  if (!zones) return invalid('cursor')
  // Колонки списка (тикет crm-pipedrive-look/16): по ним выдача отдаёт поля контакта и
  // организации. Поле, которого роль не видит, — 422, как в условии и сортировке.
  const rawColumns = c.req.query('columns')
  let columns: string[] | undefined
  if (rawColumns !== undefined) {
    const chosen = parseColumns(
      'deals',
      rawColumns.split(',').filter((column) => column !== ''),
      custom,
    )
    if (!chosen.ok) {
      return chosen.unknownCustomField === undefined
        ? invalid('columns', unknownColumnText(chosen))
        : unknownField(chosen.unknownCustomField)
    }
    columns = chosen.columns
  }
  return ok({
    filters: { ...filters.value, zones },
    sort,
    limit,
    ...(cursor ? { cursor } : {}),
    ...(columns ? { columns } : {}),
  })
}

/** Ответ списка с `filter_id`: сколько условий сохранённого фильтра не применено. */
export type WithUnavailable<T> = T & { unavailableConditions?: number }

/** `GET /v1/deals`; `view=kanban` — `custom` только с полями карточки канбана воронки. */
export async function listDeals(
  c: Ctx,
  ctx: DealContext,
): Promise<Result<WithUnavailable<DealsPage>>> {
  const query = await readDealsQuery(c, ctx)
  if (!query.ok) return query
  const { filters, ...page } = query.value
  const include = c.req.query('include')
  if (include !== undefined && !DEAL_INCLUDES.some((value) => value === include)) {
    return invalid('include')
  }
  const view = c.req.query('view')
  if (view === undefined) {
    const includeContact = include === 'contact'
    return ok(
      withUnavailable(await listDealsPage(ctx, filters, { ...page, includeContact }), filters),
    )
  }
  if (view !== 'kanban' || filters.pipelineId === undefined) return invalid('view')
  const card = await loadCardFields(ctx.db, filters.pipelineId)
  const customCodes = card.map((f) => f.code)
  return ok(withUnavailable(await listDealsPage(ctx, filters, { ...page, customCodes }), filters))
}

/** `GET /v1/deals/count`: число сделок выдачи (countRows: точно, а если долго — «не меньше 10 000»). */
export async function countDeals(
  c: Ctx,
  ctx: DealContext,
): Promise<Result<WithUnavailable<ListCount>>> {
  const filters = await readFilters(c, ctx)
  if (!filters.ok) return filters
  const query = ctx.db
    .selectFrom('deal')
    .select('deal.id')
    .where((eb) => dealsWhere(eb, ctx, filters.value, undefined))
  return ok(withUnavailable(await countRows(ctx.db, query), filters.value))
}

// ---- Агрегаты -------------------------------------------------------------------------------

/**
 * «Сегодня» проекта — дата в его часовом поясе (`project.timezone`). Считает обработчик
 * маршрута и передаёт параметром в итоги: `current_date` базы не используется.
 */
export async function projectToday(ctx: Pick<DealContext, 'db' | 'projectId'>): Promise<IsoDate> {
  return todayIn(await projectTimezone(ctx.db, ctx.projectId))
}

/** Курсы НБУ для итога в гривнах: по валютам, у которых курс есть, и общая дата. */
interface UahRates {
  known: ReadonlyMap<CurrencyCode, RateOnDate>
  rateDate: IsoDate
}

/**
 * Курсы EUR, USD и валют с деньгами из `sums` (суммы посчитанных сделок) на `today` (ratesOn: последний
 * курс не позже даты). Нет EUR или USD — null: итог в гривнах не считается, даже если других валют нет.
 * Даты курсов разошлись (НБУ не дал одну валюту) — `rateDate` самая ранняя; валюта, где одни нули,
 * итога не меняет и дату не сдвигает.
 */
async function uahRates(
  ctx: Pick<DealContext, 'db'>,
  sums: readonly { currency: CurrencyCode; sum: string }[],
  today: IsoDate,
): Promise<UahRates | null> {
  const paid = sums.filter(({ sum }) => Number(sum) !== 0).map(({ currency }) => currency)
  const known = await ratesOn(ctx.db, [...RATE_CURRENCIES, 'UAH', ...paid], today)
  if (!RATE_CURRENCIES.every((currency) => known.has(currency))) return null
  // У UAH дата — сам `today`, позже неё курсов не бывает: на раннюю дату она не влияет.
  const rateDate = [...known.values()].reduce(
    (first, rate) => (rate.rateDate < first ? rate.rateDate : first),
    today,
  )
  return { known, rateDate }
}

/** Десятичная строка базы («1250.10», «-3.5») — целое в единицах 10^-scale. */
function scaled(value: string, scale: number): bigint {
  const negative = value.startsWith('-')
  const [whole = '0', fraction = ''] = (negative ? value.slice(1) : value).split('.')
  const units = BigInt(whole + fraction.padEnd(scale, '0').slice(0, scale))
  return negative ? -units : units
}

/**
 * Итог в гривнах: Σ сумма валюты × курс, округление до копеек один раз в конце (половина
 * копейки — от нуля). Целые числа: копейки × миллионные доли курса (numeric(18,6)), без ошибок
 * двоичных дробей. `sums` — суммы по валютам строками базы.
 *
 * Сумма в валюте без курса в итог не входит и идёт в `unrated`: неполный итог без неё выглядел бы как
 * полный (тикет crm-build/40). Сделки на ноль отмечать незачем — итога они не меняют. Денег в валютах
 * с курсом нет, а без курса есть — нет и `totalUah`: «0 ₴» был бы неправдой.
 */
function uahTotal(
  sums: readonly (readonly [CurrencyCode, string])[],
  { known }: UahRates,
): UahTotal {
  const MICRO = 1_000_000n
  let total = 0n
  const unrated: CurrencySums = {}
  for (const [currency, sum] of sums) {
    const amount = scaled(sum, 2)
    const rate = known.get(currency)?.rate
    if (rate !== undefined) total += amount * BigInt(Math.round(rate * 1e6))
    else if (amount !== 0n) unrated[currency] = Number(sum)
  }
  const partial = Object.keys(unrated).length > 0
  if (partial && total === 0n) return { unrated }
  const half = total < 0n ? -MICRO / 2n : MICRO / 2n
  const totalUah = Number((total + half) / MICRO) / 100
  return { totalUah, ...(partial ? { unrated } : {}) }
}

/**
 * Число и суммы по валютам по этапам воронки `pipelineId` для `filters` и `extra`; итог этапа в
 * гривнах — по курсу НБУ на `today`.
 */
export async function pipelineAggregates(
  ctx: DealContext,
  filters: DealFilters,
  today: IsoDate,
  extra?: DealCondition,
): Promise<PipelineAggregates> {
  // Суммы — в базе (numeric): без ошибок округления дробей двоичных чисел.
  const rows = await ctx.db
    .selectFrom('deal')
    .select(['deal.stage_id', 'deal.currency'])
    .select(sql<string>`count(*)`.as('count'))
    .select(sql<string>`sum(deal.amount)`.as('sum'))
    .where((eb) => dealsWhere(eb, ctx, filters, extra))
    .groupBy(['deal.stage_id', 'deal.currency'])
    .orderBy('deal.stage_id')
    .orderBy('deal.currency')
    .execute()
  const rates = await uahRates(ctx, rows, today)
  const stages = new Map<string, StageAggregate>()
  const exact = new Map<string, [CurrencyCode, string][]>()
  for (const row of rows) {
    const { currency } = row
    const stage = stages.get(row.stage_id) ?? { stageId: row.stage_id, count: 0, sums: {} }
    stage.count += Number(row.count)
    stage.sums[currency] = Number(row.sum)
    stages.set(row.stage_id, stage)
    exact.set(row.stage_id, [...(exact.get(row.stage_id) ?? []), [currency, row.sum]])
  }
  if (rates) {
    for (const stage of stages.values()) {
      Object.assign(stage, uahTotal(exact.get(stage.stageId) ?? [], rates))
    }
  }
  return { stages: [...stages.values()], rateDate: rates?.rateDate ?? null }
}

/**
 * `GET /v1/pipelines/:id/aggregates`: воронка проекта (иначе 404) и фильтры запроса; `today` —
 * «сегодня» проекта (projectToday).
 */
export async function dealAggregates(
  c: Ctx,
  ctx: DealContext,
  pipelineId: string,
  today: IsoDate,
): Promise<Result<WithUnavailable<PipelineAggregates>>> {
  const pipeline = await findPipeline(ctx.db, ctx.viewer.pipelines, pipelineId)
  if (!pipeline) return refuse(404, 'PIPELINE_NOT_FOUND')
  const filters = await readFilters(c, ctx)
  if (!filters.ok) return filters
  const aggregates = await pipelineAggregates(
    ctx,
    { ...filters.value, pipelineId: pipeline.id },
    today,
  )
  return ok(withUnavailable(aggregates, filters.value))
}

/**
 * `GET /v1/deals/totals`: итог списка по фильтрам и охвату выдачи `GET /v1/deals` — число, суммы
 * по валютам и итог в гривнах по курсу НБУ на `today` (projectToday).
 */
export async function dealTotals(
  c: Ctx,
  ctx: DealContext,
  today: IsoDate,
): Promise<Result<WithUnavailable<DealTotals>>> {
  const filters = await readFilters(c, ctx)
  if (!filters.ok) return filters
  // Тот же расчёт, что у колонки канбана: суммы по валютам в базе, курс — один на все сделки.
  const rows = await ctx.db
    .selectFrom('deal')
    .select('deal.currency')
    .select(sql<string>`count(*)`.as('count'))
    .select(sql<string>`sum(deal.amount)`.as('sum'))
    .where((eb) => dealsWhere(eb, ctx, filters.value, undefined))
    .groupBy('deal.currency')
    .orderBy('deal.currency')
    .execute()
  const rates = await uahRates(ctx, rows, today)
  const totals: DealTotals = { count: 0, sums: {}, rateDate: rates?.rateDate ?? null }
  for (const row of rows) {
    totals.count += Number(row.count)
    totals.sums[row.currency] = Number(row.sum)
  }
  if (rates) {
    const total = uahTotal(
      rows.map((row) => [row.currency, row.sum] as const),
      rates,
    )
    Object.assign(totals, total)
  }
  return ok(withUnavailable(totals, filters.value))
}

// ---- Ответственные --------------------------------------------------------------------------

/**
 * `GET /v1/deals/owners`: действующие участники проекта по имени. `filter` (без параметра) — чьи
 * сделки пользователь видит по охвату (свои — только он сам, команда — его команда, все — все).
 * `write` — кому он может передать **свою** сделку: всем (deals.ts, resolveOwner; тикет
 * crm-pipedrive-look/78); без права «сделки: изменять» — никому. `withDisabled` — вместе с
 * отключёнными, за которыми ещё есть записи (тикет crm-build/28): их выбирают в фильтрах.
 */
export async function dealOwners(
  ctx: DealContext,
  mode: 'filter' | 'write' = 'filter',
  withDisabled = false,
): Promise<DealOwner[]> {
  if (mode === 'write' && !can(ctx.permissions, 'deals', 'edit')) return []
  let query = ctx.db
    .selectFrom('project_member as m')
    .innerJoin('user as u', 'u.id', 'm.user_id')
    .select(['u.id', 'u.name', sql<boolean>`m.disabled_at is not null`.as('disabled')])
    .where(listedOwner(withDisabled && mode === 'filter', ctx.viewer.pipelines))
  if (mode === 'filter') {
    query = query.where(ownerInScope(sql.ref('m.user_id'), ctx.scope.read, ctx.viewer))
  }
  const rows = await query.orderBy('u.name').orderBy('u.id').execute()
  return rows.map(({ id, name, disabled }) => ({ id, name, ...(disabled ? { disabled } : {}) }))
}
