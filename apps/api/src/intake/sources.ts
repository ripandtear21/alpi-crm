import type { Database } from '@alpi/db'
import {
  can,
  fieldGroupAccess,
  INTAKE_FIELD_KEYS,
  type IntakeSourceField,
  type IntakeSourceFieldInput,
  type IntakeSourceKeys,
  type IntakeSourceSummary,
  type IntakeSourcesErrorCode,
  type IntakeSourceUpdateInput,
  type IntakeSourceWithKey,
  isCurrencyCode,
  isIntakeDealMode,
  isIntakeDealTarget,
  MAX_INTAKE_FIELD_KEY_LENGTH,
  MAX_INTAKE_SOURCE_FIELDS,
  MAX_INTAKE_SOURCE_NAME_LENGTH,
  mapsIntakeTarget,
  type ProjectCurrencies,
  parseRegistration,
  type RolePermissions,
} from '@alpi/shared'
import { Hono } from 'hono'
import { type Kysely, sql } from 'kysely'
import { recordInRequest } from '../audit/record.ts'
import {
  type Ctx,
  fail,
  type Outcome,
  ok,
  readBody,
  readLimit,
  refuse,
  requiredText,
  UUID,
} from '../contacts/http.ts'
import { projectCurrencies } from '../currencies/store.ts'
import { pipelineInAccess } from '../deals/scope.ts'
import { groupVisible } from '../fields/access.ts'
import { omitFromIdempotentReplay } from '../http/idempotency.ts'
import { type PermissionsEnv, requirePermission } from '../middleware/permissions.ts'
import { findActivePipeline } from '../pipelines/access.ts'
import { inSavepoint, sqlState } from '../roles/roles.ts'
import { selectMappings } from './deal-fields.ts'
import { mappingView, seesDealFields } from './field-view.ts'
import { inboundPage, parseJson, REGISTRATION_CHANNEL } from './journal.ts'
import { issueIntakeKey } from './key.ts'
import { unlinkedViewsPage } from './unlinked-views.ts'

// Управление источниками регистраций проекта (тикет crm-intake/03): `/v1/intake-sources`
// (снаружи — /api/v1/intake-sources). Только по сессии пользователя: маршруты без отметки
// apiKeyRoute, ключ API получает 403 API_KEY_NOT_ALLOWED.
//
// - Список — право «интеграции: смотреть»; создать — «интеграции: создавать»; сменить ключ,
//   настройку, отключить и включить снова — «интеграции: изменять».
// - Ключ — только в ответе на создание и смену ключа; в базе — отпечаток и первые 12 символов.
//   В журнал (intake_source.*) и в повтор по Idempotency-Key ключ не попадает.
// - Смена ключа — новый ключ, старый перестаёт работать сразу; у отключённого источника тоже
//   (источник остаётся отключённым). Отключённый источник можно включить снова (решено без
//   владельца — подтвердить). Строка не удаляется: регистрации и журналы ссылаются на неё.
// - Настройка — название, воронка, этап новой сделки (тикет crm-intake/16), куда идёт регистрация
//   (dealMode, тикет crm-intake/13) и соответствия «ключ заявки → поле сделки» — меняется в любой
//   момент, без смены ключа, и действует на следующие регистрации: прежние сделки остаются, где
//   были. Тот же выбор ещё раз — 200 без записи в журнал проекта.
// - Соответствие с полем, группа которого скрыта от роли, показано без названия поля (field-view.ts)
//   и сохраняется, пока его не уберут; новое — только с полем, которое роль видит и
//   сама может менять: иначе источником можно было бы писать туда, куда самому нельзя. Список заменяется
//   целиком, поэтому с ним приходят id прежних: в базе уже другие — 409, чужая правка не пропадает.
// - Соответствие с полем самой сделки (`target`, тикет crm-intake/18) — то же правило: сумму, дату и
//   метки направляет тот, кто меняет сделки, организацию — тот, кто может и создавать организации
//   (mapsIntakeTarget).
// - Валюта числа, в котором она не названа: у суммы обязательна, у своего денежного поля — по желанию
//   (тикет crm-build/42), остальные поля её не принимают. Выбирается только действующая валюта проекта.
// - Источник с воронкой, закрытой роли, — как несуществующий (тикет crm-build/33): его настройка и
//   журнал называют скрытую воронку и её сделки. Сам приём воронками роли не ограничен.

type Result<T> = Outcome<T, IntakeSourcesErrorCode>

const invalid = (path: string) => refuse(400, 'INVALID_INTAKE_SOURCE', { path })

/** SQLSTATE unique_violation: название занято другим источником проекта. */
const UNIQUE_VIOLATION = '23505'

function selectSources(db: Kysely<Database>) {
  return db
    .selectFrom('intake_source as s')
    .innerJoin('pipeline as p', (join) =>
      join.onRef('p.id', '=', 's.pipeline_id').onRef('p.project_id', '=', 's.project_id'),
    )
    .innerJoin('user as u', 'u.id', 's.created_by')
    .leftJoin('user as d', 'd.id', 's.disabled_by')
    .leftJoin('stage as st', 'st.id', 's.stage_id')
    .select([
      's.id',
      's.name',
      's.pipeline_id',
      'p.name as pipeline_name',
      's.stage_id',
      'st.name as stage_name',
      'st.deleted_at as stage_deleted_at',
      's.key_prefix',
      's.deal_mode',
      's.created_at',
      's.created_by',
      'u.name as created_by_name',
      's.last_used_at',
      's.disabled_at',
      's.disabled_by',
      'd.name as disabled_by_name',
    ])
}

type SourceRow = Awaited<ReturnType<ReturnType<typeof selectSources>['executeTakeFirstOrThrow']>>

const iso = (value: Date | string | null) => (value === null ? null : new Date(value).toISOString())

function sourceSummary(row: SourceRow, fields: IntakeSourceField[]): IntakeSourceSummary {
  return {
    id: row.id,
    name: row.name,
    pipeline: { id: row.pipeline_id, name: row.pipeline_name },
    stage:
      row.stage_id === null
        ? null
        : {
            id: row.stage_id,
            name: row.stage_name ?? '',
            deleted: row.stage_deleted_at !== null,
          },
    dealMode: row.deal_mode,
    fields,
    keyPrefix: row.key_prefix,
    createdAt: new Date(row.created_at).toISOString(),
    createdBy: { id: row.created_by, name: row.created_by_name },
    lastUsedAt: iso(row.last_used_at),
    disabledAt: iso(row.disabled_at),
    disabledBy:
      row.disabled_by === null ? null : { id: row.disabled_by, name: row.disabled_by_name ?? '' },
  }
}

/** Источники для ответа: соответствия — глазами роли с правами `permissions`. */
async function summaries(
  db: Kysely<Database>,
  permissions: RolePermissions,
  rows: SourceRow[],
): Promise<IntakeSourceSummary[]> {
  if (rows.length === 0) return []
  const mappings = await selectMappings(
    db,
    rows.map((row) => row.id),
  )
  return rows.map((row) =>
    sourceSummary(
      row,
      mappings
        .filter((mapping) => mapping.intake_source_id === row.id)
        .map((mapping) => mappingView(permissions, mapping)),
    ),
  )
}

/** Права роли запроса: requirePermission маршрута уже загрузил её. */
const permissionsOf = (c: Ctx) => c.get('access').permissions

async function sourceById(c: Ctx, id: string): Promise<IntakeSourceSummary> {
  const db = c.get('db')
  const row = await selectSources(db).where('s.id', '=', id).executeTakeFirstOrThrow()
  const [source] = await summaries(db, permissionsOf(c), [row])
  if (!source) throw new Error('источник не прочитан')
  return source
}

/**
 * Подробности записи журнала: название, воронка, этап и куда идёт регистрация, без ключа.
 * Соответствия — ключами заявки и id полей: название скрытого поля в журнал проекта не попадает. Поле
 * самой сделки — его именем в API. Валюта — у всех, где она выбрана.
 */
async function auditDetails(c: Ctx, source: IntakeSourceSummary) {
  const mappings = await selectMappings(c.get('db'), [source.id])
  return {
    name: source.name,
    pipeline: source.pipeline,
    stage: source.stage && { id: source.stage.id, name: source.stage.name },
    dealMode: source.dealMode,
    fields: mappings.map(({ key, field_id: fieldId, target, currency }) => ({
      key,
      ...(target === null ? { fieldId } : { target }),
      ...(currency && { currency }),
    })),
  }
}

/** Пользователь запроса: источниками управляют только по сессии. */
function sessionUser(c: Ctx): string {
  const actor = c.get('actor')
  if (actor.type !== 'user') throw new Error('источниками управляет только пользователь')
  return actor.userId
}

const isUuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value)

/** Действующая воронка `id`, открытая роли запроса. */
const activePipeline = (c: Ctx, id: string) =>
  findActivePipeline(c.get('db'), permissionsOf(c).pipelines, id)

async function createSource(c: Ctx): Promise<Result<IntakeSourceWithKey>> {
  const body = await readBody(c)
  if (!body) return invalid('')
  const extra = Object.keys(body).find((key) => !['name', 'pipelineId', 'dealMode'].includes(key))
  if (extra !== undefined) return invalid(extra)
  const name = requiredText(body.name, MAX_INTAKE_SOURCE_NAME_LENGTH)
  if (name === undefined) return invalid('name')
  if (!isUuid(body.pipelineId)) return invalid('pipelineId')
  const pipelineId = body.pipelineId
  const dealMode = body.dealMode === undefined ? 'open_deal' : body.dealMode
  if (!isIntakeDealMode(dealMode)) return invalid('dealMode')

  const db = c.get('db')
  // Воронка — своего проекта (row-level security) и не в архиве: в архивную воронку новые
  // сделки приёма не ставятся (решено без владельца — подтвердить).
  if (!(await activePipeline(c, pipelineId))) return refuse(422, 'PIPELINE_NOT_FOUND')

  const userId = sessionUser(c)
  const issued = issueIntakeKey()
  let id: string
  try {
    ;({ id } = await inSavepoint(db, () =>
      db
        .insertInto('intake_source')
        .values({
          project_id: c.get('projectId'),
          name,
          pipeline_id: pipelineId,
          deal_mode: dealMode,
          key_hash: issued.hash,
          key_prefix: issued.shownPrefix,
          created_by: userId,
        })
        .returning('id')
        .executeTakeFirstOrThrow(),
    ))
  } catch (error) {
    if (sqlState(error) === UNIQUE_VIOLATION) return refuse(409, 'INTAKE_SOURCE_NAME_TAKEN')
    throw error
  }
  const source = await sourceById(c, id)
  await recordInRequest(c, {
    action: 'intake_source.created',
    entity: { type: 'intake_source', id },
    details: await auditDetails(c, source),
  })
  return ok({ source, key: issued.key })
}

/** Условие на `intake_source`: воронка источника открыта роли. */
const openSource = (c: Ctx) =>
  pipelineInAccess(sql.ref('intake_source.pipeline_id'), permissionsOf(c).pipelines)

/** Источник `id`, заблокированный до конца транзакции. */
async function lockSource(c: Ctx, id: string): Promise<Result<{ disabled: boolean }>> {
  if (!UUID.test(id)) return refuse(404, 'INTAKE_SOURCE_NOT_FOUND')
  const row = await c
    .get('db')
    .selectFrom('intake_source')
    .select(['id', 'disabled_at'])
    .where('id', '=', id)
    .where(openSource(c))
    .forUpdate()
    .executeTakeFirst()
  return row ? ok({ disabled: row.disabled_at !== null }) : refuse(404, 'INTAKE_SOURCE_NOT_FOUND')
}

async function reissueKey(c: Ctx, id: string): Promise<Result<IntakeSourceWithKey>> {
  const locked = await lockSource(c, id)
  if (!locked.ok) return locked
  const db = c.get('db')
  const issued = issueIntakeKey()
  await db
    .updateTable('intake_source')
    .set({ key_hash: issued.hash, key_prefix: issued.shownPrefix })
    .where('id', '=', id)
    .execute()
  const source = await sourceById(c, id)
  await recordInRequest(c, {
    action: 'intake_source.key_reissued',
    entity: { type: 'intake_source', id },
    details: await auditDetails(c, source),
  })
  return ok({ source, key: issued.key })
}

/** Соответствия из тела; null — не та форма. Ключ не обрезается: у ключей `extra` бывает пробел. */
function readFields(value: unknown): IntakeSourceFieldInput[] | null {
  if (!Array.isArray(value) || value.length > MAX_INTAKE_SOURCE_FIELDS) return null
  const fields: IntakeSourceFieldInput[] = []
  for (const item of value as unknown[]) {
    if (typeof item !== 'object' || item === null) return null
    const { id, key, fieldId, target, currency } = item as Record<string, unknown>
    if (id !== undefined) {
      if (!isUuid(id) || Object.keys(item).length !== 1) return null
      fields.push({ id: id.toLowerCase() })
      continue
    }
    if (typeof key !== 'string' || key.trim() === '') return null
    if (key.length > MAX_INTAKE_FIELD_KEY_LENGTH) return null
    if (target !== undefined) {
      if (!isIntakeDealTarget(target)) return null
      if (target === 'amount') {
        if (!isCurrencyCode(currency) || Object.keys(item).length !== 3) return null
        fields.push({ key, target, currency })
      } else {
        if (Object.keys(item).length !== 2) return null
        fields.push({ key, target })
      }
      continue
    }
    if (!isUuid(fieldId)) return null
    const mapping = { key, fieldId: fieldId.toLowerCase() }
    const size = Object.keys(item).length
    if (currency === undefined && size === 2) fields.push(mapping)
    else if (isCurrencyCode(currency) && size === 3) fields.push({ ...mapping, currency })
    else return null
  }
  return fields
}

function readChange(body: Record<string, unknown>): Result<IntakeSourceUpdateInput> {
  const known = ['name', 'pipelineId', 'stageId', 'dealMode', 'fields', 'fieldsBefore']
  const extra = Object.keys(body).find((key) => !known.includes(key))
  if (extra !== undefined) return invalid(extra)
  if (Object.keys(body).length === 0) return invalid('')
  const change: IntakeSourceUpdateInput = {}
  if (body.name !== undefined) {
    const name = requiredText(body.name, MAX_INTAKE_SOURCE_NAME_LENGTH)
    if (name === undefined) return invalid('name')
    change.name = name
  }
  if (body.pipelineId !== undefined) {
    if (!isUuid(body.pipelineId)) return invalid('pipelineId')
    change.pipelineId = body.pipelineId.toLowerCase()
  }
  if (body.stageId !== undefined) {
    if (body.stageId !== null && !isUuid(body.stageId)) return invalid('stageId')
    change.stageId = body.stageId?.toLowerCase() ?? null
  }
  if (body.dealMode !== undefined) {
    if (!isIntakeDealMode(body.dealMode)) return invalid('dealMode')
    change.dealMode = body.dealMode
  }
  if (body.fields !== undefined) {
    const fields = readFields(body.fields)
    if (fields === null) return invalid('fields')
    change.fields = fields
  }
  // Список заменяется целиком, поэтому без прежнего списка он не принимается.
  if ((body.fields === undefined) !== (body.fieldsBefore === undefined)) {
    return invalid('fieldsBefore')
  }
  if (body.fieldsBefore !== undefined) {
    if (!Array.isArray(body.fieldsBefore) || !body.fieldsBefore.every(isUuid)) {
      return invalid('fieldsBefore')
    }
    change.fieldsBefore = body.fieldsBefore.map((id) => id.toLowerCase())
  }
  return ok(change)
}

/**
 * Воронка и этап после изменения. Проверяется только то, что меняют: источник с воронкой в архиве
 * или с удалённым этапом можно править дальше. Другая воронка без этапа — её первый этап.
 */
async function nextPlace(
  c: Ctx,
  before: IntakeSourceSummary,
  change: IntakeSourceUpdateInput,
): Promise<Result<{ pipelineId: string; stageId: string | null }>> {
  const pipelineId = change.pipelineId ?? before.pipeline.id
  const moved = pipelineId !== before.pipeline.id
  if (moved && !(await activePipeline(c, pipelineId))) return refuse(422, 'PIPELINE_NOT_FOUND')
  const current = moved ? null : (before.stage?.id ?? null)
  const stageId = change.stageId === undefined ? current : change.stageId
  if (stageId !== null && stageId !== current) {
    const stage = await c
      .get('db')
      .selectFrom('stage')
      .select('id')
      .where('id', '=', stageId)
      .where('pipeline_id', '=', pipelineId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    if (!stage) return refuse(422, 'STAGE_NOT_FOUND')
  }
  return ok({ pipelineId, stageId })
}

/** Проверяет новый список соответствий и отдаёт нынешний тип каждого поля из него. */
async function checkFields(
  c: Ctx,
  before: readonly IntakeSourceField[],
  input: readonly IntakeSourceFieldInput[],
): Promise<Result<Map<string, string>>> {
  const db = c.get('db')
  const permissions = permissionsOf(c)
  const kept = input.flatMap((item) => ('id' in item ? [item.id] : []))
  if (new Set(kept).size !== kept.length || !kept.every((id) => before.some((f) => f.id === id))) {
    return invalid('fields')
  }
  if (input.some((item) => 'target' in item && !mapsIntakeTarget(permissions, item.target))) {
    return refuse(403, 'PERMISSION_DENIED')
  }
  // Правка строки приходит новой строкой вместо прежней: её валюта у того же поля — не выбор, годится и
  // архивная.
  const replaced = before
    .filter((f) => !kept.includes(f.id))
    .map((f) => `${f.target ?? f.field?.id} ${f.currency}`)
  // Список блокируется целиком и по коду, как у архива и удаления (currencies.ts): по одной валюте в
  // порядке строк запрос и архив ждали бы друг друга. Прежние валюты — тоже: при записи строки внешний
  // ключ возьмёт и их.
  const currencies: ProjectCurrencies = input.some((item) => 'currency' in item && item.currency)
    ? await projectCurrencies(db, { lock: true })
    : new Map()
  // Плохих валют несколько — отвечает первая по порядку строк.
  for (const item of input) {
    if (!('currency' in item) || !item.currency) continue
    const to = 'target' in item ? item.target : item.fieldId
    const same = replaced.indexOf(`${to} ${item.currency}`)
    if (same !== -1) {
      replaced.splice(same, 1)
      continue
    }
    const listed = currencies.get(item.currency)
    if (!listed) return invalid('fields')
    if (listed.archived) return refuse(422, 'CURRENCY_ARCHIVED')
  }
  const fieldIds = input.flatMap((item) => ('fieldId' in item ? [item.fieldId] : []))
  const fields =
    fieldIds.length === 0
      ? []
      : await db
          .selectFrom('field_definition')
          .select(['id', 'type', 'group_id'])
          .where('id', 'in', fieldIds)
          .where('entity', '=', 'deal')
          .where('archived_at', 'is', null)
          .where('purge_requested_at', 'is', null)
          .execute()
  const types = new Map<string, string>()
  for (const field of fields) {
    const group = { id: field.group_id, entity: 'deal' } as const
    if (!seesDealFields(permissions) || !groupVisible(permissions, group)) continue
    // Поле, которое роль сама менять не может, через источник заполнять нельзя тоже.
    if (!can(permissions, 'deals', 'edit') || fieldGroupAccess(permissions, group) !== 'edit') {
      return refuse(403, 'PERMISSION_DENIED')
    }
    types.set(field.id, field.type)
  }
  const unknown = fieldIds.find((id) => !types.has(id))
  if (unknown !== undefined) return refuse(422, 'FIELD_NOT_FOUND', { fieldId: unknown })
  // После проверки прав: тип поля, скрытого от роли, отказ не выдаёт.
  const misplaced = input.some(
    (item) => 'fieldId' in item && item.currency && types.get(item.fieldId) !== 'money',
  )
  return misplaced ? invalid('fields') : ok(types)
}

/**
 * Заменяет соответствия источника списком `input`: названные по `id` остаются как есть, остальные
 * прежние удаляются, новые запоминают тип поля `types`.
 */
async function saveFields(
  c: Ctx,
  sourceId: string,
  before: readonly IntakeSourceField[],
  input: readonly IntakeSourceFieldInput[],
  types: ReadonlyMap<string, string>,
): Promise<void> {
  const db = c.get('db')
  const kept = input.flatMap((item) => ('id' in item ? [item.id] : []))
  const removed = before.map((f) => f.id).filter((id) => !kept.includes(id))
  if (removed.length > 0) {
    await db.deleteFrom('intake_source_field').where('id', 'in', removed).execute()
  }
  for (const [position, item] of input.entries()) {
    if ('id' in item) {
      await db
        .updateTable('intake_source_field')
        .set({ position })
        .where('id', '=', item.id)
        .where('position', '<>', position)
        .execute()
      continue
    }
    const field =
      'target' in item
        ? { field_id: null, field_type: null, target: item.target }
        : { field_id: item.fieldId, field_type: types.get(item.fieldId) ?? '' }
    await db
      .insertInto('intake_source_field')
      .values({
        project_id: c.get('projectId'),
        intake_source_id: sourceId,
        position,
        key: item.key,
        ...field,
        currency: 'currency' in item ? (item.currency ?? null) : null,
      })
      .execute()
  }
}

async function updateSource(c: Ctx, id: string): Promise<Result<IntakeSourceSummary>> {
  const body = await readBody(c)
  if (!body) return invalid('')
  const change = readChange(body)
  if (!change.ok) return change
  const locked = await lockSource(c, id)
  if (!locked.ok) return locked
  const db = c.get('db')
  const before = await sourceById(c, id)
  const beforeDetails = await auditDetails(c, before)
  const place = await nextPlace(c, before, change.value)
  if (!place.ok) return place
  const { name = before.name, dealMode = before.dealMode, fields, fieldsBefore } = change.value
  if (fieldsBefore && fieldsBefore.join() !== before.fields.map((field) => field.id).join()) {
    return refuse(409, 'INTAKE_SOURCE_FIELDS_CHANGED')
  }
  const types = await checkFields(c, before.fields, fields ?? [])
  if (!types.ok) return types
  try {
    await inSavepoint(db, async () => {
      await db
        .updateTable('intake_source')
        .set({
          name,
          pipeline_id: place.value.pipelineId,
          stage_id: place.value.stageId,
          deal_mode: dealMode,
        })
        .where('id', '=', before.id)
        .execute()
      if (fields) await saveFields(c, before.id, before.fields, fields, types.value)
    })
  } catch (error) {
    if (sqlState(error) === UNIQUE_VIOLATION) return refuse(409, 'INTAKE_SOURCE_NAME_TAKEN')
    throw error
  }
  const source = await sourceById(c, id)
  const details = { before: beforeDetails, after: await auditDetails(c, source) }
  if (JSON.stringify(details.before) !== JSON.stringify(details.after)) {
    await recordInRequest(c, {
      action: 'intake_source.updated',
      entity: { type: 'intake_source', id: source.id },
      details,
    })
  }
  return ok(source)
}

/** Сколько последних заявок источника смотреть ради подсказки ключей. */
const KEY_SAMPLE = 50

/**
 * Ключи из последних заявок источника — подсказка для соответствий: только имена, без значений.
 * Берутся из журнала входящих, то есть не старше 30 дней.
 */
async function recentKeys(db: Kysely<Database>, sourceId: string): Promise<string[]> {
  const rows = await db
    .selectFrom('inbound_request')
    .select('body')
    .where('intake_source_id', '=', sourceId)
    .where('channel', '=', REGISTRATION_CHANNEL)
    .orderBy('received_at', 'desc')
    .orderBy('id', 'desc')
    .limit(KEY_SAMPLE)
    .execute()
  const keys = new Set<string>()
  for (const row of rows) {
    const body = parseJson(row.body)
    // Разбор приёма: ключи без NUL и половинок символов — такие же, как в `extra` заявки.
    const parsed = parseRegistration(body)
    if (!parsed.ok) continue
    const fixed = Object.keys(body as object).filter((key) => INTAKE_FIELD_KEYS.includes(key))
    for (const key of [...fixed, ...Object.keys(parsed.value.extra)]) {
      if (key.trim() !== '' && key.length <= MAX_INTAKE_FIELD_KEY_LENGTH) keys.add(key)
    }
  }
  return [...keys].sort((a, b) => a.localeCompare(b))
}

async function setDisabled(
  c: Ctx,
  id: string,
  disable: boolean,
): Promise<Result<IntakeSourceSummary>> {
  const locked = await lockSource(c, id)
  if (!locked.ok) return locked
  if (locked.value.disabled === disable) {
    return refuse(409, disable ? 'INTAKE_SOURCE_DISABLED' : 'INTAKE_SOURCE_ENABLED')
  }
  const db = c.get('db')
  await db
    .updateTable('intake_source')
    .set(
      disable
        ? { disabled_at: sql`now()`, disabled_by: sessionUser(c) }
        : { disabled_at: null, disabled_by: null },
    )
    .where('id', '=', id)
    .execute()
  const source = await sourceById(c, id)
  await recordInRequest(c, {
    action: disable ? 'intake_source.disabled' : 'intake_source.enabled',
    entity: { type: 'intake_source', id },
    details: await auditDetails(c, source),
  })
  return ok(source)
}

async function sourceExists(c: Ctx, id: string): Promise<boolean> {
  if (!UUID.test(id)) return false
  const row = await c
    .get('db')
    .selectFrom('intake_source')
    .select('id')
    .where('id', '=', id)
    .where(openSource(c))
    .executeTakeFirst()
  return row !== undefined
}

/** Маршруты источников регистраций: `/v1/intake-sources`. */
export function intakeSourcesRoutes() {
  const respond = <T>(c: Ctx, outcome: Result<T>, status: 200 | 201 = 200) =>
    outcome.ok ? c.json(outcome.value as object, status) : fail(c, outcome)
  // Создание и смена ключа показывают ключ один раз: повтор с тем же Idempotency-Key отдаёт
  // ответ без него (http/idempotency.ts, omitFromIdempotentReplay); ответ не кэшируется.
  return (
    new Hono<PermissionsEnv>()
      .get('/', requirePermission('integrations', 'view'), async (c) => {
        const rows = await selectSources(c.get('db'))
          .where(pipelineInAccess(sql.ref('s.pipeline_id'), permissionsOf(c).pipelines))
          .orderBy(sql`s.disabled_at is not null`)
          .orderBy('s.created_at', 'desc')
          .orderBy('s.id')
          .execute()
        return c.json<IntakeSourceSummary[]>(await summaries(c.get('db'), permissionsOf(c), rows))
      })
      .post('/', requirePermission('integrations', 'create'), async (c) => {
        omitFromIdempotentReplay(c, ['key'])
        c.header('cache-control', 'no-store')
        return respond(c, await createSource(c), 201)
      })
      .patch('/:id', requirePermission('integrations', 'edit'), async (c) =>
        respond(c, await updateSource(c, c.req.param('id'))),
      )
      .post('/:id/reissue-key', requirePermission('integrations', 'edit'), async (c) => {
        omitFromIdempotentReplay(c, ['key'])
        c.header('cache-control', 'no-store')
        return respond(c, await reissueKey(c, c.req.param('id')))
      })
      .post('/:id/disable', requirePermission('integrations', 'edit'), async (c) =>
        respond(c, await setDisabled(c, c.req.param('id'), true)),
      )
      .post('/:id/enable', requirePermission('integrations', 'edit'), async (c) =>
        respond(c, await setDisabled(c, c.req.param('id'), false)),
      )
      .get('/:id/keys', requirePermission('integrations', 'view'), async (c) => {
        const id = c.req.param('id')
        const db = c.get('db')
        if (!(await sourceExists(c, id))) return fail(c, refuse(404, 'INTAKE_SOURCE_NOT_FOUND'))
        return c.json<IntakeSourceKeys>({ keys: await recentKeys(db, id) })
      })
      // Журнал входящих источника (тикет crm-intake/06): новые сверху, с телом запроса; фильтр
      // `?outcome=accepted|repeat|error`, курсор `?cursor=`, размер `?limit=`.
      .get('/:id/requests', requirePermission('integrations', 'view'), async (c) => {
        const id = c.req.param('id')
        const db = c.get('db')
        if (!(await sourceExists(c, id))) return fail(c, refuse(404, 'INTAKE_SOURCE_NOT_FOUND'))
        const limit = readLimit(c.req.query('limit'))
        const cursor = c.req.query('cursor')
        const outcome = c.req.query('outcome')
        const page =
          limit === undefined
            ? null
            : await inboundPage(db, permissionsOf(c), id, {
                limit,
                ...(cursor === undefined ? {} : { cursor }),
                ...(outcome === undefined ? {} : { outcome }),
              })
        if (!page) return fail(c, refuse(400, 'INVALID_INBOUND_QUERY'))
        return c.json(page)
      })
      // Просмотры вебинара без клиента (тикет crm-intake/17): новые сверху, `?cursor=`, `?limit=`.
      .get('/:id/unlinked-views', requirePermission('integrations', 'view'), async (c) => {
        const id = c.req.param('id')
        const db = c.get('db')
        if (!(await sourceExists(c, id))) return fail(c, refuse(404, 'INTAKE_SOURCE_NOT_FOUND'))
        const limit = readLimit(c.req.query('limit'))
        const cursor = c.req.query('cursor')
        const page =
          limit === undefined
            ? null
            : await unlinkedViewsPage(db, id, {
                limit,
                ...(cursor === undefined ? {} : { cursor }),
              })
        if (!page) return fail(c, refuse(400, 'INVALID_INBOUND_QUERY'))
        return c.json(page)
      })
  )
}
