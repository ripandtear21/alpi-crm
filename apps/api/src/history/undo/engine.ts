import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { Database } from '@alpi/db'
import {
  hasStandalone,
  UNDO_WINDOW_DAYS,
  type UndoCounts,
  type UndoErrorCode,
  type UndoLaterEdit,
  type UndoPreviewField,
} from '@alpi/shared'
import { type Kysely, sql, type Transaction } from 'kysely'
import { audit } from '../../audit/record.ts'
import { isTaskAction, TASK_ACTION_PREFIX } from '../../bulk/registry.ts'
import type { BulkJobMessage } from '../../bulk/runner.ts'
import { CREATED_FIELD, DELETED_FIELD } from '../../change-log/record.ts'
import { loadMemberAccess, type MemberAccess } from '../../roles/access.ts'
import { PROJECT_TEAMS, resolveViewer } from '../../roles/scope.ts'
import { describeOperation, type UndoTarget } from '../operation.ts'
import type {
  UndoContext,
  UndoEntityHandler,
  UndoFieldState,
  UndoFieldValue,
  UndoRegistry,
} from './registry.ts'
import { countItems, type PlannedItem, withoutClosedDeals, writeItems } from './report.ts'
import { returningFromTrash } from './returning.ts'
import {
  STATE_FIELDS,
  sameValue,
  type UndoneEdits,
  type UndoneRows,
  undoneEdits,
} from './undone.ts'

// Движок отката операций истории (тикет crm-history/03; .scratch/crm-history/spec.md, «Как идёт
// откат», «Права»; ADR 0003, 0006). Получает, что откатить (операцию или ключ и период) и кто
// откатывает; отдаёт предпросмотр или запускает откат фоновой задачей исполнителя массовых
// операций (действие `history.undo`, action.ts). Маршруты — тикеты 04 и 05.
//
// - Какие записи — из history_operation_record откатываемых операций (не из change_log:
//   окончательное удаление стирает историю записи, а затронутое остаётся).
// - Поле возвращается к `before` первой строки истории откатываемых операций, если после последней их
//   строки по этому полю нет строк других операций или ручных правок (строки самого отката — не
//   чужие); иначе — CHANGED_AFTER с автором и временем самой поздней такой строки (по истории, а не
//   сравнением значений — решено без владельца, подтвердить). Чужая правка между двумя изменениями
//   ключа — такой же конфликт, если она поставила другое значение, чем было до ключа; вернула
//   прежнее — не конфликт (тикет 16, пункт 10; правило одно для всех полей). У массовой операции
//   строка поля записи одна, «между» у неё не бывает.
// - Операция, которую отменили после откатываемых, и её отмена — не чужая правка там, где отчёт
//   отмены говорит «повернуто» (та же запись, то же поле), а значение сейчас — то, что оставили
//   откатываемые (undone.ts; тикет crm-history/17). Так отмена А, Б, В в обратном порядке возвращает
//   состояние до А. Неотменённое, пропущенное и записанное мимо истории мешает как прежде.
// - Запись целиком: нет строки — PURGED, а удалённая окончательно самими откатываемыми операциями
//   (строка истории `deleted` заметки ключа, записанная до тикета 12) — NOT_UNDOABLE; вне прав — NO_PERMISSION; слита —
//   MERGED; в корзине не из-за откатываемых операций — TRASHED_AFTER. Созданная операцией — в
//   корзину, если после создания её никто не правил: ни строки истории записи, ни правки сверх
//   истории (обработчик, editAfter) не от откатываемых операций и не от самого отката — от
//   человека, другого ключа, того же ключа вне периода, источника регистраций, массовой
//   операции, другого отката, системы (ответ владельца 1 от 2026-12-02, тикет 11); правка,
//   которую саму отменили (undone.ts), — не правка; иначе
//   CHANGED_AFTER_CREATE с автором и временем самой поздней правки. Созданная, которую в корзину
//   положили сами откатываемые операции (`deletedAt` в их строках, без конфликта по нему), —
//   «повернуто» без действия: она уже там (тикет 13). Изменённую запись, которая до операций была в
//   корзине, которую человек вернул, а операции убрали снова, откат не трогает: CHANGED_AFTER на
//   запись целиком. Остальная изменённая запись — по полям; поле, которого
//   обработчик не знает (у заметки — прежние `updatedAt`), — NOT_UNDOABLE на поле.
// - Сверяемые поля (registry.ts, `inspected`; тикеты 15, 16 — key-undo/) — строже: значение,
//   которое разошлось с последней строкой операций (записали мимо истории), — CHANGED_AFTER без
//   автора; поля больше нет или оно недоступно — его отказ, даже если значение разошлось; прежнего значения в истории нет — NOT_UNDOABLE; отказ обработчика —
//   REFUSED на поле. Связанные поля (сумма и валюта) возвращаются или пропускаются вместе, и
//   правка одного из них — конфликт обоих, даже если откатываемые операции его не меняли. Такое
//   поле пары сверяется со своей последней строкой истории; нет строк — сверить не с чем.
// - Предпросмотр и откат считают одними функциями (planRecords, settlePlans): числа совпадают на
//   неизменённых данных; откат ещё выполняет план и пишет отчёт (units.ts) — отказ одной записи
//   (REFUSED) не останавливает остальные.

/**
 * Код действия отката в реестре массовых операций. Здесь, а не в action.ts: движок ставит
 * задачу, action.ts её выполняет.
 */
export const HISTORY_UNDO_ACTION = 'history.undo'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Порядок видов записей при откате: сначала то, что лежит внутри сделки, потом сделки, потом
 * контакты и организации — созданный операцией контакт уходит в корзину после её сделок. Отдельные
 * задачи — последними.
 */
const ENTITY_ORDER = [
  'deal_product',
  'note',
  'file',
  'deal',
  'contact',
  'organization',
  'task',
  // Справочники — последними: записи к этому времени уже вернули прежние значения.
  'field_option',
  'product',
  'deal_label',
  'task_result',
  'contact_language',
]

/** Записей в одном расчёте предпросмотра (как порция отката). */
const PLAN_BATCH = 100

/** Что откатить и кто откатывает. */
export interface UndoRequest {
  /** Кто откатывает (`user.id`, по сессии). */
  actorId: string
  target: UndoTarget
  /** Адрес клиента для журнала опасных действий. */
  ip?: string | null
}

/** Отказ запуска или предпросмотра: статус ответа и код RFC 9457. */
export interface UndoFailure {
  ok: false
  status: 400 | 403 | 404 | 409
  code: UndoErrorCode
  /** Подробности для `details` ответа (UNDO_TOO_LARGE — предел и число операций). */
  details?: Record<string, unknown>
}

/**
 * Настройки предпросмотра и запуска. `maxOperations` — предел операций цели «ключ за период»:
 * больше — 409 UNDO_TOO_LARGE до построения плана и блокировок (тикет 05).
 */
export interface UndoOptions {
  maxOperations?: number | undefined
}

export type UndoResult<T> = { ok: true; value: T } | UndoFailure

/** Откат запущен: id отката (операция `undo`) и его фоновой задачи; числа предпросмотра. */
export interface UndoStarted {
  undoId: string
  bulkJobId: string
  preview: UndoCounts
}

/** Ставит фоновую задачу в очередь в той же транзакции (как `enqueue` маршрутов массовых операций). */
export type EnqueueUndo = (trx: Transaction<Database>, message: BulkJobMessage) => Promise<void>

/**
 * Отдельные разделы отчёта сверх записей (слияния ключа — тикет 05): строки по откатываемым
 * операциям `operationIds` (заблокированы запуском). Пишутся в отчёт при запуске, до журнала;
 * в числа не входят (report.ts, countItems).
 */
export type UndoSections = (
  trx: Transaction<Database>,
  operationIds: readonly string[],
) => Promise<PlannedItem[]>

/** Запись, которую трогала операция. */
export interface RecordRef {
  entityType: string
  entityId: string
}

/** Запись в `bulk_job.record_ids`: «вид:id». */
export const recordKey = (ref: RecordRef) => `${ref.entityType}:${ref.entityId}`

export function parseRecordKey(key: string): RecordRef | null {
  const at = key.indexOf(':')
  const entityType = key.slice(0, at)
  const entityId = key.slice(at + 1)
  return at > 0 && /^[a-z][a-z_]*$/.test(entityType) && UUID.test(entityId)
    ? { entityType, entityId }
    : null
}

/** План по одной записи: строки отчёта и что сделать. */
export interface RecordPlan {
  ref: RecordRef
  items: PlannedItem[]
  action: { kind: 'none' } | { kind: 'revert'; values: UndoFieldValue[] } | { kind: 'trash' }
}

const fail = (status: UndoFailure['status'], code: UndoErrorCode): UndoFailure => ({
  ok: false,
  status,
  code,
})

/** Чью операцию откатывают: массовую (её инициатор и действие) или ключа API. */
export type UndoSubject =
  | { kind: 'bulk'; initiatorId: string; action: string | null }
  | { kind: 'api_key' }

/**
 * Право начать (и продолжать на каждой порции) откат: массовую операцию — её инициатор с
 * правом «массовые операции» или администратор проекта; изменения ключа — только
 * администратор (пункт 4). Инициатор без «массовых операций» — нет (решено без владельца —
 * подтвердить); операцию с задачами он откатывает и без них: для запуска они тоже не нужны (тикет
 * crm-tasks/17).
 */
export function mayUndo(
  access: MemberAccess | null,
  actorId: string,
  subject: UndoSubject,
): boolean {
  if (!access) return false
  if (access.isAdmin) return true
  return (
    subject.kind === 'bulk' &&
    subject.initiatorId === actorId &&
    (hasStandalone(access.permissions, 'bulk_operations') ||
      (subject.action !== null && isTaskAction(subject.action)))
  )
}

/** Действие массовой операции строки history_operation; у операции другого вида — null. */
export const operationAction = sql<string | null>`(
  select j.action from bulk_job j where j.id = history_operation.bulk_job_id
)`

/** Чья операция: её вид, автор и действие (operationAction). */
export const subjectOf = (op: {
  kind: string
  actor_id: string | null
  action: string | null
}): UndoSubject =>
  op.kind === 'bulk'
    ? { kind: 'bulk', initiatorId: op.actor_id ?? '', action: op.action }
    : { kind: 'api_key' }

/** Проект текущей транзакции (withProject). */
export async function currentProject(trx: Kysely<Database>): Promise<string> {
  const { rows } = await sql<{ id: string | null }>`
    select nullif(current_setting('app.project_id', true), '') as id
  `.execute(trx)
  const id = rows[0]?.id
  if (!id) throw new Error('откат вне транзакции проекта')
  return id
}

/** Откатываемые операции и чьи они; или отказ. `lock` — заблокировать их строки (запуск). */
async function resolveTarget(
  trx: Transaction<Database>,
  request: UndoRequest,
  access: MemberAccess | null,
  { lock, maxOperations }: { lock: boolean } & UndoOptions,
): Promise<UndoResult<{ operationIds: string[]; subject: UndoSubject }>> {
  const { target, actorId } = request
  if ('operationId' in target) {
    if (!UUID.test(target.operationId)) return fail(404, 'OPERATION_NOT_FOUND')
    const query = trx
      .selectFrom('history_operation')
      .select([
        'id',
        'kind',
        'actor_id',
        'undone_by',
        'finished_at',
        sql<boolean>`undo_until < now()`.as('expired'),
        operationAction.as('action'),
      ])
      .where('id', '=', target.operationId)
    const op = await (lock ? query.forUpdate() : query).executeTakeFirst()
    if (!op) return fail(404, 'OPERATION_NOT_FOUND')
    if (op.kind === 'undo') return fail(409, 'UNDO_NOT_UNDOABLE')
    const subject = subjectOf(op)
    if (!mayUndo(access, actorId, subject)) return fail(403, 'UNDO_FORBIDDEN')
    if (op.undone_by !== null) return fail(409, 'OPERATION_ALREADY_UNDONE')
    if (op.finished_at === null) return fail(409, 'OPERATION_IN_PROGRESS')
    if (op.expired) return fail(409, 'UNDO_EXPIRED')
    return { ok: true, value: { operationIds: [op.id], subject } }
  }

  const { apiKeyId, from, to } = target
  if (!UUID.test(apiKeyId)) return fail(404, 'API_KEY_NOT_FOUND')
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || !(from < to)) {
    return fail(400, 'INVALID_PERIOD')
  }
  const key = await trx
    .selectFrom('api_key')
    .select('id')
    .where('id', '=', apiKeyId)
    .executeTakeFirst()
  if (!key) return fail(404, 'API_KEY_NOT_FOUND')
  const subject: UndoSubject = { kind: 'api_key' }
  if (!mayUndo(access, actorId, subject)) return fail(403, 'UNDO_FORBIDDEN')
  const { rows } = await sql<{ early: boolean }>`
    select ${from}::timestamptz < now() - make_interval(days => ${UNDO_WINDOW_DAYS}) as early
  `.execute(trx)
  if (rows[0]?.early) return fail(409, 'UNDO_EXPIRED')
  const period = trx
    .selectFrom('history_operation')
    .where('kind', '=', 'api_key_request')
    .where('api_key_id', '=', apiKeyId)
    .where('started_at', '>=', from)
    .where('started_at', '<=', to)
    .where('finished_at', 'is not', null)
    .where('undone_by', 'is', null)
    .where('undo_until', '>=', sql<Date>`now()`)
  if (maxOperations !== undefined) {
    // Дешёвый подсчёт до блокировок и плана: слишком большой период не держит строки и не
    // строит план в запросе.
    const { operations } = await period
      .select(sql<number>`count(*)::int`.as('operations'))
      .executeTakeFirstOrThrow()
    if (operations > maxOperations) {
      return { ...fail(409, 'UNDO_TOO_LARGE'), details: { limit: maxOperations, operations } }
    }
  }
  const query = period.select('id').orderBy('started_at')
  const ops = await (lock ? query.forUpdate() : query).execute()
  if (ops.length === 0) return fail(409, 'NOTHING_TO_UNDO')
  return { ok: true, value: { operationIds: ops.map((o) => o.id), subject } }
}

/**
 * Условие «столбец `column` — один из `ids`» одним параметром-массивом: операций отката ключа за
 * период может быть больше предела параметров запроса PostgreSQL (65535).
 */
export function anyOf(column: string, ids: readonly string[]) {
  return sql<boolean>`${sql.ref(column)} = any(${[...ids]}::uuid[])`
}

/**
 * Записи, которые трогали операции `operationIds`, в порядке отката. Задачи массовой операции
 * перешли вместе со сделками и возвращаются вместе с ними (bulk-undo/deal-fields.ts): своих записей
 * у них нет — кроме задач, которые выбрала сама операция (`task:<id>` в её выборе: передача записей
 * участника, members/transfer-records.ts), созданных ею (CREATED_FIELD; тикет crm-deals/29) и
 * изменённых массовым действием с самими задачами (`tasks.*`; тикет crm-tasks/17).
 * Задачи, которые менял ключ API, остаются — в отчёте NOT_UNDOABLE.
 */
export async function touchedRecords(
  trx: Kysely<Database>,
  operationIds: readonly string[],
): Promise<RecordRef[]> {
  if (operationIds.length === 0) return []
  const rows = await trx
    .selectFrom('history_operation_record')
    .select(['entity_type', 'entity_id'])
    .distinct()
    .where(anyOf('operation_id', operationIds))
    .where((eb) =>
      eb.or([
        eb('entity_type', '<>', 'task'),
        eb('operation_id', 'not in', (sub) =>
          sub.selectFrom('history_operation').select('id').where('kind', '=', 'bulk'),
        ),
        sql<boolean>`(operation_id, entity_id) in (
          select o.id, split_part(k.key, ':', 2)::uuid
          from history_operation o
          join bulk_job j on j.id = o.bulk_job_id
          cross join unnest(j.record_ids) as k (key)
          where ${anyOf('o.id', operationIds)} and k.key like 'task:%')`,
        sql<boolean>`(operation_id, entity_id) in (
          select c.operation_id, c.entity_id from change_log c
          where ${anyOf('c.operation_id', operationIds)} and c.entity_type = 'task'
            and c.field = ${CREATED_FIELD})`,
        sql<boolean>`operation_id in (
          select o.id from history_operation o join bulk_job j on j.id = o.bulk_job_id
          where ${anyOf('o.id', operationIds)} and starts_with(j.action, ${TASK_ACTION_PREFIX}))`,
      ]),
    )
    .execute()
  const rank = (type: string) => {
    const index = ENTITY_ORDER.indexOf(type)
    return index === -1 ? ENTITY_ORDER.length : index
  }
  return rows
    .map((r) => ({ entityType: r.entity_type, entityId: r.entity_id }))
    .sort(
      (a, b) =>
        rank(a.entityType) - rank(b.entityType) ||
        a.entityType.localeCompare(b.entityType) ||
        a.entityId.localeCompare(b.entityId),
    )
}

/**
 * Записи операций `operationIds` в порядке отката: touchedRecords, а внутри вида записи одной
 * группы (registry.ts, `units`) — подряд. Порядок считается один раз, при запуске: его хранит задача.
 *
 * Контакты и организации, которые откат вернёт из корзины, — раньше всех (тикет
 * crm-integrations-api/30): сделка в корзине не возвращается, пока там её контакт, а живой не вернуть
 * контакт или организацию, которых ещё нет. Вместе с контактом возвращаются и его сделки; дойдя до
 * них, откат видит прежние значения и ничего не меняет.
 */
export async function orderedRecords(
  trx: Transaction<Database>,
  registry: UndoRegistry,
  operationIds: readonly string[],
): Promise<RecordRef[]> {
  const refs = await touchedRecords(trx, operationIds)
  const first: RecordRef[] = []
  const ordered: RecordRef[] = []
  for (const type of new Set(refs.map((ref) => ref.entityType))) {
    const ids = refs.filter((ref) => ref.entityType === type).map((ref) => ref.entityId)
    const units =
      (await registry.get(type)?.units?.(trx, ids, operationIds)) ?? ids.map((id) => [id])
    const returning =
      type === 'contact' || type === 'organization'
        ? await returningFromTrash(trx, type, ids, operationIds)
        : new Set<string>()
    for (const unit of units) {
      const place = unit.some((id) => returning.has(id)) ? first : ordered
      place.push(...unit.map((entityId) => ({ entityType: type, entityId })))
    }
  }
  return [...first, ...ordered]
}

/** Контекст обработчиков: кто откатывает, его права и охват сейчас. */
export async function undoContext(
  trx: Transaction<Database>,
  undoId: string,
  actorId: string,
  access: MemberAccess,
): Promise<UndoContext> {
  return {
    projectId: await currentProject(trx),
    undoId,
    actorId,
    access,
    viewer: await resolveViewer(trx, actorId, PROJECT_TEAMS, access.permissions.pipelines),
  }
}

/**
 * Строка истории в плане: более поздняя правка. `occurred_at` — время вставки строки
 * (coalesce(recorded_at, occurred_at)): по нему же упорядочены правки.
 */
export interface LaterRow {
  id: string
  entity_id: string
  /** Поле или, у связанных полей, имя их группы. */
  field: string
  occurred_at: Date
  actor_id: string | null
  actor_api_key_id: string | null
  actor_intake_source_id: string | null
}

/** `after_last` — правка не раньше последней строки операций; иначе — между их строками. */
interface ConflictRow extends LaterRow {
  after_last: boolean
}

/** Что стало с полем с первой строки откатываемых операций. */
interface TargetField {
  /** До неё. */
  before: unknown
  /** После последней строки поля: без конфликта — откатываемых операций или вернувшая `before`. */
  after: unknown
  /** Итог уже равен `before`. */
  settled: boolean
  /** Прежнее значение в истории не записано (SQL NULL, а не null в JSON). */
  unknown: boolean
}

export const laterEdit = (row: LaterRow): UndoLaterEdit => ({
  at: new Date(row.occurred_at).toISOString(),
  actorId: row.actor_id,
  apiKeyId: row.actor_api_key_id,
  intakeSourceId: row.actor_intake_source_id,
})

function item(
  ref: RecordRef,
  field: string | null,
  extra: Partial<PlannedItem> & Pick<PlannedItem, 'outcome' | 'reason'>,
): PlannedItem {
  return {
    entityType: ref.entityType,
    entityId: ref.entityId,
    field,
    detail: null,
    laterEdit: null,
    laterChangeId: null,
    mergedIntoId: null,
    ...extra,
  }
}

/** Строка отчёта о пропуске записи целиком. */
export const skipWhole = (
  ref: RecordRef,
  reason: PlannedItem['reason'],
  extra: Partial<PlannedItem> = {},
) => item(ref, null, { outcome: 'skipped', reason, ...extra })

/** Почему сверяемое поле не вернуть. */
type FieldProblem = Pick<PlannedItem, 'reason'> & Partial<Pick<PlannedItem, 'detail'>>

/**
 * Сверка поля с историей и обработчиком; null — вернуть можно (или уже как было). `stale` — прежнее
 * значение поставила операция, которую саму уже отменили (undone.ts).
 */
function fieldProblem(
  field: string,
  target: TargetField,
  state: UndoFieldState | undefined,
  stale: boolean,
): FieldProblem | null {
  if (target.unknown || !state) return { reason: 'NOT_UNDOABLE' }
  if (state.unavailable && state.refusal !== undefined) {
    return { reason: 'REFUSED', detail: state.refusal }
  }
  // Уже как было: сделке вернул контакт его собственный возврат из корзины раньше в этом откате.
  if (sameValue(field, state.current, target.before)) return null
  // Значение записали мимо истории (синхронизация Pipedrive): тоже поздняя правка, автора нет.
  if (!sameValue(field, state.current, target.after)) return { reason: 'CHANGED_AFTER' }
  // Вернулось бы значение операции, которую уже отменили: у отмены нет и автора правки.
  if (stale) return { reason: 'CHANGED_AFTER' }
  if (state.refusal !== undefined && !target.settled) {
    return { reason: 'REFUSED', detail: state.refusal }
  }
  return null
}

/**
 * Поля групп `linked`, которых операции не меняли, хотя меняли другое поле той же группы: id записи
 * → поле → значение после последней строки его истории в CRM. Без строк истории поля в ответе нет.
 */
async function untouchedPartners(
  trx: Transaction<Database>,
  type: string,
  linked: ReadonlyMap<string, string>,
  targetFields: ReadonlyMap<string, ReadonlyMap<string, TargetField>>,
): Promise<Map<string, Map<string, unknown>>> {
  const wanted = [...targetFields].flatMap(([id, fields]) => {
    const groups = new Set([...fields.keys()].map((field) => linked.get(field)))
    return [...linked].flatMap(([field, group]) =>
      groups.has(group) && !fields.has(field) ? [{ id, field }] : [],
    )
  })
  const found = new Map<string, Map<string, unknown>>()
  if (wanted.length === 0) return found
  const { rows } = await sql<{ entity_id: string; field: string; after: unknown }>`
    select distinct on (c.entity_id, c.field) c.entity_id, c.field, c.after
    from change_log c
    join unnest(${wanted.map((w) => w.id)}::uuid[], ${wanted.map((w) => w.field)}::text[])
      as w (id, field) on w.id = c.entity_id and w.field = c.field
    where c.entity_type = ${type} and c.source is null
    order by c.entity_id, c.field, coalesce(c.recorded_at, c.occurred_at) desc, c.id desc
  `.execute(trx)
  for (const { entity_id, field, after } of rows) {
    found.set(entity_id, (found.get(entity_id) ?? new Map<string, unknown>()).set(field, after))
  }
  return found
}

/**
 * План по записям `refs` (запись в отчёт и изменения не делаются): одна функция для предпросмотра
 * и отката. `lock` — заблокировать строки записей до конца транзакции (откат); `undone` —
 * операции, отменённые позже (undone.ts): вызывающий находит их один раз на порцию.
 */
export async function planRecords(
  trx: Transaction<Database>,
  registry: UndoRegistry,
  ctx: UndoContext,
  operationIds: readonly string[],
  refs: readonly RecordRef[],
  { lock, undone }: { lock: boolean; undone: UndoneEdits },
): Promise<RecordPlan[]> {
  const plans = new Map<string, RecordPlan>()
  const types = [...new Set(refs.map((r) => r.entityType))]
  for (const type of types) {
    const group = refs.filter((r) => r.entityType === type)
    const handler = registry.get(type)
    const bulk =
      handler !== undefined &&
      (handler.bulkOnly || handler.bulkFields.size > 0) &&
      (await isBulk(trx, operationIds))
    if (!handler || (handler.bulkOnly && !bulk)) {
      for (const ref of group) {
        plans.set(recordKey(ref), {
          ref,
          items: [skipWhole(ref, 'NOT_UNDOABLE')],
          action: { kind: 'none' },
        })
      }
      continue
    }
    const options = { lock, bulk, undone }
    for (const plan of await planGroup(trx, handler, ctx, operationIds, type, group, options)) {
      plans.set(recordKey(plan.ref), plan)
    }
  }
  return refs.map((ref) => plans.get(recordKey(ref)) as RecordPlan)
}

/** Откатывается массовая операция: она одна, у отката ключа все операции — его запросы. */
async function isBulk(
  trx: Transaction<Database>,
  operationIds: readonly string[],
): Promise<boolean> {
  const row = await trx
    .selectFrom('history_operation')
    .select('id')
    .where(anyOf('id', operationIds))
    .where('kind', '=', 'bulk')
    .limit(1)
    .executeTakeFirst()
  return row !== undefined
}

/** Планы, согласованные между собой (registry.ts, `settle`), в порядке выполнения. */
export async function settlePlans(
  trx: Transaction<Database>,
  registry: UndoRegistry,
  operationIds: readonly string[],
  plans: readonly RecordPlan[],
  undone: UndoneRows,
): Promise<RecordPlan[]> {
  const settled: RecordPlan[] = []
  for (const type of new Set(plans.map((plan) => plan.ref.entityType))) {
    const own = plans.filter((plan) => plan.ref.entityType === type)
    const settle = registry.get(type)?.settle
    settled.push(...((await settle?.(trx, own, operationIds, undone)) ?? own))
  }
  return settled
}

async function planGroup(
  trx: Transaction<Database>,
  handler: UndoEntityHandler,
  ctx: UndoContext,
  operationIds: readonly string[],
  type: string,
  group: readonly RecordRef[],
  { lock, bulk, undone }: { lock: boolean; bulk: boolean; undone: UndoneEdits },
): Promise<RecordPlan[]> {
  const linked = bulk ? new Map([...handler.linked, ...handler.bulkLinked]) : handler.linked
  const returnable = (field: string) =>
    handler.fields.has(field) && (bulk || !handler.bulkFields.has(field))
  const inspects = (field: string) => handler.inspected.has(field) && returnable(field)
  const ids = group.map((r) => r.entityId)
  const inIds = sql.join(ids)
  const states = await handler.states(trx, ids, { lock })

  // Созданное откатываемыми операциями: id → время создания. Задачи, товары, варианты списков и метки
  // в history_operation_created не попадают — о них говорит строка истории CREATED_FIELD.
  const createdRows = sql<{ entity_id: string; created_at: Date }>`
    select entity_id, created_at from history_operation_created
    where entity_type = ${type} and entity_id in (${inIds}) and ${anyOf('operation_id', operationIds)}
    union all
    select entity_id, coalesce(recorded_at, occurred_at) from change_log
    where entity_type = ${type} and entity_id in (${inIds}) and ${anyOf('operation_id', operationIds)}
      and field = ${CREATED_FIELD}
  `
  const created = new Map<string, Date>()
  for (const row of (await createdRows.execute(trx)).rows) {
    created.set(row.entity_id, new Date(row.created_at))
  }

  const createdIds = ids.filter((id) => created.has(id))
  const changedIds = ids.filter((id) => !created.has(id))
  const scope = {
    trash: await handler.inScope(trx, createdIds, ctx, 'trash'),
    revert: await handler.inScope(trx, changedIds, ctx, 'revert'),
  }

  // Порядок правок — по времени вставки строки истории (recorded_at, clock_timestamp()), а не по
  // occurred_at = началу транзакции: транзакция, начатая раньше операции, могла записать правку
  // после неё. Правки одной записи упорядочены блокировкой её строки. У строк до миграции 0032
  // recorded_at пуст — берётся occurred_at.
  const at = (alias: string) => sql.raw(`coalesce(${alias}recorded_at, ${alias}occurred_at)`)

  /** Строки операций, отменённых позже, и их отмен: чужие, но откату не мешают. */
  const undoneIds = sql`${[...undone.rows]}::uuid[]`

  // Поле → значение до изменений операций и «итог уже равен ему»: последнее значение в истории
  // совпадает с ним (поменяли и вернули). Такое поле возвращать не нужно — обработчик его не
  // получает, в отчёте оно вернувшееся. Операция, которую саму отменили, итога не меняет: значение
  // могли вернуть мимо истории, и строки у её отмены тогда нет.
  // У связанных полей отсчёт общий — с первой строки операций по
  // любому из них: второе поле пары человек мог сменить раньше, чем его тронули операции.
  const groupOf = (field: string) => linked.get(field) ?? field
  const touched = sql`
    grp as (
      select g.field, g.name
      from unnest(${[...linked.keys()]}::text[], ${[...linked.values()]}::text[])
        as g (field, name)
    ), own as (
      select o.entity_id, coalesce(g.name, o.field) as name, min(${at('o.')}) as first_at,
        max(${at('o.')}) as last_at, array_agg(distinct o.field) as fields
      from change_log o
      left join grp g on g.field = o.field
      where o.entity_type = ${type} and o.entity_id in (${inIds})
        and ${anyOf('o.operation_id', operationIds)} and o.source is null
      group by 1, 2
    ), line as (
      select c.id, c.entity_id, c.field, t.name, t.fields, c.before, c.after,
        ${at('c.')} as recorded, ${at('c.')} >= t.last_at as after_last,
        c.actor_id, c.actor_api_key_id, c.actor_intake_source_id,
        coalesce(${anyOf('c.operation_id', operationIds)}, false) as own
      from change_log c
      left join grp g on g.field = c.field
      join own t on t.entity_id = c.entity_id and t.name = coalesce(g.name, c.field)
      where c.entity_type = ${type} and c.entity_id in (${inIds}) and c.source is null
        and ${at('c.')} >= t.first_at and c.operation_id is distinct from ${ctx.undoId}
    ), base as (
      select distinct on (entity_id, field) entity_id, field, before
      from line order by entity_id, field, recorded, own desc, id
    )`
  const firsts = await sql<{ entity_id: string; field: string } & TargetField>`
    with ${touched}, final as (
      select distinct on (entity_id, field) entity_id, field, after
      from line where field = any(fields) and id <> all(${undoneIds})
      order by entity_id, field, recorded desc, own, id desc
    )
    select f.entity_id, f.field, b.before, f.after, b.before is null as unknown,
      b.before is not distinct from f.after as settled
    from final f join base b on b.entity_id = f.entity_id and b.field = f.field
  `.execute(trx)
  const targetFields = new Map<string, Map<string, TargetField>>()
  for (const { entity_id, field, ...target } of firsts.rows) {
    const fields = targetFields.get(entity_id) ?? new Map<string, TargetField>()
    fields.set(field, target)
    targetFields.set(entity_id, fields)
  }

  // Свои правки — откатываемых операций и самого отката: удаление строки товаров откатом пишет
  // строку `products` в историю сделки раньше, чем доходит очередь самой сделки (ENTITY_ORDER).
  const ownIds = [...operationIds, ctx.undoId]

  // Поле (у связанных полей — их группа) → чужая правка, которую откат затёр бы: последняя строка
  // другой операции или ручной правки не раньше последней строки операций (одна транзакция — одна
  // операция, поэтому равное время — тоже чужое) или между их строками, но с другим значением, чем
  // было до операций. Вернули прежнее — не конфликт: его и возвращает откат (тикет 16, пункт 10). У
  // корзины и архива сравнивается состояние, а не время.
  const later = await sql<ConflictRow>`
    with ${touched}, foreign_last as (
      select distinct on (entity_id, field) *
      from line where not own and id <> all(${undoneIds})
      order by entity_id, field, recorded desc, id desc
    )
    select distinct on (l.entity_id, l.name) l.id, l.entity_id, l.name as field,
      l.recorded as occurred_at, l.actor_id, l.actor_api_key_id, l.actor_intake_source_id,
      l.after_last
    from foreign_last l
    join base b on b.entity_id = l.entity_id and b.field = l.field
    where l.after_last or b.before is null or case
      when l.field = any(${[...STATE_FIELDS]}::text[])
        then (l.after = 'null'::jsonb) is distinct from (b.before = 'null'::jsonb)
      else l.after is distinct from b.before
    end
    order by l.entity_id, l.name, l.recorded desc, l.id desc
  `.execute(trx)
  const conflicts = new Map<string, ConflictRow>()
  for (const row of later.rows) conflicts.set(`${row.entity_id}/${row.field}`, row)
  const conflictOf = (id: string, field: string): ConflictRow | undefined =>
    conflicts.get(`${id}/${groupOf(field)}`)

  // Второе поле пары, которое откатываемые операции не меняли: id → поле → значение по истории.
  // Группы массовых операций (`bulkLinked`) сюда не входят: их действие меняет поля группы, которым
  // есть куда меняться, а остальные могли разойтись с историей ещё до операции — отмена их не
  // касается (тикет crm-tasks/17). Правку такого поля после операции видно по истории (conflictOf).
  const inspectedGroups = new Map([...handler.linked].filter(([field]) => inspects(field)))
  const partners = await untouchedPartners(trx, type, inspectedGroups, targetFields)

  // Сверка: значения сейчас и отказы обработчика — под той же блокировкой, что и возврат.
  const inspection = await handler.inspect?.(
    trx,
    changedIds.flatMap((id) => {
      if (!states.has(id)) return []
      const values = [...(targetFields.get(id) ?? [])].flatMap(([field, target]) =>
        inspects(field) ? [{ field, value: target.before }] : [],
      )
      for (const [field, value] of partners.get(id) ?? []) values.push({ field, value })
      return values.length > 0 ? [{ id, values }] : []
    }),
    ctx,
    ownIds,
    { lock },
  )

  // Созданное: самая поздняя правка после создания от любого автора, кроме своих (ownIds) и тех,
  // что сами отменены (undoneIds).
  // «После» — по времени вставки строки правки: created_at — начало транзакции создания, а правка
  // из транзакции, начатой раньше создания, записана всё равно после него.
  const edited = new Map<string, LaterRow>()
  if (createdIds.length > 0) {
    const rows = await sql<LaterRow>`
      select distinct on (c.entity_id) c.id, c.entity_id, c.field, ${at('c.')} as occurred_at,
        c.actor_id, c.actor_api_key_id, c.actor_intake_source_id
      from change_log c
      join (${createdRows}) h on h.entity_id = c.entity_id
      where c.entity_type = ${type} and c.entity_id in (${sql.join(createdIds)})
        and (c.operation_id is null or not ${anyOf('c.operation_id', ownIds)})
        and ${at('c.')} > h.created_at and c.source is null and c.id <> all(${undoneIds})
      order by c.entity_id, ${at('c.')} desc
    `.execute(trx)
    for (const row of rows.rows) edited.set(row.entity_id, row)
  }

  const plans: RecordPlan[] = []
  for (const ref of group) {
    const id = ref.entityId
    const none = (items: PlannedItem[]): RecordPlan => ({ ref, items, action: { kind: 'none' } })
    const state = states.get(id)
    const fields = targetFields.get(id) ?? new Map<string, TargetField>()
    if (!state) {
      plans.push(none([skipWhole(ref, fields.has(DELETED_FIELD) ? 'NOT_UNDOABLE' : 'PURGED')]))
      continue
    }
    const createdAt = created.get(id)
    if (!(createdAt ? scope.trash : scope.revert).has(id)) {
      plans.push(none([skipWhole(ref, 'NO_PERMISSION')]))
      continue
    }
    if (state.kind === 'merged') {
      plans.push(none([skipWhole(ref, 'MERGED', { mergedIntoId: state.intoId })]))
      continue
    }
    // В корзине из-за самих откатываемых операций: `deletedAt` есть в их строках, и после них по
    // нему никто не правил. Изменённой записи поле вернёт обработчик; созданная уже там, куда её
    // убрал бы откат, — «повернуто» без действия (тикет crm-history/13).
    const trashEdit = conflictOf(id, 'deletedAt')
    const trashedByOps = fields.has('deletedAt') && !trashEdit?.after_last
    if (state.kind === 'trashed' && !trashedByOps) {
      plans.push(none([skipWhole(ref, 'TRASHED_AFTER')]))
      continue
    }
    if (createdAt && state.kind === 'trashed') {
      plans.push(none([item(ref, null, { outcome: 'reverted', reason: null })]))
      continue
    }
    if (state.kind === 'trashed' && trashEdit) {
      // До операций запись была в корзине, человек её вернул, а операции убрали снова: решать не
      // откату — она остаётся в корзине, и остальные её поля — как есть.
      plans.push(
        none([
          skipWhole(ref, 'CHANGED_AFTER', {
            laterEdit: laterEdit(trashEdit),
            laterChangeId: trashEdit.id,
          }),
        ]),
      )
      continue
    }
    if (createdAt) {
      const row = edited.get(id)
      let edit = row ? laterEdit(row) : null
      const extra = await handler.editAfter?.(trx, id, createdAt, ownIds)
      if (extra && (edit === null || extra.at > edit.at)) edit = extra
      if (edit) {
        plans.push(
          none([
            skipWhole(ref, 'CHANGED_AFTER_CREATE', {
              laterEdit: edit,
              laterChangeId: edit === extra ? null : (row?.id ?? null),
            }),
          ]),
        )
      } else if (!handler.trash) {
        plans.push(none([skipWhole(ref, 'NOT_UNDOABLE')]))
      } else {
        plans.push({
          ref,
          items: [item(ref, null, { outcome: 'reverted', reason: null })],
          action: { kind: 'trash' },
        })
      }
      continue
    }
    if (fields.size === 0) {
      plans.push(none([skipWhole(ref, 'NOT_UNDOABLE')]))
      continue
    }
    const items: PlannedItem[] = []
    const values: UndoFieldValue[] = []
    const inspected = inspection?.get(id)
    const problems = new Map<string, FieldProblem>()
    for (const [field, target] of fields) {
      if (!inspects(field) || problems.has(groupOf(field))) continue
      const stale = undone.stale.has(`${id}/${field}`)
      const problem = fieldProblem(field, target, inspected?.get(field), stale)
      if (problem) problems.set(groupOf(field), problem)
    }
    for (const [field, value] of partners.get(id) ?? []) {
      // Записали мимо истории — тоже поздняя правка пары.
      if (
        !problems.has(groupOf(field)) &&
        !isDeepStrictEqual(inspected?.get(field)?.current, value)
      )
        problems.set(groupOf(field), { reason: 'CHANGED_AFTER' })
    }
    for (const [field, target] of [...fields].sort(([a], [b]) => a.localeCompare(b))) {
      const conflict = conflictOf(id, field)
      const problem = problems.get(groupOf(field))
      const skippedChange = inspects(field) ? { change: null } : {}
      if (conflict) {
        items.push(
          item(ref, field, {
            outcome: 'skipped',
            reason: 'CHANGED_AFTER',
            laterEdit: laterEdit(conflict),
            laterChangeId: conflict.id,
            ...skippedChange,
          }),
        )
      } else if (problem) {
        items.push(item(ref, field, { outcome: 'skipped', ...problem, ...skippedChange }))
      } else if (target.settled) {
        items.push(item(ref, field, { outcome: 'reverted', reason: null }))
      } else if (!handler.revert || !returnable(field)) {
        items.push(item(ref, field, { outcome: 'skipped', reason: 'NOT_UNDOABLE' }))
      } else {
        const state = inspected?.get(field)
        items.push(
          item(ref, field, {
            outcome: 'reverted',
            reason: null,
            ...(state
              ? { change: state.hidden ? null : { from: state.current, to: target.before } }
              : {}),
          }),
        )
        values.push({ field, value: target.before })
      }
    }
    plans.push({
      ref,
      items,
      action: values.length > 0 ? { kind: 'revert', values } : { kind: 'none' },
    })
  }

  // Перенесённая история Pipedrive (change_log.source = 'pipedrive'; тикет crm-pipedrive-sync/19,
  // ADR 0008): прошлое Pipedrive, а не изменение в CRM. Её строки откат не возвращает и не
  // считает более поздними правками (запросы выше — только source is null); запись, у которой
  // такие строки есть за время откатываемых операций, получает строку отчёта «не откатывается»
  // с кодом PIPEDRIVE_HISTORY — только к полям записи (у записи целиком своя строка уже есть).
  const imported = await pipedriveHistoryIn(trx, type, changedIds, operationIds)
  for (const plan of plans) {
    if (imported.has(plan.ref.entityId) && plan.items.every((i) => i.field !== null)) {
      plan.items.push(
        item(plan.ref, null, {
          outcome: 'skipped',
          reason: 'NOT_UNDOABLE',
          detail: PIPEDRIVE_HISTORY_DETAIL,
        }),
      )
    }
  }
  return plans
}

/** Код строки отчёта отката о перенесённой истории Pipedrive (migrations/0061). */
export const PIPEDRIVE_HISTORY_DETAIL = 'PIPEDRIVE_HISTORY'

/**
 * Записи `ids` вида `type` со строками истории Pipedrive (source = 'pipedrive') за время операций
 * `operationIds`: от начала первой до конца последней (идущая — до «сейчас»).
 */
async function pipedriveHistoryIn(
  trx: Transaction<Database>,
  type: string,
  ids: readonly string[],
  operationIds: readonly string[],
): Promise<Set<string>> {
  if (ids.length === 0 || operationIds.length === 0) return new Set()
  const { rows } = await sql<{ entity_id: string }>`
    select distinct c.entity_id
    from change_log c
    cross join (
      select min(started_at) as since, max(coalesce(finished_at, now())) as until
      from history_operation
      where ${anyOf('id', operationIds)}
    ) w
    where c.entity_type = ${type} and c.entity_id in (${sql.join(ids)})
      and c.source = 'pipedrive' and c.occurred_at between w.since and w.until
  `.execute(trx)
  return new Set(rows.map((r) => r.entity_id))
}

/** Согласованный план всех записей `refs` операций `operationIds` (порциями по PLAN_BATCH). */
async function planAll(
  trx: Transaction<Database>,
  registry: UndoRegistry,
  ctx: UndoContext,
  operationIds: readonly string[],
  refs: readonly RecordRef[],
): Promise<RecordPlan[]> {
  const plans: RecordPlan[] = []
  const undone = new Set<string>()
  for (let i = 0; i < refs.length; i += PLAN_BATCH) {
    const batch = refs.slice(i, i + PLAN_BATCH)
    const found = await undoneEdits(trx, registry, ctx, operationIds, batch)
    for (const id of found.rows) undone.add(id)
    const options = { lock: false, undone: found }
    plans.push(...(await planRecords(trx, registry, ctx, operationIds, batch, options)))
  }
  return settlePlans(trx, registry, operationIds, plans, undone)
}

/**
 * Предпросмотр: числа и сверяемые поля с «было — станет» (нет их — нет и `changes`). Названия
 * записей и показ значений только тому, кто видит запись, — на маршруте (preview.ts).
 */
export interface UndoPreviewPlan extends UndoCounts {
  changes?: Omit<UndoPreviewField, 'title'>[]
}

/**
 * Предпросмотр: тот же расчёт, что у отката, без записи — сколько записей и полей вернётся и
 * сколько пропущено по каждой причине. `trx` — транзакция проекта; после вызова она только на
 * чтение (SET TRANSACTION READ ONLY): предпросмотр ничего не пишет. Отказы базы при выполнении
 * (REFUSED) предпросмотр не предсказывает. О сделках воронок, закрытых роли, не говорит и числами.
 */
export async function previewUndo(
  trx: Transaction<Database>,
  registry: UndoRegistry,
  request: UndoRequest,
  options: UndoOptions = {},
): Promise<UndoResult<UndoPreviewPlan>> {
  await sql`set transaction read only`.execute(trx)
  const access = await loadMemberAccess(trx, request.actorId)
  const resolved = await resolveTarget(trx, request, access, { ...options, lock: false })
  if (!resolved.ok) return resolved
  const ctx = await undoContext(trx, randomUUID(), request.actorId, access as MemberAccess)
  const { operationIds } = resolved.value
  const refs = await orderedRecords(trx, registry, operationIds)
  const planned = (await planAll(trx, registry, ctx, operationIds, refs)).flatMap((p) => p.items)
  const items = await withoutClosedDeals(trx, ctx.viewer.pipelines, planned)
  const changes = items.flatMap(({ laterChangeId, change, ...row }) =>
    change === undefined ? [] : [{ ...row, change }],
  )
  // Записи целиком — первыми: маршрут отдаёт только начало списка.
  changes.sort((a, b) => Number(a.field !== null) - Number(b.field !== null))
  return {
    ok: true,
    value: { ...countItems(items), ...(changes.length > 0 ? { changes } : {}) },
  }
}

/** Что откатывается — в подробности журнала. */
function targetDetails(target: UndoTarget): Record<string, unknown> {
  return 'operationId' in target
    ? { operationId: target.operationId }
    : {
        apiKeyId: target.apiKeyId,
        from: target.from.toISOString(),
        to: target.to.toISOString(),
      }
}

/**
 * Запуск отката в транзакции проекта: проверки (404, 403, 409), строка операции отката
 * (history_undo_begin), `undone_by` у откатываемых операций, фоновая задача `history.undo` с id
 * отката в `params` и списком записей в выборе, строки отдельных разделов отчёта (`sections`),
 * запись `history.undo_started` в журнал опасных действий. Откатываемые операции заблокированы
 * до конца транзакции: второй одновременный запуск ждёт и получает 409.
 */
export async function startUndo(
  trx: Transaction<Database>,
  registry: UndoRegistry,
  request: UndoRequest,
  enqueue: EnqueueUndo,
  { sections, maxOperations }: { sections?: UndoSections } & UndoOptions = {},
): Promise<UndoResult<UndoStarted>> {
  const access = await loadMemberAccess(trx, request.actorId)
  const resolved = await resolveTarget(trx, request, access, { lock: true, maxOperations })
  if (!resolved.ok) return resolved
  const { operationIds } = resolved.value
  const undoId = randomUUID()
  const ctx = await undoContext(trx, undoId, request.actorId, access as MemberAccess)
  const refs = await orderedRecords(trx, registry, operationIds)
  const planned = (await planAll(trx, registry, ctx, operationIds, refs)).flatMap((p) => p.items)
  // Ответ — те же числа, что у предпросмотра: о сделках закрытых воронок ни слова (тикет crm-build/33).
  const preview = countItems(await withoutClosedDeals(trx, ctx.viewer.pipelines, planned))

  const job = await trx
    .insertInto('bulk_job')
    .values({
      project_id: ctx.projectId,
      initiator_id: request.actorId,
      action: HISTORY_UNDO_ACTION,
      selection: JSON.stringify({ ids: refs.map(recordKey) }),
      params: JSON.stringify({ undoId }),
      total: refs.length,
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  await describeOperation(trx, {
    kind: 'undo',
    id: undoId,
    actorId: request.actorId,
    bulkJobId: job.id,
    target: request.target,
  })
  await sql`select history_undo_begin()`.execute(trx)
  const sectionItems = sections ? await sections(trx, operationIds) : []
  await writeItems(trx, ctx.projectId, undoId, sectionItems)
  const marked = await trx
    .updateTable('history_operation')
    .set({ undone_by: undoId })
    .where(anyOf('id', operationIds))
    .where('undone_by', 'is', null)
    .returning('id')
    .execute()
  // Строки заблокированы с проверки (resolveTarget): расхождение — ошибка, транзакция откатится.
  if (marked.length !== operationIds.length) {
    throw new Error('откат: откатываемую операцию пометили одновременно')
  }
  await audit.record(trx, ctx.projectId, {
    action: 'history.undo_started',
    actorId: request.actorId,
    ip: request.ip ?? null,
    entity: { type: 'history_operation', id: undoId },
    details: {
      ...targetDetails(request.target),
      operations: operationIds.length,
      bulkJobId: job.id,
      // Журналу — полный итог операции.
      preview: countItems(planned),
      sections: sectionItems.length,
    },
  })
  await enqueue(trx, { projectId: ctx.projectId, bulkJobId: job.id })
  return { ok: true, value: { undoId, bulkJobId: job.id, preview } }
}
