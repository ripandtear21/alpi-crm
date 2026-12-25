import type { Database } from '@alpi/db'
import { type FilterError, parseFilter, type RequiredFieldsMissing } from '@alpi/shared'
import { type Kysely, sql, type Transaction } from 'kysely'
import { applied, parsedParams, problemFrom } from '../bulk/refusals.ts'
import {
  type BulkAction,
  type BulkContext,
  BulkRecordError,
  BulkSelectionError,
} from '../bulk/registry.ts'
import { type ChangeAuthor, type FieldChange, recordChanges } from '../change-log/record.ts'
import { emitDealChanges } from '../events/deal-events.ts'
import { anyMissing, missingDetails } from '../fields/requirements.ts'
import { parseNewFilter } from '../filters/compile.ts'
import { catalogFor, loadFilterCatalog } from '../filters/custom.ts'
import { roomForSets } from '../http/query-limit.ts'
import { isUserId, lockActiveMember } from '../members/active-member.ts'
import { lockDealsWithTasks, moveDealTasks } from '../tasks/deal-transfer.ts'
import { projectTimezone, zonesOf } from '../time-zone/zones.ts'
import { dealsWhere } from './board.ts'
import { bulkValuesProblem, emptyValues, readBulkValues } from './bulk-fill.ts'
import { placeOnStage } from './deals.ts'
import { dealColumns, dealInScope, personInScope, pipelineInAccess } from './scope.ts'
import { STAGE_FIELD_REQUIREMENTS } from './stage-requirements.ts'
import { dealContextOf, dealTriggerCode } from './store.ts'

// Массовые действия списка сделок (тикет crm-deals/12) на каркасе тикета 04 (bulk/runner.ts:
// порции, прогресс, журнал ошибок, права заново на каждой порции): архивировать, вернуть из
// архива, передать (другому ответственному или в общую очередь), сменить этап в пределах
// воронки, удалить в корзину. Выбор — список id или фильтр списка (формат packages/shared/src/
// filters): фильтр разворачивается той же функцией выдачи, что у списка и канбана
// (deals/board.ts, dealsWhere), с охватом чтения инициатора. Менять можно только сделки в
// охвате изменения: остальные каркас пишет в журнал операции (OUT_OF_SCOPE) и не трогает.
// Каждое изменение пишется в историю сделки «было → стало» и даёт события (events/deal-events.ts)
// с автором — инициатором операции. Запускает только человек (ADR 0003). С передачей переходят и
// открытые задачи прежнего ответственного (tasks/deal-transfer.ts); новому — одно уведомление в
// конце операции (bulk/runner.ts). Остальные массовые действия (выиграть, проиграть, метка, поле,
// перенос…) — bulk-change.ts.
// Смена этапа с `custom` или `fill` заполняет пустые обязательные поля (тикет crm-deals/35,
// bulk-fill.ts) и идёт тем же путём, что карточка; без них — прежний короткий путь.

export const DEAL_BULK_ACTIONS = {
  archive: 'deals.archive',
  unarchive: 'deals.unarchive',
  assign: 'deals.assign',
  stage: 'deals.stage',
  trash: 'deals.trash',
} as const

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Сделки по фильтру списка: охват чтения инициатора, без корзины, архив — по фильтру. */
async function selectByFilter(
  trx: Transaction<Database>,
  filter: Record<string, unknown>,
  ctx: BulkContext,
): Promise<string[]> {
  // Пользовательские поля — те, что инициатор видит сейчас (тикет crm-fields/07). Условие по
  // полю, которое с запуска ушло в архив или стало скрытым, не отбрасывается молча (выбор стал
  // бы шире), а останавливает операцию.
  const custom = await loadFilterCatalog(trx, ctx.access.permissions, 'deal')
  const parsed = parseFilter('deals', filter, custom)
  // Фильтр проверен при запуске (validate) тем же каталогом; сюда неверный попадает, только
  // если поле фильтра с запуска стало недоступно или строку bulk_job меняли в обход API.
  if (!parsed.ok) {
    throw new BulkSelectionError(`массовая операция сделок: ${filterProblem(parsed.error)}`)
  }
  // Права инициатора — и для охвата задач в условиях по теме и результату задачи (crm-filters/03).
  const viewer = {
    actorId: ctx.initiatorId,
    scope: ctx.access.permissions.scopes.deals,
    viewer: ctx.viewer,
    permissions: ctx.access.permissions,
  }
  // «Сегодня» фильтра — день того, кто запустил, в поясе запуска: он записан в операции, и смена
  // настройки после запуска выбор не меняет (тикет crm-build/34).
  const zones = ctx.zones ?? zonesOf(await projectTimezone(trx, ctx.projectId), null)
  const filters = {
    status: 'any',
    archived: 'any',
    filter: parsed.filter,
    custom,
    zones,
  } as const
  await roomForSets(trx)
  const rows = await trx
    .selectFrom('deal')
    .select('deal.id')
    .where((eb) => dealsWhere(eb, viewer, filters, undefined))
    .orderBy('deal.id')
    .execute()
  return rows.map((row) => row.id)
}

/**
 * Сделки из `ids`, которые инициатор может менять: охват изменения, не в корзине, не слиты. Все они
 * заблокированы по порядку id до первой записи порции (тикет crm-build/25): сама порция идёт в
 * порядке выбора (список — новые первыми), и по одной сделке сцеплялась бы с тем, кто идёт по id
 * (задача field-index, jobs/field-index.ts). Дождавшись чужой записи, база проверяет условия заново.
 */
async function writable(
  trx: Transaction<Database>,
  ids: readonly string[],
  ctx: BulkContext,
): Promise<ReadonlySet<string>> {
  if (ids.length === 0) return new Set()
  const rows = await trx
    .selectFrom('deal')
    .select('id')
    .where('id', 'in', [...ids])
    .where('deleted_at', 'is', null)
    .where('merged_into_id', 'is', null)
    .where(dealInScope(dealColumns(), ctx.access.permissions.scopes.deals.write, ctx.viewer))
    .orderBy('id')
    .forUpdate()
    .execute()
  return new Set(rows.map((row) => row.id))
}

/** Что получает проверка запуска (bulk/registry.ts, validate). */
export type BulkInput = Parameters<NonNullable<BulkAction['validate']>>[0]

const filterProblem = (error: FilterError) => `фильтр: ${error.path || 'корень'} — ${error.message}`

/**
 * Проверка фильтра при запуске — целиком, с каталогом пользовательских полей, которые инициатор
 * видит. Скрытое от его роли поле и неизвестный код дают один и тот же ответ («неизвестное
 * поле»): ответ не выдаёт, что скрытое поле есть. Выбор записей (selectByFilter) проверяет
 * фильтр ещё раз на момент старта: поле могли убрать в архив или скрыть после запуска.
 */
export async function validateFilter(
  input: Omit<BulkInput, 'params' | 'projectId'>,
): Promise<string | null> {
  if (input.filter === undefined) return null
  const custom = await catalogFor(input.db, input.permissions, 'deal', JSON.stringify(input.filter))
  const parsed = await parseNewFilter(input.db, 'deals', input.filter, custom)
  return parsed.ok ? null : filterProblem(parsed.error)
}

/**
 * Сделка под блокировкой до конца порции; в корзине или слита с другой (пока шла операция) —
 * ошибка.
 */
async function lockDeal(trx: Transaction<Database>, id: string) {
  const deal = await trx
    .selectFrom('deal')
    .select([
      'project_id',
      'pipeline_id',
      'stage_id',
      'status',
      'lost_reason_id',
      'owner_id',
      'primary_contact_id',
      'organization_id',
      'expected_close_date',
      'amount',
      'amount_entered',
      'archived_at',
      'deleted_at',
      'custom',
      'merged_into_id',
    ])
    .where('id', '=', id)
    .forUpdate()
    .executeTakeFirst()
  if (!deal || deal.deleted_at !== null || deal.merged_into_id !== null) {
    throw new BulkRecordError('DEAL_NOT_FOUND')
  }
  return { ...deal, id }
}

const iso = (value: Date | string | null) => (value === null ? null : new Date(value).toISOString())

/** Автор изменений и событий операции — её инициатор. */
function initiator(trx: Kysely<Database>, projectId: string, ctx: BulkContext): ChangeAuthor {
  return { db: trx, projectId, actorId: ctx.initiatorId }
}

async function log(
  trx: Kysely<Database>,
  projectId: string,
  ctx: BulkContext,
  id: string,
  changes: FieldChange[],
) {
  await recordChanges(initiator(trx, projectId, ctx), { type: 'deal', id }, changes)
}

/** Общее у действий: выбор по фильтру и охват изменения. */
export const dealBulkBase = {
  select: selectByFilter,
  inScope: writable,
} satisfies Pick<BulkAction, 'select' | 'inScope'>

export const archiveDeals: BulkAction = {
  ...dealBulkBase,
  requires: { resource: 'deals', action: 'edit' },
  validate: validateFilter,
  async apply(trx, id, ctx) {
    const deal = await lockDeal(trx, id)
    if (deal.archived_at !== null) return
    const { archived_at } = await trx
      .updateTable('deal')
      .set({ archived_at: sql`now()`, updated_at: sql`now()` })
      .where('id', '=', id)
      .returning('archived_at')
      .executeTakeFirstOrThrow()
    await log(trx, deal.project_id, ctx, id, [
      { field: 'archivedAt', before: null, after: iso(archived_at) },
    ])
    await emitDealChanges(initiator(trx, deal.project_id, ctx), deal, { ...deal, archived_at })
  },
}

export const unarchiveDeals: BulkAction = {
  ...dealBulkBase,
  requires: { resource: 'deals', action: 'edit' },
  validate: validateFilter,
  async apply(trx, id, ctx) {
    const deal = await lockDeal(trx, id)
    if (deal.archived_at === null) return
    await trx
      .updateTable('deal')
      .set({ archived_at: null, updated_at: sql`now()` })
      .where('id', '=', id)
      .execute()
    await log(trx, deal.project_id, ctx, id, [
      { field: 'archivedAt', before: iso(deal.archived_at), after: null },
    ])
    await emitDealChanges(initiator(trx, deal.project_id, ctx), deal, {
      ...deal,
      archived_at: null,
    })
  },
}

/**
 * Текст ошибки записи о незаполненных обязательных полях: коды системных и видимых роли своих, скрытые
 * — числом (`details` отказа, fields/requirements.ts). У других отказов текста нет: хватает кода.
 */
export function requirementsText(code: string, details: unknown): string | undefined {
  if (code !== 'STAGE_REQUIREMENTS_MISSING' && code !== 'REQUIRED_FIELDS_MISSING') return undefined
  const {
    fields: custom,
    hiddenCount,
    system = [],
    records = [],
  } = details as RequiredFieldsMissing
  const fields = [
    ...system.map((field) => field.code),
    ...records.map((field) => `${field.entity}Custom.${field.code}`),
    ...custom,
  ]
  const hidden = hiddenCount > 0 ? `скрытых полей: ${hiddenCount}` : ''
  return `не заполнены обязательные поля этапа: ${[fields.join(', '), hidden].filter(Boolean).join('; ')}`
}

/** Новый ответственный: id участника или null — общая очередь. */
function readOwner(params: Record<string, unknown>): string | null | undefined {
  const { ownerId } = params
  return ownerId === null || isUserId(ownerId) ? ownerId : undefined
}

export const assignDeals: BulkAction = {
  ...dealBulkBase,
  // Передача — «массовые операции» плюс «передача сделок» (тикет 12).
  requires: { resource: 'deals', action: 'edit' },
  alsoRequires: 'transfer_deals',
  async validate({ params, ...input }) {
    if (readOwner(params) === undefined) return 'ожидается ownerId — участник проекта или null'
    return validateFilter(input)
  },
  async inScope(trx, ids, ctx) {
    // Новый ответственный — тоже в охвате изменения: тимлид передаёт только внутри команды.
    const owner = readOwner(ctx.params)
    if (owner === undefined) return new Set()
    if (!personInScope(owner, ctx.access.permissions.scopes.deals.write, ctx.viewer)) {
      return new Set()
    }
    const allowed = await writable(trx, ids, ctx)
    // В общую очередь задачи не переходят: держать их незачем.
    if (owner !== null) await lockDealsWithTasks(trx, [...allowed], owner)
    return allowed
  },
  async apply(trx, id, ctx) {
    const owner = readOwner(ctx.params)
    if (owner === undefined) throw new Error('массовая передача: неверные параметры')
    const deal = await lockDeal(trx, id)
    if (deal.owner_id === owner) return
    if (owner !== null && !(await lockActiveMember(trx, owner))) {
      throw new BulkRecordError('OWNER_NOT_MEMBER', 'получатель не участник проекта')
    }
    await trx
      .updateTable('deal')
      .set({ owner_id: owner, updated_at: sql`now()` })
      .where('id', '=', id)
      .execute()
    await log(trx, deal.project_id, ctx, id, [
      { field: 'ownerId', before: deal.owner_id, after: owner },
    ])
    const author = initiator(trx, deal.project_id, ctx)
    await emitDealChanges(author, deal, { ...deal, owner_id: owner })
    await moveDealTasks(author, id, deal.owner_id, owner)
  },
}

function readStage(params: Record<string, unknown>): string | undefined {
  const { stageId } = params
  return typeof stageId === 'string' && UUID.test(stageId) ? stageId.toLowerCase() : undefined
}

export const changeDealsStage: BulkAction = {
  ...dealBulkBase,
  requires: { resource: 'deals', action: 'edit' },
  async validate({ params, ...input }) {
    if (readStage(params) === undefined) return 'ожидается stageId — этап воронки'
    const values = readBulkValues(params)
    if (!values.ok) return problemFrom(values)
    return (await bulkValuesProblem(input, values.value)) ?? validateFilter(input)
  },
  async apply(trx, id, ctx) {
    const stageId = readStage(ctx.params)
    if (stageId === undefined) throw new Error('массовая смена этапа: неверные параметры')
    const values = parsedParams(readBulkValues(ctx.params))
    const deal = await lockDeal(trx, id)
    // Сделке, которая уже на этом этапе, значения нужны тоже: так же заполняет и перенос.
    if (deal.stage_id === stageId && values === undefined) return
    const stage = await trx
      .selectFrom('stage')
      .select(['pipeline_id', 'deleted_at'])
      .where('id', '=', stageId)
      // Этап скрытой воронки — как несуществующий (тикет crm-build/33).
      .where(pipelineInAccess(sql.ref('pipeline_id'), ctx.viewer.pipelines))
      .executeTakeFirst()
    if (!stage || stage.deleted_at !== null) throw new BulkRecordError('STAGE_NOT_FOUND')
    // Смена этапа — только в пределах воронки сделки; перенос между воронками — своё действие
    // (deals.move, bulk-change.ts).
    if (stage.pipeline_id !== deal.pipeline_id) {
      throw new BulkRecordError('STAGE_NOT_IN_PIPELINE', 'этап другой воронки')
    }
    const who = { ...ctx, projectId: deal.project_id, actorId: ctx.initiatorId }
    const card = dealContextOf(trx, who)
    if (values !== undefined) {
      applied(await placeOnStage(card, id, stageId, emptyValues(card, values)), requirementsText)
      return
    }
    // Обязательные поля этапа (тикет crm-fields/04) — та же проверка, что у смены этапа в API:
    // сделка с незаполненным полем не меняется, а попадает в журнал ошибок операции. Поля
    // скрытых от инициатора групп — только числом. Системные поля (тикет crm-fields/11) — так же.
    const missing = await STAGE_FIELD_REQUIREMENTS.missingFields(
      card,
      { pipelineId: deal.pipeline_id, stageId },
      deal.custom,
      deal,
    )
    if (anyMissing(missing)) {
      const code = 'STAGE_REQUIREMENTS_MISSING'
      throw new BulkRecordError(code, requirementsText(code, missingDetails(missing)))
    }
    try {
      await trx
        .updateTable('deal')
        .set({ stage_id: stageId, stage_changed_at: sql`now()`, updated_at: sql`now()` })
        .where('id', '=', id)
        .execute()
    } catch (error) {
      const code = dealTriggerCode(error)
      throw code === undefined ? error : new BulkRecordError(code)
    }
    await log(trx, deal.project_id, ctx, id, [
      { field: 'stageId', before: deal.stage_id, after: stageId },
    ])
    await emitDealChanges(initiator(trx, deal.project_id, ctx), deal, {
      ...deal,
      stage_id: stageId,
    })
  },
}

export const trashDeals: BulkAction = {
  ...dealBulkBase,
  // Удаление в корзину — «массовые операции» плюс «сделки: удалять».
  requires: { resource: 'deals', action: 'delete' },
  validate: validateFilter,
  async apply(trx, id, ctx) {
    const deal = await lockDeal(trx, id)
    const { deleted_at } = await trx
      .updateTable('deal')
      .set({ deleted_at: sql`now()`, deleted_by: ctx.initiatorId })
      .where('id', '=', id)
      .returning('deleted_at')
      .executeTakeFirstOrThrow()
    await log(trx, deal.project_id, ctx, id, [
      { field: 'deletedAt', before: null, after: iso(deleted_at) },
    ])
  },
}

/** Действия тикета 12 для реестра массовых операций (index.ts). */
export const DEAL_BULK_REGISTRY: ReadonlyArray<readonly [string, BulkAction]> = [
  [DEAL_BULK_ACTIONS.archive, archiveDeals],
  [DEAL_BULK_ACTIONS.unarchive, unarchiveDeals],
  [DEAL_BULK_ACTIONS.assign, assignDeals],
  [DEAL_BULK_ACTIONS.stage, changeDealsStage],
  [DEAL_BULK_ACTIONS.trash, trashDeals],
]
