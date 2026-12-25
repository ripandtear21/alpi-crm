import type { Database } from '@alpi/db'
import {
  BULK_FILL_FIELDS,
  CONTACT_FILL_FIELDS,
  type CurrencyCode,
  calendarDayProblem,
  can,
  DEAL_COPY_PARTS,
  type DealCopyPart,
  hasPhoneOrEmail,
  hasStandalone,
  isCalendarDay,
  isCurrencyCode,
  MAX_NEW_DEAL_PARTICIPANTS,
  NAMELESS,
  ORGANIZATION_FILL_FIELDS,
  type PipelineAccess,
  REQUIRABLE_SYSTEM_FIELDS,
  type Scope,
} from '@alpi/shared'
import { OpenAPIHono } from '@hono/zod-openapi'
import { Hono } from 'hono'
import { sql, type UpdateObject } from 'kysely'
import { recordInRequest } from '../audit/record.ts'
import {
  type ChangeAuthor,
  diffFields,
  type FieldChange,
  purgeFromTrash,
  recordChanges,
} from '../change-log/record.ts'
import { createContactInRequest, fillContactFields } from '../contacts/contacts.ts'
import { NO_CONTACT_DEPENDENTS } from '../contacts/dependents.ts'
import {
  type Ctx,
  fail,
  ok,
  optionalText,
  type Refusal,
  readBody,
  readLimit,
  refuse,
  requiredText,
  UUID,
} from '../contacts/http.ts'
import { type NewOwner, newOwner } from '../contacts/owner.ts'
import { contactScopePredicate } from '../contacts/scope.ts'
import { checkCurrency, defaultCurrency } from '../currencies/store.ts'
import { emitDealChanges, emitDealCreated } from '../events/deal-events.ts'
import { CUSTOM_HISTORY_PREFIX, visibleHistoryFields } from '../fields/access.ts'
import {
  anyMissing,
  clearedRequired,
  customAfter,
  missingDetails,
  requiredFieldsOutcome,
} from '../fields/requirements.ts'
import {
  type CustomValues,
  type CustomWrite,
  changesCustom,
  copyableCustom,
  customInsert,
  customUpdate,
  finishCustom,
  prepareCustom,
  readCustomInput,
} from '../fields/values.ts'
import { retryBusy } from '../http/busy-retry.ts'
import { lockActiveMember } from '../members/active-member.ts'
import { mergedRefusal } from '../merge/merged.ts'
import { type PermissionsEnv, requirePermission } from '../middleware/permissions.ts'
import { notifyTaskAssignment } from '../notifications/notifications.ts'
import { fillOrganizationFields } from '../organizations/organizations.ts'
import { resolveLeft } from '../pipedrive-sync/left-records.ts'
import { findPipeline } from '../pipelines/access.ts'
import { readPrice } from '../products/products.ts'
import { projectSettings } from '../projects/settings.ts'
import { inSavepoint, sqlState } from '../roles/roles.ts'
import { moveDealTasks } from '../tasks/deal-transfer.ts'
import { OUT_OF_TRASH, trashedBy } from '../trash/mark.ts'
import { dealAggregates, dealOwners, listDeals, projectToday } from './board.ts'
import { dateStatusProblem, readMoment, sameMoment } from './dates.ts'
import {
  changeDealLabels,
  deleteDealLabel,
  insertDealLabels,
  lockLabels,
  putDealLabel,
  readLabelIds,
} from './labels.ts'
import {
  addLine,
  addLines,
  insertNewLines,
  linesToCopy,
  type NewLine,
  productsTotalChange,
  readNewLines,
  removeLine,
  updateLine,
} from './lines.ts'
import {
  addDealProductRoute,
  deleteDealProductRoute,
  updateDealProductRoute,
} from './lines-openapi.ts'
import {
  addParticipantRoute,
  archiveRoute,
  createDealRoute,
  dealInputHook,
  deleteDealLabelRoute,
  duplicateRoute,
  getDealRoute,
  listDealsRoute,
  loseRoute,
  moveRoute,
  ownerRoute,
  patchDealRoute,
  putDealLabelRoute,
  removeParticipantRoute,
  reopenRoute,
  restoreDealRoute,
  stageRoute,
  trashDealRoute,
  unarchiveRoute,
  updateParticipantRoute,
  upsellRoute,
  winRoute,
} from './openapi.ts'
import { type DealWarnings, joinWarnings, ownerAccessWarning } from './owner-access.ts'
import { historyLinksOpenDeal, personInScope, pipelineInAccess } from './scope.ts'
import {
  NO_STAGE_REQUIREMENTS,
  STAGE_FIELD_REQUIREMENTS,
  type StageRequirements,
  type StageTarget,
} from './stage-requirements.ts'
import {
  DEAL_STATUSES,
  type DealContext,
  type DealRow,
  type DealView,
  dealContext,
  dealLabelIds,
  dealView,
  findDeal,
  guardedWrite,
  lockDealChains,
  lockDealContacts,
  MAX_LOST_COMMENT_LENGTH,
  MAX_LOST_REASON_TEXT_LENGTH,
  MAX_ROLE_LENGTH,
  MAX_TITLE_LENGTH,
  mergedDealIds,
  type Result,
  reloadDeal,
  rowChanges,
  shareContacts,
  writableDeal,
} from './store.ts'
import type { PlacedDeal } from './system-requirements.ts'

// Сделки проекта (тикет crm-deals/05; spec.md MVP, разделы 3.2 и 4; ADR 0003): маршруты
// `/v1/deals` (снаружи — /api/v1/deals).
//
// - Права — часть системы `deals`, охват чтения и изменения отдельно (deals/scope.ts): вне
//   охвата чтения — 404, как несуществующая; в охвате чтения, но не изменения — 403. Сделку
//   общей очереди (без ответственного) видит и меняет каждый с правом на сделки.
// - Контакт привязывается к сделке (основным, участником, в допродаже) только из охвата
//   изменения контактов: своя сделка сама делает контакт «своим» (contacts/scope.ts).
// - Основного контакта у сделки может не быть (тикет crm-deals/20): обязательно только название.
//   Снять и поставить его — `primaryContactId` в `PUT` и `PATCH`.
// - Ответственный: себя на новую сделку или на сделку очереди («взять в работу») ставит каждый;
//   свою сделку ответственный передаёт любому действующему участнику проекта (тикет
//   crm-pipedrive-look/78); любая другая смена ответственного (в том числе в очередь) — право
//   «передача сделок» (`transfer_deals`), новый ответственный — в охвате изменения пользователя.
//   Открытые задачи прежнего ответственного переходят новому (tasks/deal-transfer.ts).
// - Каждое действие меняет ровно названные в нём поля (ADR 0003): смена этапа не выигрывает
//   сделку, выигрыш не двигает этап, сумму никто не пересчитывает.
// - События (тикет crm-api/05, events/deal-events.ts) пишутся той же транзакцией сразу после
//   записи изменения, по состоянию сделки до и после: только сообщают, ничего не меняют.
// - Открытых сделок у человека в воронке бывает несколько (тикет crm-deals/17): ни создание, ни
//   повторное открытие, ни перенос из-за второй открытой сделки не отказывают.
// - Каждое изменение полей и участников пишется в change_log той же транзакцией.
// - Обязательные пользовательские поля (тикет crm-fields/04): создание, смена этапа, выигрыш и
//   перенос спрашивают требования этапа (stage-requirements.ts) со значениями после изменения —
//   `custom` того же запроса учитывается и записывается вместе с действием; не заполнены — 422
//   STAGE_REQUIREMENTS_MISSING. Очистка поля «всегда» — 422 REQUIRED_FIELDS_MISSING.
//   Повторное открытие, проигрыш и архив обязательность не проверяют (решено без владельца,
//   подтвердить).
// - Обязательные системные поля, метки, участники, поля основного контакта и организации (тикеты
//   crm-fields/11 и 12, system-requirements.ts) — теми же путями и тем же отказом. Их значения смена
//   этапа, выигрыш, перенос и допродажа принимают в `fill` и пишут той же транзакцией: сделке — вместе с
//   этапом, поля контакта и организации — самим записям, правом на них. Отказ любой части не оставляет
//   ничего. `amount_entered` — «сумму указали»: иначе ноль нельзя отличить от пустой.
// - Даты создания, выигрыша и проигрыша правятся (тикет crm-deals/28, deals/dates.ts): «выиграть» и
//   «проиграть» принимают свою, создание — любую и сразу закрытый статус, `PATCH` и `PUT` меняют
//   дату создания и дату того статуса, в котором сделка. Время смены этапа они не трогают, второго
//   выигрыша или проигрыша правка даты не даёт — только deal.updated (events/record-events.ts).
// - Копия сделки и допродажа (тикет crm-deals/32) — из сделки в любом статусе и общим путём создания
//   (insertDeal): права, проверки и `deal.created` те же. Чего копирующий поставить не может, в новой
//   сделке нет, и ответ называет это видом данных (`notCopied`, packages/shared/src/deal-copy.ts).
//   История новой сделки начинается ссылкой на исходную, исходная не меняется.
// - Ключ API (тикет crm-api/03) проходит только на маршруты из lines-openapi.ts и
//   deals/openapi.ts: список и карточка, создание, копия и допродажа, `PATCH` полей, этап,
//   ответственный, выигрыш, проигрыш, открыть заново, архив и перенос — теми же функциями, что
//   сессия. У ключа нет «себя»: охват «свои» и «команда» дают только общую очередь, любое назначение ответственного —
//   «передача сделок».

/** Что меняет действие: столбцы сделки, значения или выражения SQL (now()). */
type DealSet = UpdateObject<Database, 'deal'>

// ---- Разбор тела ----------------------------------------------------------------------------

const invalid = (path: string) => refuse(400, 'INVALID_DEAL', { path })

function readUuid(value: unknown): string | undefined {
  return typeof value === 'string' && UUID.test(value) ? value.toLowerCase() : undefined
}

/**
 * Дата закрытия, которую нельзя записать: не день календаря или год вне границ. Дата, которая
 * уже лежит в сделке (`current`), остаётся допустимой: границы года появились позже неё (тикет
 * crm-pipedrive-look/87).
 */
function badCloseDate(value: unknown, current: string | null = null): boolean {
  return value !== null && value !== current && !isCalendarDay(value)
}

/** Можно ли поставить сделке валюту `currency` вместо `current` (currencies/store.ts). */
export async function currencyUsable(
  db: DealContext['db'],
  currency: CurrencyCode | undefined,
  current?: CurrencyCode,
): Promise<Result<null>> {
  const problem = await checkCurrency(db, currency, current)
  if (problem === 'unknown') return invalid('currency')
  return problem === 'archived' ? refuse(422, 'CURRENCY_ARCHIVED', { path: 'currency' }) : ok(null)
}

/** Поля сделки, общие для создания и изменения; отсутствующее поле не меняется. */
export interface DealFields {
  title?: string
  /** null — сумма не указана: в базе 0, обязательную «Суму» такая сделка не проходит. */
  amount?: number | null
  /** Проверен только вид кода: есть ли такая валюта в проекте — currencyUsable. */
  currency?: CurrencyCode
  organizationId?: string | null
  expectedCloseDate?: string | null
  /** null — в общую очередь. */
  ownerId?: string | null
  /** null — сделка без основного контакта. */
  primaryContactId?: string | null
  /** Даты сделки — моменты ISO; очистить их нельзя (deals/dates.ts). */
  createdAt?: string
  wonAt?: string
  lostAt?: string
}

const DATE_KEYS = ['createdAt', 'wonAt', 'lostAt'] as const

const FIELD_KEYS = [
  'title',
  'amount',
  'currency',
  'organizationId',
  'expectedCloseDate',
  'ownerId',
  'primaryContactId',
  ...DATE_KEYS,
  // Значения пользовательских полей (fields/values.ts): меняются только переданные коды.
  'custom',
] as const

export function readFields(
  body: Record<string, unknown>,
  { existing = false }: { existing?: boolean } = {},
): Result<DealFields> {
  const fields: DealFields = {}
  if (body.title !== undefined) {
    const title = requiredText(body.title, MAX_TITLE_LENGTH)
    if (title === undefined) return invalid('title')
    fields.title = title
  }
  if (body.amount !== undefined) {
    const amount = body.amount === null ? null : readPrice(body.amount)
    if (amount === undefined) return invalid('amount')
    fields.amount = amount
  }
  if (body.currency !== undefined) {
    if (!isCurrencyCode(body.currency)) return invalid('currency')
    fields.currency = body.currency
  }
  if (body.organizationId !== undefined) {
    const id = body.organizationId === null ? null : readUuid(body.organizationId)
    if (id === undefined) return invalid('organizationId')
    fields.organizationId = id
  }
  if (body.expectedCloseDate !== undefined) {
    const date = body.expectedCloseDate
    // Год вне границ у существующей сделки сверяет updateDeal: там известна прежняя дата.
    const later = existing && calendarDayProblem(date) === 'year'
    if (badCloseDate(date) && !later) return invalid('expectedCloseDate')
    fields.expectedCloseDate = date as string | null
  }
  if (body.ownerId !== undefined) {
    const owner = body.ownerId
    if (owner !== null && (typeof owner !== 'string' || owner === '' || owner.length > 100)) {
      return invalid('ownerId')
    }
    fields.ownerId = owner
  }
  if (body.primaryContactId !== undefined) {
    const id = body.primaryContactId === null ? null : readUuid(body.primaryContactId)
    if (id === undefined) return invalid('primaryContactId')
    fields.primaryContactId = id
  }
  for (const key of DATE_KEYS) {
    if (body[key] === undefined) continue
    const at = readMoment(body[key], key)
    if (!at.ok) return at
    fields[key] = at.value
  }
  return ok(fields)
}

export function unknownKey(
  body: Record<string, unknown>,
  allowed: readonly string[],
): string | null {
  return Object.keys(body).find((key) => !allowed.includes(key)) ?? null
}

/** Поля, которые запрос заполняет вместе с действием (`fill`, тикеты crm-fields/11 и 12). */
export interface DealFill {
  fields: DealFields
  products?: readonly NewLine[]
  /** Метки, которые добавляются к имеющимся. */
  labels?: readonly string[]
  /** Участники, которые добавляются к имеющимся. */
  participants?: readonly NewParticipant[]
  /** Поля основного контакта — как в PATCH контакта; телефон и email дописываются. */
  contact?: Record<string, unknown>
  /** Поля организации сделки — как в PATCH организации. */
  organization?: Record<string, unknown>
}

/** Ключи `fill`, которые пишутся контакту и организации, → имена полей в их API. */
const RECORD_FILL = {
  contact: {
    names: { contactPhone: 'phones', contactEmail: 'emails', ...CONTACT_FILL_FIELDS },
    custom: 'contactCustom',
  },
  organization: { names: ORGANIZATION_FILL_FIELDS, custom: 'organizationCustom' },
} as const
type RecordFill = (typeof RECORD_FILL)[keyof typeof RECORD_FILL]

const FILL_KEYS = [
  ...REQUIRABLE_SYSTEM_FIELDS,
  RECORD_FILL.contact.custom,
  RECORD_FILL.organization.custom,
]

/** Поля самой сделки в `fill`; прочие ключи разбираются отдельно. */
const DEAL_FILL_KEYS = [
  'amount',
  'expectedCloseDate',
  'organizationId',
  'primaryContactId',
  'ownerId',
] as const

/** Пустое значение: `fill` только заполняет, снять значение им нельзя. */
const isBlank = (value: unknown): boolean =>
  value === null ||
  (typeof value === 'string' && value.trim() === '') ||
  (Array.isArray(value) && value.length === 0)

/** Поля контакта или организации из `fill` под именами их API; нет ни одного — undefined. */
function readRecordFill(
  body: Record<string, unknown>,
  { names, custom: customKey }: RecordFill,
): Result<Record<string, unknown> | undefined> {
  const record: Record<string, unknown> = {}
  for (const [key, field] of Object.entries(names)) {
    const value = body[key]
    if (value === undefined) continue
    if (key === 'contactPhone' || key === 'contactEmail') {
      if (typeof value !== 'string') return invalid(`fill.${key}`)
      record[field] = [value]
      continue
    }
    if (isBlank(value)) return invalid(`fill.${key}`)
    record[field] = value
  }
  const custom = readCustomInput(body[customKey])
  if (custom === null) return invalid(`fill.${customKey}`)
  if (custom !== undefined) {
    const cleared = Object.keys(custom).find((code) => isBlank(custom[code]))
    if (cleared !== undefined) return invalid(`fill.${customKey}.${cleared}`)
    if (Object.keys(custom).length > 0) record.custom = custom
  }
  return ok(Object.keys(record).length === 0 ? undefined : record)
}

/** Отказы контакта и организации без места ошибки → поле, о котором они. */
const REFUSED_FIELDS: Partial<Record<string, string>> = {
  OWNER_NOT_MEMBER: 'ownerId',
  CONTACT_LANGUAGE_ARCHIVED: 'language',
  ORGANIZATION_NOT_FOUND: 'organizationId',
}

/** Отказ записать поля контакта или организации — с их именами в `fill`. */
function recordRefusal<Code extends string>(
  refusal: Refusal<Code>,
  { names, custom }: RecordFill,
): Refusal<Code> {
  const field = refusal.details?.field
  if (typeof field === 'string') {
    return { ...refusal, details: { ...refusal.details, path: `fill.${custom}.${field}` } }
  }
  const path = refusal.details?.path
  const of = typeof path === 'string' ? path.split('.')[0] : REFUSED_FIELDS[refusal.code]
  const key = Object.entries(names).find(([, name]) => name === of)?.[0]
  if (key !== undefined) return { ...refusal, details: { path: `fill.${key}` } }
  return of === 'custom' ? { ...refusal, details: { path: `fill.${custom}` } } : refusal
}

/** Отказ о поле из `fill` называет его вместе с ним: `fill.products.1.discount`. */
export function inFill<T>(result: Result<T>): Result<T> {
  const path = result.ok ? undefined : result.details?.path
  return result.ok || typeof path !== 'string'
    ? result
    : { ...result, details: { ...result.details, path: path === '' ? 'fill' : `fill.${path}` } }
}

/**
 * `fill` тела: только поля, которые бывают обязательными; снять значение (null) им нельзя. Сумма
 * null — «не указана», как у создания: она ничего не заполняет и прежнюю не стирает.
 */
function readFill(value: unknown): Result<DealFill | undefined> {
  if (value === undefined) return ok(undefined)
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return invalid('fill')
  const body = { ...(value as Record<string, unknown>) }
  if (body.amount === null) delete body.amount
  const wrong = unknownKey(body, FILL_KEYS) ?? Object.keys(body).find((key) => body[key] === null)
  if (wrong !== undefined) return invalid(`fill.${wrong}`)
  const fields = inFill(
    readFields(Object.fromEntries(DEAL_FILL_KEYS.map((key) => [key, body[key]]))),
  )
  if (!fields.ok) return fields
  const products = inFill(readNewLines(body.products))
  if (!products.ok) return products
  const participants = inFill(readNewParticipants(body.participants))
  if (!participants.ok) return participants
  const labels = labelsInFill(readLabelIds(body.labels))
  if (!labels.ok) return labels
  const contact = readRecordFill(body, RECORD_FILL.contact)
  if (!contact.ok) return contact
  const organization = readRecordFill(body, RECORD_FILL.organization)
  if (!organization.ok) return organization
  return ok({
    fields: fields.value,
    products: products.value,
    participants: participants.value,
    labels: labels.value ?? [],
    ...(contact.value ? { contact: contact.value } : {}),
    ...(organization.value ? { organization: organization.value } : {}),
  })
}

/** Отказ о метках из `fill`: `fill.labels`, у неверного id — и его номер. */
function labelsInFill<T>(result: Result<T>): Result<T> {
  if (result.ok) return result
  const path = result.details?.path
  const at = typeof path === 'string' ? path.replace('labelIds', 'labels') : 'labels'
  return { ...result, details: { ...result.details, path: `fill.${at}` } }
}

/**
 * `fill` массового действия (тикеты crm-fields/12 и crm-deals/35, bulk-fill.ts): одно значение на все
 * сделки, поэтому только поля самой сделки и метки, а сумма — вместе с валютой.
 */
export function readBulkFill(value: unknown): Result<DealFill | undefined> {
  if (value === undefined) return ok(undefined)
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return invalid('fill')
  const { labels: labelIds, ...rest } = value as Record<string, unknown>
  const wrong =
    unknownKey(rest, [...BULK_FILL_FIELDS, 'currency']) ??
    Object.keys(rest).find((key) => rest[key] === null)
  if (wrong !== undefined) return invalid(`fill.${wrong}`)
  if (rest.amount === undefined && rest.currency !== undefined) return invalid('fill.amount')
  if (rest.amount !== undefined && rest.currency === undefined) return invalid('fill.currency')
  const fields = inFill(readFields(rest))
  if (!fields.ok) return fields
  const labels = labelsInFill(readLabelIds(labelIds))
  return labels.ok ? ok({ fields: fields.value, labels: labels.value ?? [] }) : labels
}

// ---- Проверки ссылок ------------------------------------------------------------------------

/** Воронка и этап сделки. */
export interface Placement {
  pipelineId: string
  stageId: string
}

/**
 * Куда ставится открытая сделка: действующая воронка проекта и её действующий этап (по
 * умолчанию первый). Этап блокируется FOR SHARE до конца транзакции: удаление этапа подождёт.
 * Общая для ручного создания и приёма регистраций (тикет crm-intake/06). `pipelines` — воронки роли
 * того, кто ставит (тикет crm-build/33): закрытая — как несуществующая; приём ими не ограничен.
 */
export async function placement(
  ctx: Pick<DealContext, 'db'>,
  pipelines: PipelineAccess,
  pipelineId: string,
  stageId: string | undefined,
): Promise<Result<Placement>> {
  const pipeline = await findPipeline(ctx.db, pipelines, pipelineId)
  if (!pipeline) return refuse(404, 'PIPELINE_NOT_FOUND')
  if (pipeline.archived_at !== null) return refuse(422, 'PIPELINE_ARCHIVED')
  return liveStage(ctx, pipelineId, stageId)
}

/** Действующий этап воронки (`stageId` или первый), заблокированный FOR SHARE. */
async function liveStage(
  ctx: Pick<DealContext, 'db'>,
  pipelineId: string,
  stageId: string | undefined,
): Promise<Result<Placement>> {
  let query = ctx.db
    .selectFrom('stage')
    .select('id')
    .where('pipeline_id', '=', pipelineId)
    .where('deleted_at', 'is', null)
  query =
    stageId === undefined
      ? query.orderBy('position').orderBy('created_at').orderBy('id').limit(1)
      : query.where('id', '=', stageId)
  const stage = await query.forShare().executeTakeFirst()
  if (!stage) {
    return stageId === undefined
      ? refuse(422, 'PIPELINE_HAS_NO_STAGES')
      : refuse(404, 'STAGE_NOT_FOUND')
  }
  return ok({ pipelineId, stageId: stage.id })
}

/**
 * Что нужно от контакта, кроме «не в корзине». `bind` — его привязывают к сделке (основным
 * или участником): он должен быть в охвате изменения контактов пользователя. Привязка к
 * своей сделке сама даёт изменение контакта (охват «свои» по сделкам, contacts/scope.ts),
 * поэтому привязать можно только то, что пользователь и так может менять. `any` — только
 * «не в корзине» (восстановление сделки).
 */
type ContactUse = 'bind' | 'any'

/**
 * Контакт проекта не в корзине; при `bind` — вне охвата чтения контактов 404, в охвате
 * чтения, но не изменения — 403. Строка блокируется FOR SHARE: удаление контакта
 * (FOR UPDATE) подождёт, а сделка не встанет на контакт, который удаляют.
 */
async function liveContact(
  ctx: DealContext,
  id: string,
  use: ContactUse,
): Promise<Result<{ firstName: string; lastName: string | null }>> {
  const scope = ctx.permissions.scopes.contacts
  let query = ctx.db
    .selectFrom('contact')
    .select(['first_name', 'last_name'])
    .where('id', '=', id)
    .where('deleted_at', 'is', null)
    // Слитый контакт скрыт (тикет crm-intake/01): к сделке его не привязать.
    .where('merged_into_id', 'is', null)
  if (use === 'bind') {
    query = query.where((eb) => contactScopePredicate(eb, scope.read, ctx.viewer))
  }
  const row = await query.forShare().executeTakeFirst()
  if (!row) return refuse(404, 'CONTACT_NOT_FOUND')
  if (use === 'bind' && scope.write !== scope.read) {
    const writable = await ctx.db
      .selectFrom('contact')
      .select('id')
      .where('id', '=', id)
      .where((eb) => contactScopePredicate(eb, scope.write, ctx.viewer))
      .executeTakeFirst()
    if (!writable) return refuse(403, 'PERMISSION_DENIED')
  }
  return ok({ firstName: row.first_name, lastName: row.last_name })
}

export async function organizationExists(
  ctx: Pick<DealContext, 'db'>,
  id: string,
): Promise<boolean> {
  const row = await ctx.db
    .selectFrom('organization')
    .select('id')
    .where('id', '=', id)
    .where('deleted_at', 'is', null)
    .executeTakeFirst()
  return row !== undefined
}

/**
 * Новый ответственный `requested` вместо `current` (undefined — сделка создаётся). Себя на
 * новую сделку или вместо пустого — без особого права («взять в работу»). Свою сделку — другому
 * участнику тоже без него и без охвата: так может передать каждый, кто вправе её менять, как в
 * Pipedrive (тикет crm-pipedrive-look/78); снять себя в очередь — уже нет. Иначе — право
 * «передача сделок» и новый ответственный в охвате изменения (очередь — всегда). Ответственный
 * — действующий участник проекта.
 *
 * `current` — из строки, заблокированной до конца транзакции (writableDeal): сделка, которую
 * только что передали другому, — уже не своя.
 */
async function resolveOwner(
  ctx: DealContext,
  requested: string | null,
  current: string | null | undefined,
): Promise<Result<string | null>> {
  if (requested === current) return ok(requested)
  // У ключа API (actorId null) «себя» нет: здесь совпадает только новая сделка без
  // ответственного — сделка ключа по умолчанию встаёт в общую очередь, это никого не назначает.
  // Любое назначение, смена или снятие ответственного ключом — через «передачу сделок».
  const takesForSelf = requested === ctx.actorId && (current === undefined || current === null)
  // current !== null: у ключа и у сделки очереди null одинаковый, а своей она от этого не станет.
  const givesOwn = requested !== null && current !== null && current === ctx.actorId
  if (!takesForSelf && !givesOwn) {
    if (!hasStandalone(ctx.permissions, 'transfer_deals')) return refuse(403, 'PERMISSION_DENIED')
    if (!personInScope(requested, ctx.scope.write, ctx.viewer)) {
      return refuse(403, 'PERMISSION_DENIED')
    }
  }
  if (requested === null) return ok(null)
  return (await lockActiveMember(ctx.db, requested))
    ? ok(requested)
    : refuse(422, 'OWNER_NOT_MEMBER')
}

/** Ответственный новой сделки; ключ API назвал отключённого — без него (contacts/owner.ts). */
async function newDealOwner(ctx: DealContext, requested: string | null): Promise<Result<NewOwner>> {
  return newOwner(ctx.db, await resolveOwner(ctx, requested, undefined), requested, ctx.actorId)
}

// ---- Изменение и история --------------------------------------------------------------------

/**
 * Меняет сделку `row` на `set` одной записью и пишет «было → стало» по всем изменившимся
 * полям. Сменился ответственный — открытые задачи прежнего идут за сделкой, новому — одно
 * уведомление о них.
 */
async function applyChange(ctx: DealContext, row: DealRow, set: DealSet): Promise<Result<DealRow>> {
  const written = await guardedWrite(ctx, () =>
    ctx.db
      .updateTable('deal')
      .set({ ...set, updated_at: sql`now()` })
      .where('id', '=', row.id)
      .execute(),
  )
  if (!written.ok) return written
  const updated = await reloadDeal(ctx, row.id)
  await recordChanges(ctx, { type: 'deal', id: row.id }, rowChanges(row, updated))
  await emitDealChanges(ctx, row, updated)
  if (updated.owner_id !== null && updated.owner_id !== row.owner_id) {
    await notifyTaskAssignment(ctx.db, {
      projectId: ctx.projectId,
      recipientId: updated.owner_id,
      taskIds: await moveDealTasks(ctx, row.id, row.owner_id, updated.owner_id),
      actorId: ctx.actorId,
      actorApiKeyId: ctx.actorApiKeyId ?? null,
    })
  }
  return ok(updated)
}

/** Действие над сделкой, которую пользователь может менять: `change` решает, что поменять. */
async function changeDeal(
  ctx: DealContext,
  id: string,
  change: (row: DealRow) => Promise<Result<DealSet | null>>,
): Promise<Result<DealRow>> {
  const found = await writableDeal(ctx, id)
  if (!found.ok) return found
  const set = await change(found.value)
  if (!set.ok) return set
  // null — менять нечего (сделка уже в нужном состоянии).
  if (set.value === null) return found
  return applyChange(ctx, found.value, set.value)
}

/** Ответ маршрута: сделка после действия. Массовым действиям (bulk-change.ts) он не нужен. */
const viewed = async (ctx: DealContext, changed: Result<DealRow>): Promise<Result<DealView>> =>
  changed.ok ? ok(await dealView(ctx, changed.value)) : changed

/** То же после назначения ответственного — с предупреждением, если он сделку не увидит. */
async function assigned(
  ctx: DealContext,
  changed: Result<DealRow>,
): Promise<Result<DealView & DealWarnings>> {
  if (!changed.ok) return changed
  const { owner_id, pipeline_id } = changed.value
  return ok({
    ...(await dealView(ctx, changed.value)),
    ...(await ownerAccessWarning(ctx, owner_id, pipeline_id)),
  })
}

/** То же после действия с `fill`: ответственного могли назначить им (тикет crm-fields/11). */
const placedView = (ctx: DealContext, changed: Result<DealRow>, fill: DealFill | undefined) =>
  fill?.fields.ownerId === undefined ? viewed(ctx, changed) : assigned(ctx, changed)

/**
 * Смена ответственного `attempt` с повтором после взаимной блокировки (http/busy-retry.ts). Свои
 * пути держат порядок «сделка, потом задача» (tasks/deal-transfer.ts), а перенос из Pipedrive
 * меняет задачу раньше её сделки. Откат отпускает всё, что взяла попытка: тот, с кем сцепились,
 * заканчивает, и следующая попытка видит его запись. Поэтому все блокировки, и до сделки тоже, —
 * внутри `attempt`.
 */
const changeOwner = (ctx: DealContext, attempt: () => Promise<Result<DealRow>>) =>
  retryBusy(ctx.db, attempt)

// ---- Создание -------------------------------------------------------------------------------

interface NewDeal {
  title: string
  pipelineId: string
  stageId: string | undefined
  contactId: string | null
  organizationId: string | null
  amount: number
  /** Сумму указали: 0 тогда — заполненная сумма (deal.amount_entered). */
  amountEntered: boolean
  /**
   * Нет — валюта проекта по умолчанию. Из тела запроса — уже проверенная (currencyUsable); взятая у
   * другой сделки вместе с суммой или строками товаров годится и архивная.
   */
  currency: CurrencyCode | undefined
  ownerId: string | null
  expectedCloseDate: string | null
  /** Значения пользовательских полей из тела запроса. */
  custom: CustomValues
  /** Вместо `custom` — уже отобранные значения другой сделки (copyableCustom): они не ввод. */
  copiedCustom?: CustomWrite
  /** Строки товаров; сумму сделки они не меняют. */
  products?: readonly NewLine[]
  /** Участники по порядку (`participants` тела). */
  participants?: readonly NewParticipant[]
  /** Метки — заблокированные (lockLabels): стоят до проверки требований выигрыша. */
  labels?: readonly string[]
  /** Дата создания задним числом; нет — сейчас. */
  createdAt?: string | undefined
  /** Сделка создаётся сразу закрытой: что поменять в новой, чтобы выиграть или проиграть её. */
  close?: CloseNewDeal | undefined
}

type CloseNewDeal = (row: DealRow, custom: CustomValues) => Promise<Result<DealSet | null>>

/** Новая сделка: что пишет insertDealRow. */
export interface NewDealRow {
  title: string
  placement: Placement
  /** Основной контакт; null — сделка без контакта. */
  contactId: string | null
  ownerId: string | null
  organizationId?: string | null
  amount?: number
  /** Сумму указал человек или ключ; по умолчанию — нет. */
  amountEntered?: boolean
  /** По умолчанию — валюта проекта по умолчанию. */
  currency?: CurrencyCode
  expectedCloseDate?: string | null
  /** Колонка `custom` (customInsert); по умолчанию — пусто. */
  custom?: string
}

/**
 * Вставка новой сделки — общая для ручного создания и приёма регистраций (тикет crm-intake/06).
 * Отказ базы (удалённый этап) бросается: ручное создание оборачивает её в точку сохранения
 * (guardedWrite) и отвечает кодом. После неё — finishNewDeal.
 */
export async function insertDealRow(
  author: ChangeAuthor,
  deal: NewDealRow,
): Promise<{ id: string }> {
  const currency = deal.currency ?? (await defaultCurrency(author.db))
  return author.db
    .insertInto('deal')
    .values({
      project_id: author.projectId,
      title: deal.title,
      pipeline_id: deal.placement.pipelineId,
      stage_id: deal.placement.stageId,
      amount: deal.amount ?? 0,
      amount_entered: deal.amountEntered ?? false,
      currency,
      owner_id: deal.ownerId,
      primary_contact_id: deal.contactId,
      organization_id: deal.organizationId ?? null,
      expected_close_date: deal.expectedCloseDate ?? null,
      ...(deal.custom === undefined ? {} : { custom: deal.custom }),
      created_by: author.actorId,
    })
    .returning('id')
    .executeTakeFirstOrThrow()
}

/** После вставки сделки: значения пользовательских полей и событие deal.created. */
export async function finishNewDeal(
  author: ChangeAuthor,
  id: string,
  custom?: CustomWrite,
): Promise<DealRow> {
  if (custom) await finishCustom(author, { type: 'deal', id }, custom, { history: false })
  const row = await reloadDeal(author, id)
  await emitDealCreated(author, row)
  return row
}

async function insertDeal(
  ctx: DealContext,
  deal: NewDeal,
  requirements: StageRequirements,
): Promise<Result<DealView & DealWarnings>> {
  const custom = deal.copiedCustom
    ? ok(deal.copiedCustom)
    : await prepareCustom(ctx, 'deal', {}, deal.custom)
  if (!custom.ok) return custom
  const currency = deal.currency ?? (await defaultCurrency(ctx.db))
  const place = await placement(ctx, ctx.viewer.pipelines, deal.pipelineId, deal.stageId)
  if (!place.ok) return place
  if (deal.contactId !== null) {
    const contact = await liveContact(ctx, deal.contactId, 'bind')
    if (!contact.ok) return contact
  }
  const { participants = [], labels = [] } = deal
  const people = await checkNewParticipants(ctx, deal.contactId, participants)
  if (!people.ok) return people
  if (deal.organizationId !== null && !(await organizationExists(ctx, deal.organizationId))) {
    return refuse(404, 'ORGANIZATION_NOT_FOUND')
  }
  const owner = await newDealOwner(ctx, deal.ownerId)
  if (!owner.ok) return owner
  const { ownerId, ...disabled } = owner.value
  const warnings = joinWarnings(
    disabled,
    await ownerAccessWarning(ctx, ownerId, place.value.pipelineId),
  )
  // После контакта: ответ «у контакта нет телефона» не говорит о контакте вне охвата.
  const required = await checkRequirements(
    ctx,
    requirements,
    place.value,
    customAfter({}, custom.value),
    {
      id: null,
      hasProducts: (deal.products ?? []).length > 0,
      hasLabels: labels.length > 0,
      hasParticipants: participants.length > 0,
      amount: String(deal.amount),
      amount_entered: deal.amountEntered,
      expected_close_date: deal.expectedCloseDate,
      organization_id: deal.organizationId,
      primary_contact_id: deal.contactId,
      owner_id: ownerId,
    },
  )
  if (!required.ok) return required
  const inserted = await guardedWrite(ctx, () =>
    insertDealRow(ctx, {
      title: deal.title,
      placement: place.value,
      amount: deal.amount,
      amountEntered: deal.amountEntered,
      currency,
      ownerId,
      contactId: deal.contactId,
      organizationId: deal.organizationId,
      expectedCloseDate: deal.expectedCloseDate,
      custom: customInsert(custom.value),
    }),
  )
  if (!inserted.ok) return inserted
  const { id } = inserted.value
  if (deal.createdAt !== undefined) {
    // Вставлять created_at роль приложения не может, только менять (migrations/0080).
    await ctx.db
      .updateTable('deal')
      .set({ created_at: deal.createdAt })
      .where('id', '=', id)
      .execute()
  }
  const lines = await insertNewLines(ctx, { id, currency }, deal.products ?? [])
  if (!lines.ok) return lines
  await insertParticipants(ctx, id, participants)
  await insertDealLabels(ctx, id, labels)
  const row = await finishNewDeal(ctx, id, custom.value)
  if (participants.length > 0) {
    // Та же строка истории, что у добавления в карточке (changeParticipants).
    await recordChanges(ctx, { type: 'deal', id }, [
      { field: 'participants', before: [], after: participants },
    ])
  }
  if (!deal.close) return ok({ ...(await dealView(ctx, row)), ...warnings })
  // То же, что «выиграть» и «проиграть»: проверки, история и событие — после deal.created.
  const set = await deal.close(row, customAfter({}, custom.value))
  if (!set.ok) return set
  const closed = await applyChange(ctx, row, set.value ?? {})
  return closed.ok ? ok({ ...(await dealView(ctx, closed.value)), ...warnings }) : closed
}

export const LOSS_KEYS = ['lostReasonId', 'lostReasonText', 'lostComment'] as const

const CREATE_KEYS = [
  ...FIELD_KEYS,
  'pipelineId',
  'stageId',
  'contactId',
  'contact',
  'labelIds',
  'products',
  'participants',
  'status',
  ...LOSS_KEYS,
]

/**
 * Чем закрыть новую сделку сразу после вставки (`status` тела); undefined — она открытая. Дата
 * выигрыша или проигрыша — только со своим статусом, причина и комментарий — только с проигрышем.
 * Закрытый статус и дата создания требуют права менять сделки: иначе создание обошло бы право,
 * которое спрашивают «выиграть», «проиграть» и правка дат.
 */
function readClosing(
  ctx: DealContext,
  body: Record<string, unknown>,
  dates: DealFields,
  requirements: StageRequirements,
): Result<CloseNewDeal | undefined> {
  const sent = body.status === undefined ? 'open' : body.status
  const status = DEAL_STATUSES.find((known) => known === sent)
  if (status === undefined) return invalid('status')
  const problem = dateStatusProblem(status, dates)
  if (problem) return problem
  const extra = status === 'lost' ? undefined : LOSS_KEYS.find((key) => body[key] !== undefined)
  if (extra !== undefined) return invalid(extra)
  const edits = status !== 'open' || dates.createdAt !== undefined
  if (edits && !can(ctx.permissions, 'deals', 'edit')) return refuse(403, 'PERMISSION_DENIED')
  if (status === 'open') return ok(undefined)
  if (status === 'won') {
    return ok((row, custom) => winSet(ctx, row, custom, requirements, dates.wonAt))
  }
  const loss = readLoss(body)
  return loss.ok ? ok((row) => loseSet(ctx, row, loss.value, dates.lostAt)) : loss
}

/**
 * Создать сделку с существующим контактом (`contactId`), новым (`contact` — тело как у
 * `POST /v1/contacts`, нужно право «контакты: создавать») или без контакта. Ответственный по
 * умолчанию — сам пользователь. Товары (`products`) и участники (`participants`) требуют права менять
 * сделки, как у готовой сделки (lines.ts, addParticipant). Отказ откатывает и созданный для сделки
 * контакт.
 */
async function createDeal(
  c: Ctx,
  ctx: DealContext,
  requirements: StageRequirements,
): Promise<Result<DealView & DealWarnings>> {
  const body = await readBody(c)
  if (!body) return invalid('')
  const extra = unknownKey(body, CREATE_KEYS)
  if (extra !== null) return invalid(extra)
  const fields = readFields(body)
  if (!fields.ok) return fields
  if (fields.value.title === undefined) return invalid('title')
  if (fields.value.primaryContactId !== undefined) return invalid('primaryContactId')
  const close = readClosing(ctx, body, fields.value, requirements)
  if (!close.ok) return close
  const pipelineId = readUuid(body.pipelineId)
  if (pipelineId === undefined) return invalid('pipelineId')
  const stageId = body.stageId === undefined ? undefined : readUuid(body.stageId)
  if (body.stageId !== undefined && stageId === undefined) return invalid('stageId')
  // null — без контакта; `contactId: null` — то же, что поля нет.
  const contactId = body.contactId == null ? null : readUuid(body.contactId)
  if (contactId === undefined) return invalid('contactId')
  const newContact = body.contact
  if (newContact !== undefined) {
    if (contactId !== null) return invalid('contactId')
    if (typeof newContact !== 'object' || newContact === null || Array.isArray(newContact)) {
      return invalid('contact')
    }
    if (!can(ctx.permissions, 'contacts', 'create')) return refuse(403, 'PERMISSION_DENIED')
  }
  const custom = readCustomInput(body.custom)
  if (custom === null) return invalid('custom')
  const products = readNewLines(body.products)
  if (!products.ok) return products
  const participants = readNewParticipants(body.participants)
  if (!participants.ok) return participants
  const adds = products.value.length + participants.value.length > 0
  if (adds && !can(ctx.permissions, 'deals', 'edit')) return refuse(403, 'PERMISSION_DENIED')
  // Метки (тикет crm-pipedrive-look/42) — до новой сделки и нового контакта: чужая — 404.
  const labelIds = readLabelIds(body.labelIds)
  if (!labelIds.ok) return labelIds
  const labels = labelIds.value ?? []
  const title = fields.value.title

  const insert = () =>
    rollbackOnRefusal(ctx, async () => {
      const usable = await currencyUsable(ctx.db, fields.value.currency)
      if (!usable.ok) return usable
      if (labels.length > 0) {
        const locked = await lockLabels(ctx, labels)
        if (!locked.ok) return locked
      }
      let id = contactId
      let contactWarnings: DealWarnings = {}
      if (newContact !== undefined) {
        const created = await createContactInRequest(c, newContact as Record<string, unknown>)
        if (!created.ok) return created
        id = created.value.id
        if (created.value.warnings) contactWarnings = { warnings: created.value.warnings }
      }
      if (participants.value.length > 0) {
        // Все контакты сделки — одним списком по id, как у слияния контактов: по одному в порядке
        // запроса они сцепились бы. После нового контакта: телефоны и email блокируются раньше строк.
        const contacts = participants.value.map((person) => person.contactId)
        await shareContacts(ctx.db, id === null ? contacts : [id, ...contacts])
      }
      const deal = await insertDeal(
        ctx,
        {
          title,
          pipelineId,
          stageId,
          contactId: id,
          organizationId: fields.value.organizationId ?? null,
          amount: fields.value.amount ?? 0,
          amountEntered: fields.value.amount != null,
          currency: fields.value.currency,
          ownerId: fields.value.ownerId === undefined ? ctx.actorId : fields.value.ownerId,
          expectedCloseDate: fields.value.expectedCloseDate ?? null,
          custom: custom ?? {},
          products: products.value,
          participants: participants.value,
          labels,
          createdAt: fields.value.createdAt,
          close: close.value,
        },
        requirements,
      )
      if (!deal.ok) return deal
      return ok({ ...deal.value, ...joinWarnings(contactWarnings, deal.value) })
    })
  // Участники — блокировки ещё нескольких контактов. Email нового контакта есть у другого — ссылка
  // «возможный дубль» уже держит того, и слияние его с участником, у которого id меньше, сцепляется с
  // созданием: порядок по id тут не соблюсти. Откат отпускает всё, поэтому всё — внутри попытки.
  return participants.value.length === 0 ? insert() : retryBusy(ctx.db, insert)
}

/** Отказ внутри `fn` откатывает всё, что `fn` успела записать (например, новый контакт). */
async function rollbackOnRefusal<T>(
  ctx: DealContext,
  fn: () => Promise<Result<T>>,
): Promise<Result<T>> {
  await sql`savepoint deal_action`.execute(ctx.db)
  const result = await fn()
  if (!result.ok) await sql`rollback to savepoint deal_action`.execute(ctx.db)
  // И после отката: одноимённая точка внутри другой (допродажа с `fill`) иначе заслонила бы внешнюю.
  await sql`release savepoint deal_action`.execute(ctx.db)
  return result
}

/**
 * Чьё имя в названии допродажи: основной контакт исходной сделки, без него — её организация, без
 * обоих — название самой сделки (тикет crm-deals/20). Охват контактов здесь не проверяется: это
 * insertDeal (привязка).
 */
async function upsellSubject(ctx: DealContext, source: DealRow): Promise<Result<string>> {
  if (source.primary_contact_id !== null) {
    const contact = await liveContact(ctx, source.primary_contact_id, 'any')
    if (!contact.ok) return contact
    return ok([contact.value.firstName, contact.value.lastName].filter(Boolean).join(' '))
  }
  // Без права смотреть организации имя организации не раскрывается и в названии сделки.
  if (!can(ctx.permissions, 'organizations', 'view')) return ok(source.title)
  const organization = await ctx.db
    .selectFrom('organization')
    .select('name')
    .where('id', '=', source.organization_id)
    .where('deleted_at', 'is', null)
    .executeTakeFirst()
  return ok(organization?.name ?? source.title)
}

/** Новая сделка из другой: сама сделка и чего в ней нет (packages/shared/src/deal-copy.ts). */
export type CopiedDeal = DealView & DealWarnings & { notCopied: DealCopyPart[] }

/**
 * Сделка, из которой делают копию или допродажу, — в охвате чтения (вне его — 404, как
 * несуществующая). Права её менять не нужно: она не меняется. Доступа к чужому контакту это не даёт:
 * контакт и участники новой сделки проходят привязку (liveContact, 'bind') — охват чтения и изменения
 * контактов. Строка заблокирована: пока новая сделка создаётся, исходная не изменится. Её контакты —
 * раньше неё (порядок «контакт, потом сделка», тикет crm-intake/12).
 */
async function sourceDeal(ctx: DealContext, id: string): Promise<Result<DealRow>> {
  if (!UUID.test(id)) return refuse(404, 'DEAL_NOT_FOUND')
  const participants = await ctx.db
    .selectFrom('deal_participant')
    .select('contact_id')
    .where('deal_id', '=', id)
    .execute()
  const deal = await ctx.db
    .selectFrom('deal')
    .select('primary_contact_id')
    .where('id', '=', id)
    .executeTakeFirst()
  const contacts = participants.map((participant) => participant.contact_id)
  if (deal?.primary_contact_id) contacts.push(deal.primary_contact_id)
  await shareContacts(ctx.db, contacts)
  const source = await findDeal(ctx, id, ctx.scope.read, true)
  if (!source || source.deleted_at !== null) return refuse(404, 'DEAL_NOT_FOUND')
  return ok(source)
}

/**
 * Место копии: воронка и этап исходной сделки; этапа нет — первый этап той же воронки; воронка в архиве
 * — первая действующая воронка проекта, обычная раньше воронки допродаж. `missed` — чего не удалось
 * повторить. Закрытые роли воронки (тикет crm-build/33) не годятся: их для неё нет. Отказ — только когда
 * среди открытых ей нет ни одного действующего этапа.
 */
async function copyPlacement(
  ctx: DealContext,
  source: DealRow,
): Promise<Result<{ place: Placement; missed?: DealCopyPart }>> {
  const { pipelines } = ctx.viewer
  const same = await placement(ctx, pipelines, source.pipeline_id, source.stage_id)
  if (same.ok) return ok({ place: same.value })
  const first = await placement(ctx, pipelines, source.pipeline_id, undefined)
  if (first.ok) return ok({ place: first.value, missed: 'stage' })
  const active = await ctx.db
    .selectFrom('pipeline')
    .select('id')
    .where('archived_at', 'is', null)
    .orderBy('is_upsell')
    .orderBy('position')
    .orderBy('id')
    .execute()
  for (const { id } of active) {
    const other = await placement(ctx, pipelines, id, undefined)
    if (other.ok) return ok({ place: other.value, missed: 'pipeline' })
  }
  return first
}

/** Основной контакт для копии; null и `missed` — он в корзине или копирующий не вправе его ставить. */
async function copyContact(
  ctx: DealContext,
  source: DealRow,
): Promise<{ id: string | null; missed: boolean }> {
  const id = source.primary_contact_id
  if (id !== null) {
    const contact = await liveContact(ctx, id, 'bind')
    return contact.ok ? { id, missed: false } : { id: null, missed: true }
  }
  // Контакт в корзине: сделка осталась без него, но помнит его (deals/dependents.ts).
  const remembered = await ctx.db
    .selectFrom('deal')
    .select('trashed_contact_id')
    .where('id', '=', source.id)
    .executeTakeFirstOrThrow()
  return { id: null, missed: remembered.trashed_contact_id !== null }
}

/** Организация для копии и допродажи; null и `missed` — она в корзине. */
async function copyOrganization(
  ctx: DealContext,
  { organization_id: id }: DealRow,
): Promise<{ id: string | null; missed: boolean }> {
  const missed = id !== null && !(await organizationExists(ctx, id))
  return { id: missed ? null : id, missed }
}

/**
 * Участники сделки `from` с ролями — сделке `to`, в том же порядке. Правила — как у добавления
 * (addParticipant): право менять сделки и контакт в охвате изменения. false — кого-то нет.
 */
async function copyParticipants(ctx: DealContext, from: string, to: string): Promise<boolean> {
  const people = await ctx.db
    .selectFrom('deal_participant')
    .select(['contact_id', 'role'])
    .where('deal_id', '=', from)
    .orderBy('created_at')
    .orderBy('contact_id')
    .execute()
  if (people.length === 0) return true
  if (!can(ctx.permissions, 'deals', 'edit')) return false
  const usable: NewParticipant[] = []
  for (const { contact_id: contactId, role } of people) {
    const contact = await liveContact(ctx, contactId, 'bind')
    if (contact.ok) usable.push({ contactId, role })
  }
  await insertParticipants(ctx, to, usable)
  return usable.length === people.length
}

/**
 * «Дублювати» (тикет crm-deals/32): новая открытая сделка с тем же названием, контактом,
 * организацией, участниками, ответственным, суммой, валютой, датой закрытия, своими полями, метками,
 * товарами, воронкой и этапом. Заметки, файлы, задачи, заявки, просмотры вебинаров, история, итог и всё
 * из Pipedrive остаются у исходной; она не меняется, и её архив копии не передаётся.
 *
 * Чего копирующий поставить не может — скрытое поле, архивный товар, контакт в корзине, чужой
 * ответственный, — того в копии нет, и это названо в `notCopied`; вместо чужого ответственного — он сам
 * (у ключа API «себя» нет — общая очередь). Обязательные поля копию не останавливают.
 */
async function duplicateDeal(c: Ctx, ctx: DealContext, id: string): Promise<Result<CopiedDeal>> {
  const extra = unknownKey((await readBody(c)) ?? {}, [])
  if (extra !== null) return invalid(extra)
  const found = await sourceDeal(ctx, id)
  if (!found.ok) return found
  const source = found.value
  const missed = new Set<DealCopyPart>()
  const target = await copyPlacement(ctx, source)
  if (!target.ok) return target
  const { place } = target.value
  if (target.value.missed) missed.add(target.value.missed)
  const contact = await copyContact(ctx, source)
  if (contact.missed) missed.add('contact')
  const organization = await copyOrganization(ctx, source)
  if (organization.missed) missed.add('organization')
  const owner = await resolveOwner(ctx, source.owner_id, undefined)
  if (!owner.ok) missed.add('owner')
  const stored = await linesToCopy(ctx, source.id)
  const products = can(ctx.permissions, 'deals', 'edit') ? stored.lines : []
  if (stored.dropped || products.length < stored.lines.length) missed.add('products')
  const custom = await copyableCustom(ctx, 'deal', source.custom)
  if (custom.fieldsDropped) missed.add('fields')
  if (custom.valuesDropped) missed.add('fieldValues')
  const labels = (await dealLabelIds(ctx.db, [source.id])).get(source.id) ?? []
  const locked = await lockLabels(ctx, labels)
  if (!locked.ok) return locked

  return rollbackOnRefusal(ctx, async () => {
    const deal = await insertDeal(
      ctx,
      {
        title: source.title,
        pipelineId: place.pipelineId,
        stageId: place.stageId,
        contactId: contact.id,
        organizationId: organization.id,
        amount: Number(source.amount),
        amountEntered: source.amount_entered,
        currency: source.currency,
        ownerId: owner.ok ? owner.value : ctx.actorId,
        expectedCloseDate: source.expected_close_date,
        custom: {},
        copiedCustom: custom.write,
        products,
      },
      NO_STAGE_REQUIREMENTS,
    )
    if (!deal.ok) return deal
    const copyId = deal.value.id
    if (!(await copyParticipants(ctx, source.id, copyId))) missed.add('participants')
    await insertDealLabels(ctx, copyId, labels)
    await recordChanges(ctx, { type: 'deal', id: copyId }, [
      { field: 'copiedFromDealId', before: null, after: source.id },
    ])
    const view = await dealView(ctx, await reloadDeal(ctx, copyId))
    const { warnings } = deal.value
    return ok({
      ...view,
      ...(warnings ? { warnings } : {}),
      notCopied: DEAL_COPY_PARTS.filter((part) => missed.has(part)),
    })
  })
}

/**
 * «Створити допродаж» из сделки в любом статусе: новая открытая сделка с тем же основным контактом
 * и организацией — в воронке допродаж проекта (или выбранной), на её первом этапе (или
 * выбранном); название по умолчанию «Ім'я Прізвище — допродаж» (решено без владельца —
 * подтвердить; без контакта — upsellSubject). Исходная сделка не меняется. Прежнее «только из
 * выигранной» — отменено 2026-12-24, 13.0.5, тикет crm-deals/32.
 *
 * `withProducts` — со строками товаров исходной сделки и в её валюте: цены строк — в ней. Сумма новой
 * сделки и тогда 0 (ADR 0003, «Підставити» — отдельное действие). Право — «сделки: изменять», как у
 * товаров новой сделки. Архивных товаров и организации из корзины в допродаже нет, это названо в
 * `notCopied`. `fill` — обязательные поля новой сделки (тикеты crm-fields/11 и 12): её товары
 * добавляются к перенесённым, метки и участники ставятся новой сделке, поля контакта и организации
 * пишутся им. Участники требуют того же права, что товары.
 */
async function createUpsell(
  c: Ctx,
  ctx: DealContext,
  id: string,
  requirements: StageRequirements,
): Promise<Result<CopiedDeal>> {
  const parsed = await actionBody(c, ['pipelineId', 'stageId', 'title', 'withProducts'])
  if (!parsed.ok) return parsed
  const { body, custom, fill } = parsed.value
  const pipelineId = body.pipelineId === undefined ? undefined : readUuid(body.pipelineId)
  if (body.pipelineId !== undefined && pipelineId === undefined) return invalid('pipelineId')
  const stageId = body.stageId === undefined ? undefined : readUuid(body.stageId)
  if (body.stageId !== undefined && stageId === undefined) return invalid('stageId')
  const title = body.title === undefined ? undefined : requiredText(body.title, MAX_TITLE_LENGTH)
  if (body.title !== undefined && title === undefined) return invalid('title')
  const { withProducts = false } = body
  if (typeof withProducts !== 'boolean') return invalid('withProducts')
  const adds =
    withProducts || (fill?.products?.length ?? 0) > 0 || (fill?.participants?.length ?? 0) > 0
  if (adds && !can(ctx.permissions, 'deals', 'edit')) {
    return refuse(403, 'PERMISSION_DENIED')
  }
  const input = { pipelineId, stageId, title, custom, fill, withProducts }
  return filling(ctx, fill, () => upsellOf(ctx, id, input, requirements))
}

/** Допродажа из сделки `id` по разобранному телу (createUpsell). */
async function upsellOf(
  ctx: DealContext,
  id: string,
  {
    pipelineId,
    stageId,
    title,
    custom,
    fill,
    withProducts,
  }: {
    pipelineId: string | undefined
    stageId: string | undefined
    title: string | undefined
    custom: CustomValues | undefined
    fill: DealFill | undefined
    withProducts: boolean
  },
  requirements: StageRequirements,
): Promise<Result<CopiedDeal>> {
  const filled = await fillRecords(ctx, id, ctx.scope.read, fill)
  if (!filled.ok) return filled
  const found = await sourceDeal(ctx, id)
  if (!found.ok) return found
  const source = found.value
  const contactId = fill?.fields.primaryContactId ?? source.primary_contact_id
  const organization = await copyOrganization(ctx, source)
  const organizationId = fill?.fields.organizationId ?? organization.id
  if (
    wroteElsewhere(filled.value, { primary_contact_id: contactId, organization_id: organizationId })
  ) {
    return refuse(503, 'RECORDS_BUSY')
  }
  const labels = fill?.labels ?? []
  const locked = labelsInFill(await lockLabels(ctx, labels))
  if (!locked.ok) return locked
  let target = pipelineId
  if (target === undefined) {
    const upsell = await ctx.db
      .selectFrom('pipeline')
      .select('id')
      .where('is_upsell', '=', true)
      // Закрытой роли воронки допродаж для неё нет (тикет crm-build/33).
      .where(pipelineInAccess(sql.ref('id'), ctx.viewer.pipelines))
      .executeTakeFirst()
    if (!upsell) return refuse(422, 'UPSELL_PIPELINE_MISSING')
    target = upsell.id
  }
  const place = { pipelineId: target, stageId }
  const subject = await upsellSubject(ctx, source)
  if (!subject.ok) return subject
  // Телефон и email в название не попадают (тикет crm-integrations-api/21).
  const who = hasPhoneOrEmail(subject.value) ? NAMELESS : subject.value
  const products = withProducts ? await linesToCopy(ctx, source.id) : { lines: [], dropped: false }
  return rollbackOnRefusal(ctx, async () => {
    const deal = await insertDeal(
      ctx,
      {
        title: title ?? `${who} — допродаж`.slice(0, MAX_TITLE_LENGTH),
        ...place,
        contactId,
        organizationId,
        amount: fill?.fields.amount ?? 0,
        amountEntered: fill?.fields.amount !== undefined,
        currency: withProducts ? source.currency : undefined,
        ownerId: fill?.fields.ownerId ?? ctx.actorId,
        expectedCloseDate: fill?.fields.expectedCloseDate ?? null,
        custom: custom ?? {},
        products: [...products.lines, ...(fill?.products ?? [])],
        participants: fill?.participants ?? [],
        labels,
      },
      requirements,
    )
    if (!deal.ok) {
      // Участники новой сделки пришли в `fill`: отказ о них называет и его.
      const path = deal.details?.path
      return typeof path === 'string' && path.startsWith('participants.') ? inFill(deal) : deal
    }
    await recordChanges(ctx, { type: 'deal', id: deal.value.id }, [
      { field: 'upsellOfDealId', before: null, after: source.id },
    ])
    const notCopied: DealCopyPart[] = []
    if (organization.missed && !fill?.fields.organizationId) notCopied.push('organization')
    if (products.dropped) notCopied.push('products')
    return ok({ ...deal.value, notCopied })
  })
}

// ---- Изменение полей ------------------------------------------------------------------------

/**
 * Поля `PATCH /v1/deals/:id` (тикет crm-api/03): этап, статус, ответственного и архив он не
 * меняет — у них свои действия (ADR 0003). Основной контакт меняет: у сделки, созданной без
 * контакта, ключ иначе не мог бы его поставить (прежний запрет — отменено 2026-12-24, 13.0.5,
 * тикет crm-deals/20). Даты создания, выигрыша и проигрыша — тоже (тикет crm-deals/28).
 */
const PATCH_KEYS = [
  'title',
  'amount',
  'currency',
  'expectedCloseDate',
  'organizationId',
  'primaryContactId',
  ...DATE_KEYS,
  'custom',
] as const

/** Изменить поля сделки: только ключи `keys` тела (`PUT` — все поля, `PATCH` — PATCH_KEYS). */
async function updateDeal(
  c: Ctx,
  ctx: DealContext,
  id: string,
  keys: readonly string[] = FIELD_KEYS,
): Promise<Result<DealView>> {
  const body = await readBody(c)
  if (!body) return invalid('')
  const extra = unknownKey(body, keys)
  if (extra !== null) return invalid(extra)
  const fields = readFields(body, { existing: true })
  if (!fields.ok) return fields
  const input = fields.value
  const customInput = readCustomInput(body.custom)
  if (customInput === null) return invalid('custom')
  if (Object.keys(input).length === 0 && customInput === undefined) return invalid('')
  const changed = await editDeal(ctx, id, input, customInput)
  return input.ownerId === undefined ? viewed(ctx, changed) : assigned(ctx, changed)
}

/**
 * Что записать сделке `row`, чтобы её поля стали `input`, — с проверкой ссылок и прав: правка полей
 * (editDeal) и `fill` (placeDeal). Число — указанная сумма, в том числе ноль поверх нуля; null
 * стирает её вместе с отметкой.
 */
async function fieldsSet(
  ctx: DealContext,
  row: DealRow,
  input: DealFields,
): Promise<Result<DealSet>> {
  const set: DealSet = {}
  if (input.title !== undefined) set.title = input.title
  if (input.amount !== undefined) {
    set.amount = input.amount ?? 0
    set.amount_entered = input.amount !== null
  }
  if (input.currency !== undefined) {
    const usable = await currencyUsable(ctx.db, input.currency, row.currency)
    if (!usable.ok) return usable
    set.currency = input.currency
  }
  if (input.expectedCloseDate !== undefined) set.expected_close_date = input.expectedCloseDate
  const problem = dateStatusProblem(row.status, input)
  if (problem) return problem
  for (const [key, column] of [
    ['createdAt', 'created_at'],
    ['wonAt', 'won_at'],
    ['lostAt', 'lost_at'],
  ] as const) {
    const at = input[key]
    if (at !== undefined && !sameMoment(row[column], at)) set[column] = at
  }
  if (input.organizationId !== undefined && input.organizationId !== row.organization_id) {
    if (input.organizationId !== null && !(await organizationExists(ctx, input.organizationId))) {
      return refuse(404, 'ORGANIZATION_NOT_FOUND')
    }
    set.organization_id = input.organizationId
  }
  if (input.ownerId !== undefined && input.ownerId !== row.owner_id) {
    const owner = await resolveOwner(ctx, input.ownerId, row.owner_id)
    if (!owner.ok) return owner
    set.owner_id = owner.value
  }
  if (input.primaryContactId !== undefined && input.primaryContactId !== row.primary_contact_id) {
    if (input.primaryContactId !== null) {
      const contact = await liveContact(ctx, input.primaryContactId, 'bind')
      if (!contact.ok) return contact
      const participant = await ctx.db
        .selectFrom('deal_participant')
        .select('id')
        .where('deal_id', '=', row.id)
        .where('contact_id', '=', input.primaryContactId)
        .executeTakeFirst()
      if (participant) return refuse(409, 'CONTACT_IS_PARTICIPANT')
    }
    set.primary_contact_id = input.primaryContactId
    // Контакт выбрали руками: прежний из корзины сюда уже не вернётся (deals/dependents.ts).
    set.trashed_contact_id = null
  }
  return ok(set)
}

/** Записать разобранные поля сделки: `PUT`, `PATCH` и массовые действия (bulk-change.ts). */
export async function editDeal(
  ctx: DealContext,
  id: string,
  input: DealFields,
  customInput?: CustomValues,
): Promise<Result<DealRow>> {
  let custom: CustomWrite | undefined
  const change = async (row: DealRow): Promise<Result<DealSet | null>> => {
    if (badCloseDate(input.expectedCloseDate ?? null, row.expected_close_date)) {
      return invalid('expectedCloseDate')
    }
    const prepared = await prepareCustom(ctx, 'deal', row.custom, customInput ?? {})
    if (!prepared.ok) return prepared
    // Поле «всегда» не очищается; правка других полей старой сделки с пустым полем проходит.
    const cleared = requiredFieldsOutcome(
      await clearedRequired(ctx, 'deal', row.pipeline_id, prepared.value),
    )
    if (!cleared.ok) return cleared
    const fields = await fieldsSet(ctx, row, input)
    if (!fields.ok) return fields
    custom = prepared.value
    const set = fields.value
    if (changesCustom(custom)) set.custom = customUpdate(custom)
    // Менять нечего (например, только `custom` с теми же значениями) — сделка не трогается.
    return ok(Object.keys(set).length === 0 ? null : set)
  }
  const attempt = async () => {
    // Новый основной контакт — до строки сделки (порядок «контакт, потом сделка», тикет
    // crm-intake/12): слияние контактов держит контакт и потом пишет в его сделки.
    if (input.primaryContactId) await shareContacts(ctx.db, [input.primaryContactId])
    return changeDeal(ctx, id, change)
  }
  const changed = await (input.ownerId === undefined ? attempt() : changeOwner(ctx, attempt))
  if (changed.ok && custom) {
    await finishCustom(ctx, { type: 'deal', id: changed.value.id }, custom, { history: true })
  }
  return changed
}

// ---- Этап, статус, архив, перенос -----------------------------------------------------------

/**
 * Требования этапа (`requirements`) к сделке `deal` со значениями `custom`, которую ставят в `target`:
 * не заполнены — 422 STAGE_REQUIREMENTS_MISSING со списком, сделка остаётся на месте.
 */
async function checkRequirements(
  ctx: DealContext,
  requirements: StageRequirements,
  target: StageTarget,
  custom: CustomValues,
  deal: PlacedDeal,
): Promise<Result<null>> {
  const missing = await requirements.missingFields(ctx, target, custom, deal)
  return anyMissing(missing)
    ? refuse(422, 'STAGE_REQUIREMENTS_MISSING', { ...missingDetails(missing) })
    : ok(null)
}

/**
 * Действие с `fill`: отказ любой части откатывает и то, что уже записано (телефон контакта, строку
 * товара), а запись, занятая одновременным изменением, — повтор (changeOwner). Без `fill` — как есть.
 */
const filling = <T>(
  ctx: DealContext,
  fill: DealFill | undefined,
  act: () => Promise<Result<T>>,
): Promise<Result<T>> =>
  fill === undefined ? act() : retryBusy(ctx.db, () => rollbackOnRefusal(ctx, act))

/** Каким контакту и организации записаны поля из `fill`; нет — не записаны. */
interface FilledRecords {
  contactId?: string
  organizationId?: string
}

/** Отказ «заполнять нечего»: у сделки нет записи, поля которой прислали; назван первый из них. */
const noRecord = (fields: Record<string, unknown>, { names, custom }: RecordFill) =>
  invalid(`fill.${Object.entries(names).find(([, name]) => name in fields)?.[0] ?? custom}`)

/**
 * Поля контакта и организации из `fill` — основному контакту и организации сделки `id`: новым
 * (`primaryContactId`, `organizationId`) или нынешним. До строки сделки (порядок «ключи, контакт, потом
 * сделка», тикет crm-intake/12), поэтому нынешние читаются без блокировки. Ответ — кому записано:
 * вызывающий сверяет его с заблокированной сделкой (wroteElsewhere). `scope` — охват сделки: вне его
 * отказ даст само действие.
 */
async function fillRecords(
  ctx: DealContext,
  id: string,
  scope: Scope,
  fill: DealFill | undefined,
): Promise<Result<FilledRecords>> {
  if (!fill) return ok({})
  const { fields, contact, organization, participants = [] } = fill
  const { permissions } = ctx
  const filled: FilledRecords = {}
  if (contact || organization) {
    const deal = UUID.test(id) ? await findDeal(ctx, id, scope) : undefined
    if (!deal || deal.deleted_at !== null) return ok({})
    // Права — раньше записей сделки: иначе по коду отказа видно, есть ли у неё контакт и организация и
    // что в них. Право изменять без права смотреть роли не дают (parseRolePermissions).
    if (
      (contact && !can(permissions, 'contacts', 'edit')) ||
      (organization && !can(permissions, 'organizations', 'edit'))
    ) {
      return refuse(403, 'PERMISSION_DENIED')
    }
    if (contact) {
      const contactId = fields.primaryContactId ?? deal.primary_contact_id
      if (contactId === null) return noRecord(contact, RECORD_FILL.contact)
      const written = await fillContactFields(
        {
          ...ctx,
          ip: null,
          scope: permissions.scopes.contacts,
          dependents: NO_CONTACT_DEPENDENTS,
        },
        contactId,
        contact,
      )
      if (!written.ok) return recordRefusal(written, RECORD_FILL.contact)
      filled.contactId = contactId
    }
    if (organization) {
      const organizationId = fields.organizationId ?? deal.organization_id
      if (organizationId === null) return noRecord(organization, RECORD_FILL.organization)
      const written = await fillOrganizationFields(
        { ...ctx, ip: null },
        organizationId,
        organization,
      )
      if (!written.ok) {
        // Коды отказа организации — те же, что у сделки и контакта, кроме её неверного поля.
        const code = written.code === 'INVALID_ORGANIZATION' ? 'INVALID_DEAL' : written.code
        return recordRefusal({ ...written, code }, RECORD_FILL.organization)
      }
      filled.organizationId = organizationId
    }
  }
  const people = participants.map((person) => person.contactId)
  await shareContacts(
    ctx.db,
    fields.primaryContactId ? [fields.primaryContactId, ...people] : people,
  )
  return ok(filled)
}

/** Поля из `fill` записаны не тем контакту и организации, что у сделки: они сменились, пока её ждали. */
const wroteElsewhere = (
  { contactId, organizationId }: FilledRecords,
  current: Pick<PlacedDeal, 'primary_contact_id' | 'organization_id'>,
): boolean =>
  (contactId !== undefined && contactId !== current.primary_contact_id) ||
  (organizationId !== undefined && organizationId !== current.organization_id)

/** Что записать сделке вместе с постановкой на этап или выигрышем. */
export interface PlacedValues {
  /**
   * Значения пользовательских полей; функцией — они зависят от самой сделки (массовое действие
   * заполняет пустые, bulk-fill.ts).
   */
  custom?: CustomValues | undefined | ((row: DealRow) => Promise<CustomValues>)
  /**
   * Системные поля (тикет crm-fields/11); функцией — как `custom`: только поля самой сделки и метки, без
   * контакта, организации и участников. Повтора и отката у функции здесь нет: их даёт порция.
   */
  fill?: DealFill | undefined | ((row: DealRow) => Promise<DealFill>)
}

/** Сделка `row` после записи полей `fields` — для проверки требований этапа. */
const placedDeal = (row: DealRow, fields: DealFields): PlacedDeal => ({
  id: row.id,
  amount: row.amount,
  amount_entered: row.amount_entered || fields.amount !== undefined,
  expected_close_date: fields.expectedCloseDate ?? row.expected_close_date,
  organization_id: fields.organizationId ?? row.organization_id,
  primary_contact_id: fields.primaryContactId ?? row.primary_contact_id,
  owner_id: fields.ownerId ?? row.owner_id,
})

/**
 * Действие, которое ставит сделку на этап или выигрывает её, вместе со значениями полей из того же
 * запроса (`values`): `place` получает сделку, её пользовательские значения и системные поля после
 * записи и решает, что поменять; значения пишутся той же записью, с историей.
 */
async function placeDeal(
  ctx: DealContext,
  id: string,
  { custom: customInput, fill }: PlacedValues,
  place: (
    row: DealRow,
    custom: CustomValues,
    placed: PlacedDeal,
  ) => Promise<Result<DealSet | null>>,
): Promise<Result<DealRow>> {
  if (typeof fill === 'function') return placeFilled(ctx, id, customInput, fill, {}, place)
  return filling(ctx, fill, async () => {
    const records = await fillRecords(ctx, id, ctx.scope.write, fill)
    if (!records.ok) return records
    return placeFilled(ctx, id, customInput, fill, records.value, place)
  })
}

/** Само действие placeDeal; `records` — кому записаны поля контакта и организации из `fill`. */
async function placeFilled(
  ctx: DealContext,
  id: string,
  customInput: PlacedValues['custom'],
  fillInput: PlacedValues['fill'],
  records: FilledRecords,
  place: Parameters<typeof placeDeal>[3],
): Promise<Result<DealRow>> {
  let custom: CustomWrite | undefined
  const changed = await changeDeal(ctx, id, async (row) => {
    const fill = typeof fillInput === 'function' ? await fillInput(row) : fillInput
    const { fields = {}, products = [], labels = [], participants = [] } = fill ?? {}
    const placed = placedDeal(row, fields)
    if (wroteElsewhere(records, placed)) return refuse(503, 'RECORDS_BUSY')
    const input = typeof customInput === 'function' ? await customInput(row) : (customInput ?? {})
    const prepared = await prepareCustom(ctx, 'deal', row.custom, input)
    if (!prepared.ok) return prepared
    // Поле «всегда» не очищается ни на одном пути, как в updateDeal: проверка до `place`, потому
    // что `place` ничего не проверяет, когда сделка уже стоит там, куда её ставят (тот же этап,
    // повторный выигрыш, перенос в ту же воронку на тот же этап), а значения всё равно пишутся.
    const cleared = requiredFieldsOutcome(
      await clearedRequired(ctx, 'deal', row.pipeline_id, prepared.value),
    )
    if (!cleared.ok) return cleared
    const filled = await fieldsSet(ctx, row, fields)
    if (!filled.ok) return filled
    if (products.length > 0) {
      const lines = inFill(await addLines(ctx, row.id, products))
      if (!lines.ok) return lines
    }
    if (labels.length > 0) {
      const labelled = labelsInFill(await changeDealLabels(ctx, row.id, { add: labels }))
      if (!labelled.ok) return labelled
    }
    if (participants.length > 0) {
      const added = inFill(
        await appendParticipants(ctx, row.id, placed.primary_contact_id, participants),
      )
      if (!added.ok) return added
    }
    const set = await place(row, customAfter(row.custom, prepared.value), placed)
    if (!set.ok) return set
    custom = prepared.value
    const all: DealSet = {
      ...filled.value,
      ...(set.value ?? {}),
      ...(changesCustom(custom) ? { custom: customUpdate(custom) } : {}),
    }
    return ok(Object.keys(all).length === 0 ? null : all)
  })
  if (changed.ok && custom) {
    await finishCustom(ctx, { type: 'deal', id: changed.value.id }, custom, { history: true })
  }
  return changed
}

/** Тело действия: только ключи `keys`, `custom` (пользовательские поля) и `fill` (системные). */
async function actionBody(
  c: Ctx,
  keys: readonly string[],
): Promise<
  Result<{
    body: Record<string, unknown>
    custom: CustomValues | undefined
    fill: DealFill | undefined
  }>
> {
  const body = (await readBody(c)) ?? {}
  const extra = unknownKey(body, [...keys, 'custom', 'fill'])
  if (extra !== null) return invalid(extra)
  const custom = readCustomInput(body.custom)
  if (custom === null) return invalid('custom')
  const fill = readFill(body.fill)
  return fill.ok ? ok({ body, custom, fill: fill.value }) : fill
}

/**
 * Смена этапа в своей воронке: только этап и время смены этапа, статус и сумма — нет. Этап
 * может требовать заполненных полей (`requirements`): не заполнены — 422 со списком, сделка
 * остаётся на месте. `custom` и `fill` того же запроса учитываются и пишутся вместе со сменой.
 */
async function changeStage(
  c: Ctx,
  ctx: DealContext,
  id: string,
  requirements: StageRequirements,
): Promise<Result<DealView>> {
  const parsed = await actionBody(c, ['stageId'])
  if (!parsed.ok) return parsed
  const stageId = readUuid(parsed.value.body.stageId)
  if (stageId === undefined) return invalid('stageId')
  const changed = await placeOnStage(ctx, id, stageId, parsed.value, requirements)
  return placedView(ctx, changed, parsed.value.fill)
}

/**
 * Поставить сделку на этап её воронки вместе со значениями полей: маршрут и массовая смена этапа с
 * заполнением (bulk.ts). Сделка уже на этом этапе — пишутся только значения.
 */
export function placeOnStage(
  ctx: DealContext,
  id: string,
  stageId: string,
  values: PlacedValues,
  requirements: StageRequirements = STAGE_FIELD_REQUIREMENTS,
): Promise<Result<DealRow>> {
  return placeDeal(ctx, id, values, async (row, custom, placed) => {
    if (row.stage_id === stageId) return ok(null)
    const stage = await liveStage(ctx, row.pipeline_id, stageId)
    if (!stage.ok) return stage
    const required = await checkRequirements(ctx, requirements, stage.value, custom, placed)
    if (!required.ok) return required
    return ok({ stage_id: stageId, stage_changed_at: sql`now()` })
  })
}

/**
 * Причина и комментарий проигрыша сняты — так у открытой и выигранной сделки (проверка базы
 * deal_lost_reason, migrations/0048_deal_lost_comment.ts).
 */
const LOST_CLEARED = { lost_reason_id: null, lost_reason_text: null, lost_comment: null } as const

/**
 * Выиграть: статус, won_at; причина, комментарий проигрыша и lost_at снимаются. Этап не
 * меняется. Обязательные поля воронки — все правила «с этапа» (и «с выигрыша») и «всегда»;
 * `custom` и `placed` — как у смены этапа. `wonAt` — дата выигрыша (тикет crm-deals/28), нет — сейчас; у уже
 * выигранной меняется только она: присланная дата молча не пропадает.
 */
async function winSet(
  ctx: DealContext,
  row: DealRow,
  custom: CustomValues,
  requirements: StageRequirements,
  wonAt: string | undefined,
  placed: PlacedDeal = row,
): Promise<Result<DealSet | null>> {
  if (row.status === 'won') {
    return ok(wonAt === undefined || sameMoment(row.won_at, wonAt) ? null : { won_at: wonAt })
  }
  const target = { pipelineId: row.pipeline_id, won: true } as const
  const required = await checkRequirements(ctx, requirements, target, custom, placed)
  if (!required.ok) return required
  return ok({ status: 'won', won_at: wonAt ?? sql`now()`, lost_at: null, ...LOST_CLEARED })
}

/** `POST /v1/deals/:id/win`: winDeal. */
async function win(
  c: Ctx,
  ctx: DealContext,
  id: string,
  requirements: StageRequirements,
): Promise<Result<DealView>> {
  const parsed = await actionBody(c, ['wonAt'])
  if (!parsed.ok) return parsed
  const dates = readFields({ wonAt: parsed.value.body.wonAt })
  if (!dates.ok) return dates
  const { custom, fill } = parsed.value
  const won = await winDeal(ctx, id, dates.value.wonAt, { custom, fill, requirements })
  return placedView(ctx, won, fill)
}

/** Выиграть сделку (winSet) вместе со значениями полей: маршрут и массовое действие. */
export function winDeal(
  ctx: DealContext,
  id: string,
  wonAt: string | undefined,
  {
    requirements = STAGE_FIELD_REQUIREMENTS,
    ...values
  }: PlacedValues & { requirements?: StageRequirements } = {},
): Promise<Result<DealRow>> {
  return placeDeal(ctx, id, values, (row, custom, placed) =>
    winSet(ctx, row, custom, requirements, wonAt, placed),
  )
}

/** Причина и комментарий из тела проигрыша; поля нет — undefined, null — снять. */
export interface Loss {
  reasonId: string | null | undefined
  reasonText: string | null | undefined
  comment: string | null | undefined
}

export function readLoss(body: Record<string, unknown>): Result<Loss> {
  const { lostReasonId, lostReasonText, lostComment } = body
  const reasonId = lostReasonId == null ? lostReasonId : readUuid(lostReasonId)
  if (reasonId === undefined && lostReasonId !== undefined) return invalid('lostReasonId')
  const reasonText =
    lostReasonText == null
      ? lostReasonText
      : requiredText(lostReasonText, MAX_LOST_REASON_TEXT_LENGTH)
  if (reasonText === undefined && lostReasonText !== undefined) return invalid('lostReasonText')
  const comment =
    lostComment === undefined ? undefined : optionalText(lostComment, MAX_LOST_COMMENT_LENGTH)
  if (lostComment !== undefined && comment === undefined) return invalid('lostComment')
  if (reasonId != null && reasonText != null) {
    return refuse(422, 'LOST_REASON_CONFLICT', { path: 'lostReasonText' })
  }
  return ok({ reasonId, reasonText, comment })
}

/** Причина `reasonId` есть в справочнике проекта, и ни она, ни её группа не в архиве. */
export async function lostReasonUsable(
  db: DealContext['db'],
  reasonId: string,
): Promise<Result<null>> {
  const reason = await db
    .selectFrom('lost_reason as r')
    .innerJoin('lost_reason_group as g', 'g.id', 'r.group_id')
    .select(['r.archived_at as reason_archived', 'g.archived_at as group_archived'])
    .where('r.id', '=', reasonId)
    .executeTakeFirst()
  if (!reason) return refuse(422, 'LOST_REASON_NOT_FOUND', { path: 'lostReasonId' })
  return reason.reason_archived === null && reason.group_archived === null
    ? ok(null)
    : refuse(422, 'LOST_REASON_ARCHIVED', { path: 'lostReasonId' })
}

/**
 * Проиграть (тикеты crm-pipedrive-look/23, crm-deals/25): причина — из справочника проекта, не
 * архивная и не в архивной группе (`lostReasonId`), или свободным вводом (`lostReasonText`); обе —
 * 422 LOST_REASON_CONFLICT. Без причины — можно, если проект её не требует (настройка
 * `lostReasonRequired`, projects/settings.ts): требует — 422 LOST_REASON_REQUIRED. Этап не
 * меняется.
 *
 * Проигранной сделке можно сменить причину и комментарий, lost_at остаётся: новая причина заменяет
 * прежнюю; причина и комментарий, которых в теле нет, остаются прежними, null (у комментария и
 * пустая строка) — снимает своё поле. Повтор без причины поэтому не стирает указанную раньше.
 * Требование не даёт снять причину, а у проигранной без неё другие поля меняются свободно.
 *
 * `lostAt` — дата проигрыша (тикет crm-deals/28), нет — сейчас; у уже проигранной меняет её.
 */
async function loseSet(
  ctx: DealContext,
  row: DealRow,
  { reasonId, reasonText, comment }: Loss,
  lostAt: string | undefined,
): Promise<Result<DealSet | null>> {
  const given = reasonId != null || reasonText != null
  const wasLost = row.status === 'lost'
  // У открытой и выигранной сделки все три поля пусты (проверка базы deal_lost_reason).
  const set = {
    lost_reason_id: given || reasonId === null ? (reasonId ?? null) : row.lost_reason_id,
    lost_reason_text: given || reasonText === null ? (reasonText ?? null) : row.lost_reason_text,
    lost_comment: comment === undefined ? row.lost_comment : comment,
  } satisfies DealSet
  const withoutReason = (fields: typeof set) =>
    fields.lost_reason_id === null && fields.lost_reason_text === null
  if (withoutReason(set) && !(wasLost && withoutReason(row))) {
    const { lostReasonRequired } = await projectSettings(ctx.db, ctx.projectId)
    if (lostReasonRequired) {
      return refuse(422, 'LOST_REASON_REQUIRED', { path: 'lostReasonId' })
    }
  }
  const sameDate = lostAt === undefined || sameMoment(row.lost_at, lostAt)
  if (
    wasLost &&
    sameDate &&
    row.lost_reason_id === set.lost_reason_id &&
    row.lost_reason_text === set.lost_reason_text &&
    row.lost_comment === set.lost_comment
  ) {
    return ok(null)
  }
  if (reasonId != null && row.lost_reason_id !== reasonId) {
    const usable = await lostReasonUsable(ctx.db, reasonId)
    if (!usable.ok) return usable
  }
  if (wasLost) return ok(sameDate ? set : { ...set, lost_at: lostAt })
  return ok({ ...set, status: 'lost', lost_at: lostAt ?? sql`now()`, won_at: null })
}

/** `POST /v1/deals/:id/lose`: loseDeal. */
async function lose(c: Ctx, ctx: DealContext, id: string): Promise<Result<DealView>> {
  // null — запрос совсем без тела: проигрыш без причины. Тело не в JSON сюда не доходит — отказ
  // схемы маршрута (400 или 415), иначе присланная причина молча пропала бы.
  const body = (await readBody(c)) ?? {}
  const extra = unknownKey(body, [...LOSS_KEYS, 'lostAt'])
  if (extra !== null) return invalid(extra)
  const loss = readLoss(body)
  if (!loss.ok) return loss
  const dates = readFields({ lostAt: body.lostAt })
  if (!dates.ok) return dates
  return viewed(ctx, await loseDeal(ctx, id, loss.value, dates.value.lostAt))
}

/** Проиграть сделку (loseSet): маршрут и массовое действие. */
export function loseDeal(
  ctx: DealContext,
  id: string,
  loss: Loss,
  lostAt: string | undefined,
): Promise<Result<DealRow>> {
  return changeDeal(ctx, id, (row) => loseSet(ctx, row, loss, lostAt))
}

/**
 * Открыть заново: статус open, причина (из справочника или свободная), комментарий проигрыша,
 * won_at и lost_at снимаются (остаются в истории).
 * Сделка остаётся на своём этапе (решено без владельца — подтвердить).
 */
export function reopenDeal(ctx: DealContext, id: string): Promise<Result<DealRow>> {
  return changeDeal(ctx, id, async (row) =>
    ok(
      row.status === 'open'
        ? null
        : { status: 'open', ...LOST_CLEARED, won_at: null, lost_at: null },
    ),
  )
}

/** Архив — отметка: в любом статусе, статус и этап не меняются. */
async function setArchived(ctx: DealContext, id: string, archived: boolean) {
  const changed = await changeDeal(ctx, id, async (row) => {
    if ((row.archived_at !== null) === archived) return ok(null)
    return ok({ archived_at: archived ? sql`now()` : null })
  })
  return viewed(ctx, changed)
}

/**
 * Сменить ответственного (тикет crm-api/03): `ownerId` — участник проекта или null (общая
 * очередь). Правила — resolveOwner, как у `PUT`: себя на сделку очереди и свою сделку другому
 * участнику — без особого права, остальное — «передача сделок». Меняется только ответственный.
 */
async function assignOwner(c: Ctx, ctx: DealContext, id: string): Promise<Result<DealView>> {
  const body = await readBody(c)
  if (!body || body.ownerId === undefined) return invalid('ownerId')
  const extra = unknownKey(body, ['ownerId'])
  if (extra !== null) return invalid(extra)
  const fields = readFields({ ownerId: body.ownerId })
  if (!fields.ok) return fields
  const requested = fields.value.ownerId ?? null
  const changed = await changeOwner(ctx, () =>
    changeDeal(ctx, id, async (row) => {
      if (requested === row.owner_id) return ok(null)
      const owner = await resolveOwner(ctx, requested, row.owner_id)
      if (!owner.ok) return owner
      return ok({ owner_id: owner.value })
    }),
  )
  return assigned(ctx, changed)
}

/** Куда перенести сделку: воронка и её этап (нет — первый). */
export interface MoveTarget {
  pipelineId: string
  stageId?: string | undefined
}

/** Воронка и этап переноса из тела запроса или данных массового действия. */
export function readMoveTarget(body: Record<string, unknown>): Result<MoveTarget> {
  const pipelineId = readUuid(body.pipelineId)
  if (pipelineId === undefined) return invalid('pipelineId')
  const stageId = body.stageId === undefined ? undefined : readUuid(body.stageId)
  if (body.stageId !== undefined && stageId === undefined) return invalid('stageId')
  return ok({ pipelineId, stageId })
}

/** `POST /v1/deals/:id/move`: placeInPipeline. */
async function moveDeal(
  c: Ctx,
  ctx: DealContext,
  id: string,
  requirements: StageRequirements,
): Promise<Result<DealView>> {
  const parsed = await actionBody(c, ['pipelineId', 'stageId'])
  if (!parsed.ok) return parsed
  const target = readMoveTarget(parsed.value.body)
  if (!target.ok) return target
  const moved = await placeInPipeline(ctx, id, target.value, parsed.value, requirements)
  return placedView(ctx, moved, parsed.value.fill)
}

/**
 * Перенос в другую воронку своего проекта: выбранный этап новой воронки или её первый.
 * Требования — этапа новой воронки, по полям, видимым в ней; `values` — как у placeDeal.
 */
export function placeInPipeline(
  ctx: DealContext,
  id: string,
  { pipelineId, stageId }: MoveTarget,
  values: PlacedValues,
  requirements: StageRequirements = STAGE_FIELD_REQUIREMENTS,
): Promise<Result<DealRow>> {
  return placeDeal(ctx, id, values, async (row, custom, placed) => {
    const place = await placement(ctx, ctx.viewer.pipelines, pipelineId, stageId)
    if (!place.ok) return place
    if (place.value.pipelineId === row.pipeline_id && place.value.stageId === row.stage_id) {
      return ok(null)
    }
    const required = await checkRequirements(ctx, requirements, place.value, custom, placed)
    if (!required.ok) return required
    return ok({
      pipeline_id: place.value.pipelineId,
      stage_id: place.value.stageId,
      stage_changed_at: sql`now()`,
    })
  })
}

/**
 * «Взять в работу»: ответственный — сам пользователь, только если его ещё нет. Сделка общей
 * очереди блокируется до конца транзакции: из двух одновременных запросов второй ждёт строку, не
 * находит пустого ответственного и получает 409. Потом — участник (тикет crm-pipedrive-look/80):
 * того, кого отключили, пока запрос шёл, ответственным не сделать. Сделка в воронке, закрытой роли,
 * — 404 в обоих случаях (тикет crm-build/33).
 */
async function takeDeal(ctx: DealContext, id: string): Promise<Result<DealView>> {
  if (!UUID.test(id)) return refuse(404, 'DEAL_NOT_FOUND')
  const inPipelines = pipelineInAccess(sql.ref('deal.pipeline_id'), ctx.viewer.pipelines)
  const queued = await ctx.db
    .selectFrom('deal')
    .select('id')
    .where('id', '=', id)
    .where('owner_id', 'is', null)
    .where('deleted_at', 'is', null)
    .where('merged_into_id', 'is', null)
    .where(inPipelines)
    .forUpdate()
    .executeTakeFirst()
  if (!queued) {
    // Сделку только что взял другой — и она ушла из охвата «свои»: всё равно 409, а не 404,
    // иначе проигравший в гонке решит, что сделки нет. Ответ без данных сделки.
    const row = await ctx.db
      .selectFrom('deal')
      .select('id')
      .where('id', '=', id)
      .where('deleted_at', 'is', null)
      .where('merged_into_id', 'is', null)
      .where(inPipelines)
      .executeTakeFirst()
    return row ? refuse(409, 'DEAL_ALREADY_TAKEN') : refuse(404, 'DEAL_NOT_FOUND')
  }
  const owner = await resolveOwner(ctx, ctx.actorId, null)
  if (!owner.ok) return owner
  await ctx.db
    .updateTable('deal')
    .set({ owner_id: owner.value, updated_at: sql`now()` })
    .where('id', '=', id)
    .execute()
  await recordChanges(ctx, { type: 'deal', id }, [
    { field: 'ownerId', before: null, after: ctx.actorId },
  ])
  const row = await reloadDeal(ctx, id)
  await emitDealChanges(ctx, { ...row, owner_id: null }, row)
  return ok(await dealView(ctx, row))
}

// ---- Корзина --------------------------------------------------------------------------------

function deletedAtChange(before: Date | string | null, after: Date | string | null): FieldChange {
  const iso = (value: Date | string | null) =>
    value === null ? null : new Date(value).toISOString()
  return { field: 'deletedAt', before: iso(before), after: iso(after) }
}

/**
 * В корзину: права и охват — по `ctx`. Зовут маршрут `DELETE /v1/deals/:id` и движок отката
 * (history/undo/records.ts) с правами того, кто откатывает.
 */
export async function trashDeal(ctx: DealContext, id: string): Promise<Result<null>> {
  const found = await writableDeal(ctx, id)
  if (!found.ok) return found
  const { deleted_at } = await ctx.db
    .updateTable('deal')
    .set({ deleted_at: sql`now()`, ...trashedBy(ctx) })
    .where('id', '=', id)
    .returning('deleted_at')
    .executeTakeFirstOrThrow()
  await recordChanges(ctx, { type: 'deal', id }, [deletedAtChange(null, deleted_at)])
  return ok(null)
}

/**
 * Восстановление из корзины: основной контакт не в корзине (иначе 409 CONTACT_IN_TRASH —
 * сначала контакт; у сделки без контакта проверять нечего), этап открытой сделки действует.
 * Зовут маршрут восстановления и движок отката (history/undo/records.ts).
 */
export async function restoreDeal(ctx: DealContext, id: string): Promise<Result<DealView>> {
  // Основной контакт — до строки сделки (тикет crm-intake/12, deals/store.ts, lockDealContacts).
  if (UUID.test(id)) await lockDealContacts(ctx.db, [id.toLowerCase()])
  const found = await writableDeal(ctx, id, { inTrash: true })
  if (!found.ok) return found
  const row = found.value
  if (row.deleted_at === null) return refuse(409, 'NOT_IN_TRASH')
  if (row.primary_contact_id !== null) {
    const contact = await liveContact(ctx, row.primary_contact_id, 'any')
    if (!contact.ok) return refuse(409, 'CONTACT_IN_TRASH')
  }
  const written = await guardedWrite(ctx, () =>
    ctx.db
      .updateTable('deal')
      .set({ ...OUT_OF_TRASH, updated_at: sql`now()` })
      .where('id', '=', id)
      .execute(),
  )
  if (!written.ok) return written
  await resolveLeft(ctx.db, [row.id])
  await recordChanges(ctx, { type: 'deal', id }, [deletedAtChange(row.deleted_at, null)])
  return ok(await dealView(ctx, await reloadDeal(ctx, id)))
}

/**
 * Окончательное удаление из корзины (тикет 12): сделка уходит вместе с участниками, строками
 * товаров, заметками, файлами и историей; в журнал опасных действий — только id.
 */
async function purgeDeal(ctx: DealContext, id: string): Promise<Result<null>> {
  // Вся цепочка слитых — до строки сделки и в порядке отката слияния (тикет crm-intake/12,
  // deals/store.ts, lockDealChains): удаление стирает и строки слияний, которые откат блокирует.
  if (UUID.test(id)) await lockDealChains(ctx.db, [id.toLowerCase()])
  const found = await writableDeal(ctx, id, { inTrash: true })
  if (!found.ok) return found
  if (found.value.deleted_at === null) return refuse(409, 'NOT_IN_TRASH')
  const chain = [found.value.id, ...(await mergedDealIds(ctx.db, id, 'all'))]
  await purgeFromTrash(ctx, { type: 'deal', id }, chain)
  return ok(null)
}

// ---- Участники ------------------------------------------------------------------------------

function readRole(value: unknown): string | null | undefined {
  return value === undefined ? null : optionalText(value, MAX_ROLE_LENGTH)
}

/** Участник из запроса: контакт и кем он приходится сделке. */
interface NewParticipant {
  contactId: string
  role: string | null
}

/** Участник из объекта запроса; отказ называет поле внутри него. */
function readParticipant(body: Record<string, unknown>): Result<NewParticipant> {
  const extra = unknownKey(body, ['contactId', 'role'])
  if (extra !== null) return invalid(extra)
  const contactId = readUuid(body.contactId)
  if (contactId === undefined) return invalid('contactId')
  const role = readRole(body.role)
  return role === undefined ? invalid('role') : ok({ contactId, role })
}

/** Участники новой сделки (`participants` тела); поля нет — без них. */
function readNewParticipants(value: unknown): Result<NewParticipant[]> {
  if (value === undefined) return ok([])
  if (!Array.isArray(value) || value.length > MAX_NEW_DEAL_PARTICIPANTS) {
    return invalid('participants')
  }
  const people: NewParticipant[] = []
  for (const [index, item] of value.entries()) {
    const path = `participants.${index}`
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return invalid(path)
    const person = readParticipant(item as Record<string, unknown>)
    if (!person.ok) return invalid(`${path}.${person.details?.path}`)
    people.push(person.value)
  }
  return ok(people)
}

/**
 * Можно ли поставить `people` участниками сделки с основным контактом `primaryId` и участниками
 * `present` (у новой их нет): правила и коды — как у addParticipant, отказ называет участника
 * (`participants.1.contactId`).
 */
async function checkNewParticipants(
  ctx: DealContext,
  primaryId: string | null,
  people: readonly NewParticipant[],
  present: readonly NewParticipant[] = [],
): Promise<Result<null>> {
  const seen = new Set(present.map((person) => person.contactId))
  for (const [index, { contactId }] of people.entries()) {
    const details = { path: `participants.${index}.contactId` }
    if (contactId === primaryId) return refuse(409, 'CONTACT_IS_PRIMARY', details)
    if (seen.has(contactId)) return refuse(409, 'PARTICIPANT_EXISTS', details)
    seen.add(contactId)
    const contact = await liveContact(ctx, contactId, 'bind')
    if (!contact.ok) return { ...contact, details }
  }
  return ok(null)
}

/** Вставляет проверенных участников `people` новой сделке в их порядке. */
async function insertParticipants(
  ctx: DealContext,
  dealId: string,
  people: readonly NewParticipant[],
): Promise<void> {
  if (people.length === 0) return
  await ctx.db
    .insertInto('deal_participant')
    .values(
      people.map(({ contactId, role }, index) => ({
        project_id: ctx.projectId,
        deal_id: dealId,
        contact_id: contactId,
        role,
        // Участники стоят по времени добавления, а у одной вставки оно общее.
        created_at: sql<string>`now() + ${index} * interval '1 microsecond'`,
        created_by: ctx.actorId,
      })),
    )
    .execute()
}

/** Участники из `fill` — заблокированной сделке `dealId`, к имеющимся; в истории — одной строкой. */
async function appendParticipants(
  ctx: DealContext,
  dealId: string,
  primaryId: string | null,
  people: readonly NewParticipant[],
): Promise<Result<null>> {
  const before = await ctx.db
    .selectFrom('deal_participant')
    .select(['contact_id as contactId', 'role'])
    .where('deal_id', '=', dealId)
    .orderBy('created_at')
    .orderBy('contact_id')
    .execute()
  const checked = await checkNewParticipants(ctx, primaryId, people, before)
  if (!checked.ok) return checked
  await insertParticipants(ctx, dealId, people)
  await recordChanges(ctx, { type: 'deal', id: dealId }, [
    { field: 'participants', before, after: [...before, ...people] },
  ])
  return ok(null)
}

/** Изменение участников сделки: «было → стало» всем списком (поле participants). */
async function changeParticipants(
  ctx: DealContext,
  id: string,
  change: (row: DealRow) => Promise<Result<unknown>>,
): Promise<Result<DealView>> {
  const found = await writableDeal(ctx, id)
  if (!found.ok) return found
  const before = await dealView(ctx, found.value)
  const changed = await change(found.value)
  if (!changed.ok) return changed
  const after = await dealView(ctx, found.value)
  await recordChanges(ctx, { type: 'deal', id }, diffFields(before, after, ['participants']))
  return ok(after)
}

async function addParticipant(c: Ctx, ctx: DealContext, id: string): Promise<Result<DealView>> {
  const body = await readBody(c)
  const person = body ? readParticipant(body) : invalid('')
  if (!person.ok) return person
  const { contactId, role } = person.value
  // Контакт — до строки сделки (порядок «контакт, потом сделка», тикет crm-intake/12): слияние
  // контактов держит контакт FOR UPDATE и потом пишет в его сделки.
  await shareContacts(ctx.db, [contactId])
  return changeParticipants(ctx, id, async (row) => {
    if (row.primary_contact_id === contactId) return refuse(409, 'CONTACT_IS_PRIMARY')
    const contact = await liveContact(ctx, contactId, 'bind')
    if (!contact.ok) return contact
    try {
      await inSavepoint(ctx.db, () =>
        ctx.db
          .insertInto('deal_participant')
          .values({
            project_id: ctx.projectId,
            deal_id: row.id,
            contact_id: contactId,
            role,
            created_by: ctx.actorId,
          })
          .execute(),
      )
    } catch (error) {
      if (sqlState(error) === '23505') return refuse(409, 'PARTICIPANT_EXISTS')
      throw error
    }
    return ok(null)
  })
}

async function updateParticipant(
  c: Ctx,
  ctx: DealContext,
  id: string,
  contactId: string,
): Promise<Result<DealView>> {
  const body = await readBody(c)
  if (!body || body.role === undefined || unknownKey(body, ['role']) !== null) {
    return invalid('role')
  }
  const role = readRole(body.role)
  if (role === undefined) return invalid('role')
  return changeParticipants(ctx, id, async (row) => {
    const updated = UUID.test(contactId)
      ? await ctx.db
          .updateTable('deal_participant')
          .set({ role })
          .where('deal_id', '=', row.id)
          .where('contact_id', '=', contactId)
          .executeTakeFirst()
      : undefined
    return updated && updated.numUpdatedRows > 0n ? ok(null) : refuse(404, 'PARTICIPANT_NOT_FOUND')
  })
}

async function removeParticipant(
  ctx: DealContext,
  id: string,
  contactId: string,
): Promise<Result<DealView>> {
  return changeParticipants(ctx, id, async (row) => {
    const removed = UUID.test(contactId)
      ? await ctx.db
          .deleteFrom('deal_participant')
          .where('deal_id', '=', row.id)
          .where('contact_id', '=', contactId)
          .executeTakeFirst()
      : undefined
    return removed && removed.numDeletedRows > 0n ? ok(null) : refuse(404, 'PARTICIPANT_NOT_FOUND')
  })
}

// ---- Чтение ---------------------------------------------------------------------------------

/** Запись истории сделки «было → стало». */
export interface DealHistoryEntry {
  id: string
  occurredAt: string
  /** Кто изменил; null — ключ API (`actorApiKeyId`) или система. */
  actorId: string | null
  actorName: string | null
  /** Ключ API, который изменил (тикет crm-pipedrive-look/42); null — не ключ. */
  actorApiKeyId: string | null
  field: string
  before: unknown
  after: unknown
  /**
   * Запись истории сделки, слитой в эту (тикет crm-intake/02): экран помечает её «зі злитої
   * угоди». null — своя запись.
   */
  mergedDealId: string | null
}

/**
 * Сделка для чтения: в охвате чтения, не в корзине. Слитая — 404 DEAL_MERGED с id оставшейся
 * (merge/merged.ts, mergedRefusal), иначе 404 DEAL_NOT_FOUND.
 */
async function visibleDeal(ctx: DealContext, id: string): Promise<Result<DealRow>> {
  if (!UUID.test(id)) return refuse(404, 'DEAL_NOT_FOUND')
  const row = await findDeal(ctx, id, ctx.scope.read)
  if (row && row.deleted_at === null) return ok(row)
  if (row) return refuse(404, 'DEAL_NOT_FOUND')
  return (
    (await mergedRefusal(ctx.db, 'deal', id.toLowerCase(), ctx.scope.read, ctx.viewer)) ??
    refuse(404, 'DEAL_NOT_FOUND')
  )
}

/**
 * История сделки: новые сверху, `?limit=` — 1…200, по умолчанию 50. Вместе с историей сделок,
 * слитых в эту (их строки change_log не переносятся): `mergedDealId` у таких записей.
 */
async function dealHistory(c: Ctx, ctx: DealContext, id: string) {
  const limit = readLimit(c.req.query('limit'))
  if (limit === undefined) return invalid('limit')
  const deal = await visibleDeal(ctx, id)
  if (!deal.ok) return deal
  const merged = await mergedDealIds(ctx.db, deal.value.id, ctx.viewer.pipelines)
  // Изменения пользовательских полей — только тех, что роль видит (тикет crm-fields/03).
  const customFields = await visibleHistoryFields(ctx, 'deal')
  const rows = await ctx.db
    .selectFrom('change_log as l')
    .leftJoin('user as u', 'u.id', 'l.actor_id')
    .select([
      'l.id',
      'l.occurred_at',
      'l.actor_id',
      'u.name',
      'l.actor_api_key_id',
      'l.field',
      'l.before',
      'l.after',
      'l.entity_id',
    ])
    .where('l.entity_type', '=', 'deal')
    .where('l.entity_id', 'in', [deal.value.id, ...merged])
    .where((eb) =>
      eb.or([
        eb('l.field', 'not like', `${CUSTOM_HISTORY_PREFIX}%`),
        ...(customFields.length === 0 ? [] : [eb('l.field', 'in', customFields)]),
      ]),
    )
    .where(historyLinksOpenDeal(ctx.viewer.pipelines))
    .orderBy('l.occurred_at', 'desc')
    .orderBy('l.id', 'desc')
    .limit(limit)
    .execute()
  return ok(
    rows.map(
      (r): DealHistoryEntry => ({
        id: r.id,
        occurredAt: new Date(r.occurred_at).toISOString(),
        actorId: r.actor_id,
        actorName: r.name,
        actorApiKeyId: r.actor_api_key_id,
        field: r.field,
        before: r.before,
        after: r.after,
        mergedDealId: r.entity_id === deal.value.id ? null : r.entity_id,
      }),
    ),
  )
}

// ---- Маршруты -------------------------------------------------------------------------------

const respond = <T>(c: Ctx, outcome: Result<T>, status: 200 | 201 = 200) =>
  outcome.ok ? c.json(outcome.value as object, status) : fail(c, outcome)

/**
 * Ответ маршрута `openapi()`: его форму описывает схема маршрута (deals/openapi.ts), а
 * собирают — те же respond и fail, что у маршрутов сессии. Типы Hono RPC клиент сделок не
 * использует (apps/web ходит своим fetch), поэтому ответ не сверяется с типом схемы.
 */
const typed = (res: Response) => res as never

/**
 * Маршруты сделок: `/v1/deals`. `stageRequirements` — какие поля нужны, чтобы поставить сделку
 * на этап или выиграть (по умолчанию — обязательные поля, свои и системные).
 */
export function dealsRoutes({
  stageRequirements = STAGE_FIELD_REQUIREMENTS,
}: {
  stageRequirements?: StageRequirements
} = {}) {
  const edit = requirePermission('deals', 'edit')
  const view = requirePermission('deals', 'view')
  // Маршруты, открытые ключу API (тикет crm-api/03), — `openapi()` с keyRoute (deals/openapi.ts):
  // отметка «доступно ключу», схема запроса и описание OpenAPI. Их же вызывает сессия
  // пользователя. Остальные — только по сессии: ключ получает 403 API_KEY_NOT_ALLOWED.
  // Порядок регистрации — порядок разбора: `owners` — до `/:id`.
  const id = (c: Ctx) => c.req.param('id') ?? ''
  const app = new OpenAPIHono<PermissionsEnv>()
  // Канбан и списки (тикет 11).
  app.openapi(
    listDealsRoute,
    async (c) => typed(respond(c, await listDeals(c, await dealContext(c)))),
    dealInputHook,
  )
  app.get('/owners', view, async (c) => {
    const mode = c.req.query('for') ?? 'filter'
    if (mode !== 'filter' && mode !== 'write') return fail(c, invalid('for'))
    const withDisabled = c.req.query('withDisabled') === 'true'
    return respond(c, ok(await dealOwners(await dealContext(c), mode, withDisabled)))
  })
  app.openapi(
    getDealRoute,
    async (c) => {
      const ctx = await dealContext(c)
      const row = await visibleDeal(ctx, id(c))
      if (!row.ok) return typed(fail(c, row))
      return typed(c.json<DealView>(await dealView(ctx, row.value)))
    },
    dealInputHook,
  )
  app.get('/:id/history', requirePermission('deals', 'view'), async (c) =>
    respond(c, await dealHistory(c, await dealContext(c), c.req.param('id'))),
  )
  app.openapi(
    createDealRoute,
    async (c) =>
      typed(respond(c, await createDeal(c, await dealContext(c), stageRequirements), 201)),
    dealInputHook,
  )
  // Все поля, в том числе ответственный и основной контакт, — для карточки сделки apps/web.
  app.put('/:id', edit, async (c) =>
    respond(c, await updateDeal(c, await dealContext(c), c.req.param('id'))),
  )
  app.openapi(
    patchDealRoute,
    async (c) => typed(respond(c, await updateDeal(c, await dealContext(c), id(c), PATCH_KEYS))),
    dealInputHook,
  )
  app.openapi(
    stageRoute,
    async (c) =>
      typed(respond(c, await changeStage(c, await dealContext(c), id(c), stageRequirements))),
    dealInputHook,
  )
  app.openapi(
    ownerRoute,
    async (c) => typed(respond(c, await assignOwner(c, await dealContext(c), id(c)))),
    dealInputHook,
  )
  app.openapi(
    winRoute,
    async (c) => typed(respond(c, await win(c, await dealContext(c), id(c), stageRequirements))),
    dealInputHook,
  )
  app.openapi(
    loseRoute,
    async (c) => typed(respond(c, await lose(c, await dealContext(c), id(c)))),
    dealInputHook,
  )
  app.openapi(
    reopenRoute,
    async (c) => {
      const ctx = await dealContext(c)
      return typed(respond(c, await viewed(ctx, await reopenDeal(ctx, id(c)))))
    },
    dealInputHook,
  )
  app.openapi(
    archiveRoute,
    async (c) => typed(respond(c, await setArchived(await dealContext(c), id(c), true))),
    dealInputHook,
  )
  app.openapi(
    unarchiveRoute,
    async (c) => typed(respond(c, await setArchived(await dealContext(c), id(c), false))),
    dealInputHook,
  )
  app.openapi(
    moveRoute,
    async (c) =>
      typed(respond(c, await moveDeal(c, await dealContext(c), id(c), stageRequirements))),
    dealInputHook,
  )
  // Метки на сделке по одной (тикет crm-pipedrive-look/42, deals/labels.ts).
  const labelId = (c: Ctx) => c.req.param('labelId') ?? ''
  app.openapi(
    putDealLabelRoute,
    async (c) => {
      const ctx = await dealContext(c)
      return typed(respond(c, await viewed(ctx, await putDealLabel(ctx, id(c), labelId(c)))))
    },
    dealInputHook,
  )
  app.openapi(
    deleteDealLabelRoute,
    async (c) => {
      const ctx = await dealContext(c)
      return typed(respond(c, await viewed(ctx, await deleteDealLabel(ctx, id(c), labelId(c)))))
    },
    dealInputHook,
  )
  app.post('/:id/take', edit, async (c) =>
    respond(c, await takeDeal(await dealContext(c), c.req.param('id'))),
  )
  app.openapi(
    upsellRoute,
    async (c) =>
      typed(respond(c, await createUpsell(c, await dealContext(c), id(c), stageRequirements), 201)),
    dealInputHook,
  )
  app.openapi(
    duplicateRoute,
    async (c) => typed(respond(c, await duplicateDeal(c, await dealContext(c), id(c)), 201)),
    dealInputHook,
  )
  // Корзина (тикет crm-integrations-api/30): убрать и вернуть может и ключ, стереть — только сессия.
  app.openapi(
    trashDealRoute,
    async (c) => {
      const outcome = await trashDeal(await dealContext(c), id(c))
      return typed(outcome.ok ? c.body(null, 204) : fail(c, outcome))
    },
    dealInputHook,
  )
  app.openapi(
    restoreDealRoute,
    async (c) => typed(respond(c, await restoreDeal(await dealContext(c), id(c)))),
    dealInputHook,
  )
  app.delete('/:id/permanent', requirePermission('trash', 'delete'), async (c) => {
    const id = c.req.param('id')
    const outcome = await purgeDeal(await dealContext(c), id)
    if (!outcome.ok) return fail(c, outcome)
    await recordInRequest(c, { action: 'deal.purged', entity: { type: 'deal', id } })
    return c.body(null, 204)
  })
  const contactId = (c: Ctx) => c.req.param('contactId') ?? ''
  app.openapi(
    addParticipantRoute,
    async (c) => typed(respond(c, await addParticipant(c, await dealContext(c), id(c)), 201)),
    dealInputHook,
  )
  app.openapi(
    updateParticipantRoute,
    async (c) =>
      typed(respond(c, await updateParticipant(c, await dealContext(c), id(c), contactId(c)))),
    dealInputHook,
  )
  app.openapi(
    removeParticipantRoute,
    async (c) => {
      const outcome = await removeParticipant(await dealContext(c), id(c), contactId(c))
      return typed(outcome.ok ? c.body(null, 204) : fail(c, outcome))
    },
    dealInputHook,
  )
  const lineId = (c: Ctx) => c.req.param('lineId') ?? ''
  app.openapi(
    addDealProductRoute,
    async (c) => typed(respond(c, await addLine(c, await dealContext(c), id(c)), 201)),
    dealInputHook,
  )
  app.openapi(
    updateDealProductRoute,
    async (c) => typed(respond(c, await updateLine(c, await dealContext(c), id(c), lineId(c)))),
    dealInputHook,
  )
  app.openapi(
    deleteDealProductRoute,
    async (c) => {
      const outcome = await removeLine(await dealContext(c), id(c), lineId(c))
      return typed(outcome.ok ? c.body(null, 204) : fail(c, outcome))
    },
    dealInputHook,
  )
  app.post('/:id/apply-products-total', edit, async (c) => {
    const ctx = await dealContext(c)
    const changed = await changeDeal(ctx, id(c), (row) => productsTotalChange(ctx, row))
    return respond(c, await viewed(ctx, changed))
  })
  return app
}

/**
 * Агрегаты колонок канбана: `/v1/pipelines/:id/aggregates` (монтируется рядом с воронками).
 * Маршрут только для сессии (без apiKeyRoute) и вне описания OpenAPI; «сегодня» для курса НБУ —
 * дата в часовом поясе проекта (тикет crm-rates/02).
 */
export function pipelineAggregatesRoutes() {
  return new Hono<PermissionsEnv>().get(
    '/:id/aggregates',
    requirePermission('deals', 'view'),
    async (c) => {
      const ctx = await dealContext(c)
      return respond(c, await dealAggregates(c, ctx, c.req.param('id'), await projectToday(ctx)))
    },
  )
}
