import type { Database } from '@alpi/db'
import {
  type DiscountType,
  lineTotal,
  type PipelineAccess,
  type ResourceScope,
  type RolePermissions,
  type Scope,
  sumLineTotals,
  type TaxMethod,
} from '@alpi/shared'
import { type Kysely, type Selectable, sql } from 'kysely'
import { requestAuthor } from '../api-keys/actor.ts'
import { type ChangeAuthor, diffFields, type FieldChange } from '../change-log/record.ts'
import { type ContactsErrorCode, pipedriveIds } from '../contacts/contacts.ts'
import { type Ctx, type Outcome, ok, refuse } from '../contacts/http.ts'
import type { FieldViewer } from '../fields/access.ts'
import { type CustomValues, visibleCustom } from '../fields/values.ts'
import type { MemberAccess } from '../roles/access.ts'
import { inSavepoint, sqlState } from '../roles/roles.ts'
import { requestViewer, type Viewer } from '../roles/scope.ts'
import { dealAllowed, dealColumns, dealInScope, pipelineInAccess } from './scope.ts'

// Сделки в базе (тикет crm-deals/05): чтение строки в охвате, ответ API, запись с переводом
// отказов базы в ответы 409/422. Маршруты и правила действий — deals.ts.

export const DEAL_STATUSES = ['open', 'won', 'lost'] as const
export type DealStatus = (typeof DEAL_STATUSES)[number]

export const DEAL_CURRENCIES = ['EUR', 'UAH', 'USD'] as const
export type DealCurrency = (typeof DEAL_CURRENCIES)[number]

/** Валюта новой сделки, если не указана (как в Pipedrive; решено без владельца — подтвердить). */
export const DEFAULT_CURRENCY: DealCurrency = 'EUR'

/** Роль участника сделки. */
export const MAX_ROLE_LENGTH = 100
export const MAX_TITLE_LENGTH = 200
/**
 * Наибольшая длина причины проигрыша свободным вводом и комментария к проигрышу — после обрезки
 * пробелов по краям (migrations/0048_deal_lost_comment.ts). Одни для разбора тела (deals.ts) и
 * схемы OpenAPI (openapi.ts): иначе ключ API и сессия разошлись бы.
 */
export const MAX_LOST_REASON_TEXT_LENGTH = 200
export const MAX_LOST_COMMENT_LENGTH = 2000
/** numeric(14, 2): до триллиона без копейки. */
export const MAX_AMOUNT = 999_999_999_999.99
/** Ожидаемая дата закрытия: YYYY-MM-DD (существующий день проверяет разбор тела). */
export const DATE = /^\d{4}-\d{2}-\d{2}$/

export type DealsErrorCode =
  | 'PERMISSION_DENIED'
  /** Тело запроса не той формы: `details.path` — какое поле. */
  | 'INVALID_DEAL'
  | 'DEAL_NOT_FOUND'
  /**
   * Сделка слита с другой и скрыта (тикет crm-intake/02): `details.merged_into_id` — последняя
   * оставшаяся в цепочке слияний, `merge_id` и `undo_until` — слияние, которое её скрыло.
   */
  | 'DEAL_MERGED'
  | 'PIPELINE_NOT_FOUND'
  /** В архивную воронку новые сделки не ставятся. */
  | 'PIPELINE_ARCHIVED'
  | 'PIPELINE_HAS_NO_STAGES'
  /** В проекте нет воронки допродаж, а другая не выбрана. */
  | 'UPSELL_PIPELINE_MISSING'
  | 'STAGE_NOT_FOUND'
  /** Этап сделки удалён: открытой на нём она быть не может — сначала сменить этап. */
  | 'STAGE_DELETED'
  | 'CONTACT_NOT_FOUND'
  /** Основной контакт сделки в корзине: сделку не восстановить, пока его не восстановят. */
  | 'CONTACT_IN_TRASH'
  | 'ORGANIZATION_NOT_FOUND'
  /** Ответственный — не действующий участник проекта. */
  | 'OWNER_NOT_MEMBER'
  /** Проигрыш без причины в проекте, который её требует (тикет crm-deals/25). */
  | 'LOST_REASON_REQUIRED'
  /** Проигрыш: прислана и причина из справочника, и свободная причина — нужна одна. */
  | 'LOST_REASON_CONFLICT'
  | 'LOST_REASON_NOT_FOUND'
  | 'LOST_REASON_ARCHIVED'
  /** «Взять в работу»: у сделки уже есть ответственный. */
  | 'DEAL_ALREADY_TAKEN'
  | 'NOT_IN_TRASH'
  | 'PARTICIPANT_EXISTS'
  | 'PARTICIPANT_NOT_FOUND'
  /** Основной контакт не может быть ещё и участником той же сделки. */
  | 'CONTACT_IS_PRIMARY'
  | 'CONTACT_IS_PARTICIPANT'
  /** Товара нет в каталоге проекта. */
  | 'PRODUCT_NOT_FOUND'
  /** Архивный товар в новую строку не ставится; старые строки с ним остаются. */
  | 'PRODUCT_ARCHIVED'
  /** У товара нет цены в валюте сделки, а цена за единицу не введена. */
  | 'PRICE_REQUIRED'
  | 'LINE_NOT_FOUND'
  /** «Підставити»: строк товаров нет — сумму сделки нечем заменить. */
  | 'DEAL_HAS_NO_PRODUCTS'
  /** «Підставити»: сумма строк больше наибольшей суммы сделки. */
  | 'PRODUCTS_TOTAL_TOO_LARGE'
  /** «Підставити»: сумма строк меньше нуля — перенос снизил цену под скидкой суммой. */
  | 'PRODUCTS_TOTAL_NEGATIVE'
  /** Скидка суммой больше суммы строки. */
  | 'DISCOUNT_TOO_LARGE'
  /**
   * Создание, смена этапа, перенос или выигрыш: не заполнены поля, которых требует этап
   * (deals/stage-requirements.ts); `details` — RequiredFieldsMissing (packages/shared): коды и
   * названия видимых роли полей и число скрытых. Сделка остаётся на месте.
   */
  | 'STAGE_REQUIREMENTS_MISSING'
  /**
   * Записи всё время меняет кто-то ещё: попытки кончились, не изменилось ничего, запрос можно
   * повторить (http/busy-retry.ts).
   */
  | 'RECORDS_BUSY'
  /** Метки нет в справочнике проекта (тикет crm-pipedrive-look/42): чужая, удалённая, не uuid. */
  | 'LABEL_NOT_FOUND'
  /** У сделки уже MAX_LABELS_PER_DEAL меток (@alpi/shared): новая не ставится. */
  | 'DEAL_LABEL_LIMIT_REACHED'
  /** Дата создания, выигрыша или проигрыша позже «сейчас» (deals/dates.ts); `details.path` — поле. */
  | 'DEAL_DATE_IN_FUTURE'
  /** Дата выигрыша — не у выигранной сделки, дата проигрыша — не у проигранной. */
  | 'DEAL_DATE_STATUS_MISMATCH'

export type Result<T> = Outcome<T, DealsErrorCode | ContactsErrorCode>

/** Запрос в контексте проекта: кто действует, его права, охват и транзакция. */
export interface DealContext extends ChangeAuthor {
  /** null — запрос по ключу API (тогда заполнен `actorApiKeyId`). */
  actorId: string | null
  permissions: RolePermissions
  /** Охват сделок. */
  scope: ResourceScope
  viewer: Viewer
}

export async function dealContext(c: Ctx): Promise<DealContext> {
  const db = c.get('db')
  const actor = c.get('actor')
  const { permissions } = c.get('access')
  return {
    db,
    projectId: c.get('projectId'),
    ...requestAuthor(actor),
    permissions,
    scope: permissions.scopes.deals,
    viewer: await requestViewer(db, actor, permissions.pipelines),
  }
}

/** Контекст функций сделок от имени пользователя вне запроса: порция массовой операции, её отмена. */
export function dealContextOf(
  db: Kysely<Database>,
  who: { projectId: string; actorId: string; access: MemberAccess; viewer: Viewer },
): DealContext {
  const { permissions } = who.access
  return {
    db,
    projectId: who.projectId,
    actorId: who.actorId,
    permissions,
    scope: permissions.scopes.deals,
    viewer: who.viewer,
  }
}

/** Участник сделки в ответах API. */
export interface DealParticipantView {
  contactId: string
  role: string | null
}

/** Строка товара в сделке в ответах API; цены — в валюте сделки. */
export interface DealProductView {
  id: string
  productId: string
  /** Название товара в каталоге сейчас. */
  name: string
  quantity: number
  unitPrice: number
  /** Процент или сумма в валюте сделки — `discountType`; 0 — без скидки. */
  discount: number
  discountType: DiscountType
  /** Ставка налога в процентах; прибавляется к сумме только при `taxMethod` `exclusive`. */
  tax: number
  taxMethod: TaxMethod
  comment: string | null
  /** Сумма строки: со скидкой и налогом «сверху» (`lineTotal`, packages/shared). */
  total: number
  /** Когда строку добавили; у брони — дата брони (тикет crm-integrations-api/02). */
  createdAt: string
}

/** Сделка в ответах API. */
export interface DealView {
  id: string
  title: string
  pipelineId: string
  stageId: string
  status: DealStatus
  lostReasonId: string | null
  /**
   * Причина проигрыша свободным вводом («Інша причина: …»); у проигранной сделки не больше
   * одного из `lostReasonId` и `lostReasonText` (тикет crm-pipedrive-look/23), оба null — причина
   * не указана (тикет crm-deals/25).
   */
  lostReasonText: string | null
  /** Комментарий к проигрышу; у открытой и выигранной — null. */
  lostComment: string | null
  /** Сумма с копейками; не меньше нуля. */
  amount: number
  currency: DealCurrency
  /** Ответственный (`user.id`); null — сделка в общей очереди. */
  ownerId: string | null
  /** Основной контакт; null — сделка без контакта (тикет crm-deals/20). */
  primaryContactId: string | null
  organizationId: string | null
  wonAt: string | null
  lostAt: string | null
  stageChangedAt: string
  /** YYYY-MM-DD. */
  expectedCloseDate: string | null
  /** Отметка архива; null — не в архиве. */
  archivedAt: string | null
  /** В корзине с этого времени; в обычных ответах всегда null. */
  deletedAt: string | null
  createdBy: string | null
  createdAt: string
  updatedAt: string
  /** Участники, кроме основного контакта, в порядке добавления. */
  participants: DealParticipantView[]
  /** Строки товаров в порядке добавления; сумму сделки не меняют (ответ владельца 13.0.4). */
  products: DealProductView[]
  /** «Сума по товарах» — сумма строк в валюте сделки; 0 — строк нет. */
  productsTotal: number
  /** Значения пользовательских полей по коду (fields/values.ts). */
  custom: CustomValues
  /**
   * Метки сделки (тикет crm-pipedrive-look/42): id меток в порядке справочника
   * (`deal_label.position`); пусто — меток нет.
   */
  labelIds: string[]
  /**
   * id сделки в Pipedrive — внешняя ссылка проекта (тикет crm-pipedrive-sync/03,
   * contacts/contacts.ts, pipedriveIds); null — ссылки нет.
   */
  pipedriveId: number | null
}

/** Поля, изменения которых пишутся в историю сделки (change_log). */
export const LOGGED_FIELDS = [
  'title',
  'pipelineId',
  'stageId',
  'status',
  'lostReasonId',
  'lostReasonText',
  'lostComment',
  'amount',
  'currency',
  'ownerId',
  'primaryContactId',
  'organizationId',
  'wonAt',
  'lostAt',
  'createdAt',
  'expectedCloseDate',
  'archivedAt',
  'deletedAt',
  'participants',
] as const satisfies readonly (keyof DealView)[]

/** Строка сделки: дата закрытия — текстом, чтобы драйвер не сдвинул её часовым поясом. */
function selectDeals(db: Kysely<Database>) {
  return db
    .selectFrom('deal')
    .select([
      'id',
      'title',
      'pipeline_id',
      'stage_id',
      'status',
      'lost_reason_id',
      'lost_reason_text',
      'lost_comment',
      'amount',
      'amount_entered',
      'currency',
      'owner_id',
      'primary_contact_id',
      'organization_id',
      'won_at',
      'lost_at',
      'stage_changed_at',
      'archived_at',
      'created_by',
      'created_at',
      'updated_at',
      'deleted_at',
      'custom',
      'merged_into_id',
    ])
    .select(
      sql<string | null>`to_char(expected_close_date, 'YYYY-MM-DD')`.as('expected_close_date'),
    )
}

export type DealRow = Awaited<ReturnType<ReturnType<typeof selectDeals>['executeTakeFirstOrThrow']>>

/**
 * Сделка `id` в охвате `scope` (в корзине или нет; слитая — нет); `lock` — заблокировать строку.
 * Блокировка ждёт одновременное слияние (оно блокирует обе сделки) и после него перечитывает
 * условие: сделку, которую только что слили, действие не найдёт — ничего не добавится к скрытой.
 */
export function findDeal(ctx: DealContext, id: string, scope: Scope, lock = false) {
  const query = selectDeals(ctx.db)
    .where('id', '=', id)
    .where('merged_into_id', 'is', null)
    .where(dealInScope(dealColumns(), scope, ctx.viewer))
  return (lock ? query.forUpdate() : query).executeTakeFirst()
}

/**
 * Строка с одним из id `ids` — массивом, одним параметром: в запросе их не больше 65 535, а
 * просроченных сделок у ночной очистки корзины бывает больше (тикет crm-build/26).
 */
const anyId = (ids: readonly string[]) => sql<boolean>`id = any(${[...ids]}::uuid[])`

/**
 * Сделки `ids` под блокировкой до конца транзакции, в одном порядке (по id): одновременные
 * слияния и откаты не сцепятся. Без охвата, в том числе слитые и в корзине: проверяет вызывающий.
 *
 * Порядок блокировок (тикет crm-intake/12) — контакт, потом сделка: сначала FOR SHARE основных
 * контактов этих сделок (lockDealContacts), потом сделки. Слияние и откат контактов держат
 * контакты FOR UPDATE и потом пишут в их сделки — путь «сделка, потом контакт» сцепился бы с
 * ними (40P01).
 */
export async function lockDeals(db: Kysely<Database>, ids: readonly string[]): Promise<DealRow[]> {
  if (ids.length === 0) return []
  const shared = new Set(await lockDealContacts(db, ids))
  const rows = await selectDeals(db)
    .where(anyId(ids))
    .orderBy('id')
    .forUpdate()
    .execute()
  // Основной контакт сменился, пока ждали контакты (сделки перенесло слияние контактов): его
  // блокировка — уже после сделки. shortcut: порядок здесь не соблюдён. Взаимоблокировку с ещё
  // одним слиянием этого контакта слияние и откат превращают в 409 MERGE_RETRY
  // (merge/store.ts, deadlockRefusal); окончательное удаление сделки (deals/deals.ts, purgeDeal)
  // и фоновая очистка корзины (trash/purgers.ts) не обёрнуты — там это 500 или повтор задачи.
  // Переделать, если такие отказы станут заметны в журнале.
  await shareContacts(
    db,
    rows.flatMap((row) => row.primary_contact_id ?? []).filter((id) => !shared.has(id)),
  )
  return rows
}

/**
 * Сделки `ids` и все слитые в них (по цепочке) — одним списком (lockDeals): окончательное
 * удаление стирает цепочку вместе со строками её слияний (purge_from_trash), и блокировки в том
 * же порядке, что у слияния и отката, не сцепятся с ними (тикет crm-intake/12).
 */
export async function lockDealChains(db: Kysely<Database>, ids: readonly string[]) {
  const { rows } = await sql<{ id: string }>`
    with recursive chain(id) as (
      select d.id from deal d where d.id = any(${[...ids]}::uuid[])
      union
      select d.id from deal d join chain on d.merged_into_id = chain.id
    )
    select id from chain
  `.execute(db)
  return lockDeals(
    db,
    rows.map((row) => row.id),
  )
}

/**
 * Блокирует FOR SHARE контакты `ids` в одном порядке (по id), без проверок: перед блокировкой
 * сделки, к которой их привязывают (тикет crm-intake/12, порядок «контакт, потом сделка»).
 * Строку с проверками читает вызывающий; эта блокировка — та же, его FOR SHARE пройдёт сразу.
 */
export async function shareContacts(db: Kysely<Database>, ids: readonly string[]): Promise<void> {
  const unique = [...new Set(ids)]
  if (unique.length === 0) return
  await db
    .selectFrom('contact')
    .select('id')
    .where(anyId(unique))
    .orderBy('id')
    .forShare()
    .execute()
}

/**
 * Блокирует FOR SHARE основные контакты сделок `ids` (их читают без блокировки) — до
 * блокировки самих сделок. Возвращает id заблокированных контактов: после блокировки сделки
 * вызывающий сверяет её основной контакт.
 */
export async function lockDealContacts(
  db: Kysely<Database>,
  ids: readonly string[],
): Promise<string[]> {
  if (ids.length === 0) return []
  const rows = await db
    .selectFrom('deal')
    .select('primary_contact_id')
    .where(anyId(ids))
    .execute()
  const contactIds = [...new Set(rows.flatMap((row) => row.primary_contact_id ?? []))]
  await shareContacts(db, contactIds)
  return contactIds
}

/**
 * Сделки, слитые в сделку `id` (по всей цепочке) и ещё не откаченные: их история показывается
 * в ленте и истории оставшейся с пометкой «зі злитої угоди» (строки change_log не переносятся —
 * таблица только добавляется, ADR 0003). Слитые из воронки, закрытой `pipelines` (воронки роли
 * того, кто смотрит), не отдаются: их история называла бы скрытую сделку (тикет crm-build/33).
 */
export async function mergedDealIds(
  db: Kysely<Database>,
  id: string,
  pipelines: PipelineAccess,
): Promise<string[]> {
  const { rows } = await sql<{ id: string }>`
    with recursive chain(id) as (
      select d.id from deal d where d.merged_into_id = ${id}
      union
      select d.id from deal d join chain on d.merged_into_id = chain.id
    )
    select deal.id from chain join deal on deal.id = chain.id
    where ${pipelineInAccess(sql.ref('deal.pipeline_id'), pipelines)} order by deal.id
  `.execute(db)
  return rows.map((row) => row.id)
}

export async function reloadDeal(ctx: Pick<DealContext, 'db'>, id: string): Promise<DealRow> {
  return selectDeals(ctx.db).where('id', '=', id).executeTakeFirstOrThrow()
}

/** Сделки `ids` одним запросом, порядок любой. Без охвата: проверяет вызывающий. */
export async function reloadDeals(
  ctx: Pick<DealContext, 'db'>,
  ids: readonly string[],
): Promise<DealRow[]> {
  if (ids.length === 0) return []
  return selectDeals(ctx.db)
    .where('id', 'in', [...ids])
    .execute()
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Сделка, которую пользователь может менять, заблокированная до конца транзакции: вне охвата
 * чтения — 404, вне охвата изменения — 403. В корзине — 404, если не `inTrash`.
 */
export async function writableDeal(
  ctx: DealContext,
  id: string,
  { inTrash = false }: { inTrash?: boolean } = {},
): Promise<Result<DealRow>> {
  if (!UUID.test(id)) return refuse(404, 'DEAL_NOT_FOUND')
  const row = await findDeal(ctx, id, ctx.scope.read, true)
  if (!row || (row.deleted_at !== null && !inTrash)) return refuse(404, 'DEAL_NOT_FOUND')
  if (!dealAllowed(row, ctx.scope.write, ctx.viewer)) {
    return refuse(403, 'PERMISSION_DENIED')
  }
  return ok(row)
}

/**
 * Метки сделок `dealIds` (тикет crm-pipedrive-look/42) одним запросом: id меток каждой сделки в
 * порядке справочника (`position`, затем время создания и id). Сделки без меток в ответе нет.
 */
export async function dealLabelIds(
  db: Kysely<Database>,
  dealIds: readonly string[],
): Promise<Map<string, string[]>> {
  const byDeal = new Map<string, string[]>()
  if (dealIds.length === 0) return byDeal
  const rows = await db
    .selectFrom('deal_label_link as l')
    .innerJoin('deal_label as d', 'd.id', 'l.label_id')
    .select(['l.deal_id', 'l.label_id'])
    .where('l.deal_id', 'in', [...dealIds])
    .orderBy('d.position')
    .orderBy('d.created_at')
    .orderBy('d.id')
    .execute()
  for (const row of rows)
    byDeal.set(row.deal_id, [...(byDeal.get(row.deal_id) ?? []), row.label_id])
  return byDeal
}

const iso = (value: Date | string) => new Date(value).toISOString()
const isoOrNull = (value: Date | string | null) => (value === null ? null : iso(value))

/** Столбцы, от которых зависит сумма строки товара: их читает `lineAmounts`. */
export const LINE_AMOUNT_COLUMNS = [
  'quantity',
  'unit_price',
  'discount',
  'discount_type',
  'tax',
  'tax_method',
] as const

/** Числа строки товара из базы: numeric приходит строкой. */
export function lineAmounts(
  line: Pick<Selectable<Database['deal_product']>, (typeof LINE_AMOUNT_COLUMNS)[number]>,
) {
  return {
    quantity: Number(line.quantity),
    unitPrice: Number(line.unit_price),
    discount: Number(line.discount),
    discountType: line.discount_type,
    tax: Number(line.tax),
    taxMethod: line.tax_method,
  }
}

/** Поля ответа, которые лежат в самой строке сделки: без запросов к базе. */
function rowFields(row: DealRow) {
  return {
    id: row.id,
    title: row.title,
    pipelineId: row.pipeline_id,
    stageId: row.stage_id,
    status: row.status as DealStatus,
    lostReasonId: row.lost_reason_id,
    lostReasonText: row.lost_reason_text,
    lostComment: row.lost_comment,
    amount: Number(row.amount),
    currency: row.currency as DealCurrency,
    ownerId: row.owner_id,
    primaryContactId: row.primary_contact_id,
    organizationId: row.organization_id,
    wonAt: isoOrNull(row.won_at),
    lostAt: isoOrNull(row.lost_at),
    stageChangedAt: iso(row.stage_changed_at),
    expectedCloseDate: row.expected_close_date,
    archivedAt: isoOrNull(row.archived_at),
    deletedAt: isoOrNull(row.deleted_at),
    createdBy: row.created_by,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  }
}

/**
 * «Было → стало» между двумя состояниями строки сделки (LOGGED_FIELDS). Участники живут в своей таблице
 * и пишутся отдельно (deals.ts, changeParticipants).
 */
export function rowChanges(before: DealRow, after: DealRow): FieldChange[] {
  const fields = LOGGED_FIELDS.filter((field) => field !== 'participants')
  // У суммы — ещё и прежняя отметка «указали явно»: отмена вернёт обе (тикет crm-fields/11).
  return diffFields(rowFields(before), rowFields(after), fields).map((change) =>
    change.field === 'amount' ? { ...change, amountEntered: before.amount_entered } : change,
  )
}

/**
 * Ответ API для строк сделок: участники, строки товаров, метки и id Pipedrive — одним запросом на
 * всех.
 */
export async function dealViews(viewer: FieldViewer, rows: DealRow[]): Promise<DealView[]> {
  if (rows.length === 0) return []
  const { db } = viewer
  const ids = rows.map((row) => row.id)
  const participants = await db
    .selectFrom('deal_participant')
    .select(['deal_id', 'contact_id', 'role'])
    .where('deal_id', 'in', ids)
    .orderBy('created_at')
    .orderBy('contact_id')
    .execute()
  const byDeal = new Map<string, DealParticipantView[]>()
  for (const p of participants) {
    byDeal.set(p.deal_id, [
      ...(byDeal.get(p.deal_id) ?? []),
      { contactId: p.contact_id, role: p.role },
    ])
  }
  const lines = await db
    .selectFrom('deal_product as l')
    .innerJoin('product as p', 'p.id', 'l.product_id')
    .select(['l.id', 'l.deal_id', 'l.product_id', 'p.name', 'l.comment', 'l.created_at'])
    .select(LINE_AMOUNT_COLUMNS)
    .where('l.deal_id', 'in', ids)
    .orderBy('l.created_at')
    .orderBy('l.id')
    .execute()
  const linesByDeal = new Map<string, DealProductView[]>()
  for (const line of lines) {
    const amounts = lineAmounts(line)
    linesByDeal.set(line.deal_id, [
      ...(linesByDeal.get(line.deal_id) ?? []),
      {
        id: line.id,
        productId: line.product_id,
        name: line.name,
        ...amounts,
        comment: line.comment,
        total: lineTotal(amounts),
        createdAt: iso(line.created_at),
      },
    ])
  }
  const custom = await visibleCustom(
    viewer,
    'deal',
    rows.map((row) => row.custom),
  )
  const labels = await dealLabelIds(db, ids)
  const pipedrive = await pipedriveIds(db, 'deal', ids)
  return rows.map((row, index) => ({
    ...rowFields(row),
    participants: byDeal.get(row.id) ?? [],
    products: linesByDeal.get(row.id) ?? [],
    productsTotal: sumLineTotals((linesByDeal.get(row.id) ?? []).map((line) => line.total)),
    custom: custom[index] ?? {},
    labelIds: labels.get(row.id) ?? [],
    pipedriveId: pipedrive.get(row.id) ?? null,
  }))
}

export async function dealView(viewer: FieldViewer, row: DealRow): Promise<DealView> {
  const [view] = await dealViews(viewer, [row])
  if (!view) throw new Error('сделка пропала в той же транзакции')
  return view
}

/** SQLSTATE триггеров сделки (migrations/0010_deals.ts) → код отказа. */
const DEAL_TRIGGER_CODES = { DL001: 'STAGE_DELETED', DL002: 'LOST_REASON_ARCHIVED' } as const

/** Код отказа, если запись сделки отклонил её триггер. */
export function dealTriggerCode(error: unknown) {
  const state = sqlState(error)
  return state === 'DL001' || state === 'DL002' ? DEAL_TRIGGER_CODES[state] : undefined
}

/**
 * Запись сделки в точке сохранения: отказ базы откатывает только её и становится ответом.
 * этап удалён — 409; причина проигрыша в архиве — 422. Триггеры — последняя линия на случай
 * одновременных запросов: API проверяет то же раньше и отвечает теми же кодами. Остальные ошибки
 * базы (в том числе 23505) пробрасываются.
 */
export async function guardedWrite<T>(
  ctx: DealContext,
  write: () => Promise<T>,
): Promise<Result<T>> {
  try {
    return ok(await inSavepoint(ctx.db, write))
  } catch (error) {
    const code = dealTriggerCode(error)
    if (code === undefined) throw error
    return refuse(code === 'STAGE_DELETED' ? 409 : 422, code)
  }
}
