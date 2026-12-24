import { type Database, withProject } from '@alpi/db'
import { IDEMPOTENCY_KEY_HEADER } from '@alpi/shared'
import { type Kysely, sql } from 'kysely'
import { hashApiKeySecret, issueApiKeySecret } from '../api-keys/secret.ts'
import { audit } from '../audit/record.ts'
import {
  type BulkAction,
  type BulkActionRegistry,
  type BulkContext,
  BulkRecordError,
  bulkAllowed,
} from '../bulk/registry.ts'
import { type BulkJobMessage, runBulkJob } from '../bulk/runner.ts'
import {
  archiveDeals,
  assignDeals,
  changeDealsStage,
  DEAL_BULK_REGISTRY,
  unarchiveDeals,
} from '../deals/bulk.ts'
import { TRANSFER_DEALS_ACTION, transferDeals } from '../deals/transfer.ts'
import { UNDO_REGISTRY } from '../history/bulk-undo/registry.ts'
import { HISTORY_UNDO_ACTION, undoBulkAction } from '../history/undo/action.ts'
import { startUndo } from '../history/undo/engine.ts'
import { loadMemberAccess } from '../roles/access.ts'
import { PROJECT_TEAMS, resolveViewer } from '../roles/scope.ts'
import {
  type PlannedEdit,
  type PlannedKeyRequest,
  type PlannedOperation,
  SEED_API_KEY_ROLE,
} from './history-plan.ts'
import type { ProjectPlan } from './plan.ts'
import { findSeedProject, link, seededIds, type Trx } from './store.ts'
import type { ApiKeySecret } from './users.ts'

// Запись данных эпика crm-history pnpm seed (тикет crm-history/08) после людей, сделок и приёма.
// Всё — функциями приложения, а не прямой вставкой истории: так у строк истории есть связь с
// операцией (тикет crm-history/01), а откат видит их так же, как на живых данных.
//
// - Массовая операция — строка bulk_job, как у маршрута запуска (bulk/routes.ts: проверка права и
//   параметров действия, запись `bulk.started` в журнал), и исполнитель массовых операций
//   (runBulkJob) с реестром действий приложения (как в index.ts). Seed выполняет задачу сам,
//   без очереди pg-boss: API стартует без хвоста задач seed.
// - Старая операция (старше 30 дней) — сдвиг времени после выполнения: операция истории, строки
//   истории, задача и её запись в журнале уходят в прошлое на одно и то же время; срок отката
//   уходит вместе с концом операции.
// - Ручная правка — то же изменение одной сделки, что делает действие массовой операции, от имени
//   человека, но вне операции (без её описания в транзакции): в истории это правка человека без
//   операции, как из карточки. Маршрут карточки работает только по сессии, а входа у seed нет.
// - Откат — движок отката (startUndo) от имени администратора seed и тот же исполнитель.
// - Тестовый ключ — строка api_key с секретом из issueApiKeySecret, как у маршрута создания;
//   секрет уходит только в файл учётных данных. Его запросы — настоящие HTTP-запросы к
//   приложению (createApp) с `Authorization: Bearer` и `Idempotency-Key`: та же проверка ключа,
//   права роли, операция истории и журнал. После запроса время его операции сдвигается на часы
//   назад: серия — за последние сутки.
//
// Повторный запуск досоздаёт недостающее: задачи, ключ, операции запросов ключа, откаты и правки
// помечены ссылкой seed (external_link). Шаг, оборванный между записью и пометкой, повторный
// запуск находит: задачу и откат — по операции, запрос ключа — повтором с тем же
// Idempotency-Key (ответ сохранён на 24 часа) и поиском его операции по записи.
//
// Функции приложения — ролью приложения (`appDb`, как API): изоляцию проектов держит row-level
// security. Пометки, ключ и сдвиг времени — служебной ролью (`serviceDb`): у роли приложения нет
// прав менять время операций и истории.

/** Реестр массовых действий — тот же, что у API (index.ts). */
const BULK_ACTIONS: BulkActionRegistry = new Map<string, BulkAction>([
  [TRANSFER_DEALS_ACTION, transferDeals],
  ...DEAL_BULK_REGISTRY,
  [HISTORY_UNDO_ACTION, undoBulkAction(UNDO_REGISTRY)],
])

/** Действие ручной правки по виду изменения. */
const EDIT_ACTIONS: Record<PlannedEdit['change']['kind'], BulkAction> = {
  archive: archiveDeals,
  unarchive: unarchiveDeals,
  stage: changeDealsStage,
  owner: assignDeals,
}

/** Приложение Hono (createApp), которому seed шлёт запросы ключа. */
export interface AppTarget {
  request(input: string, init: RequestInit): Response | Promise<Response>
}

export interface HistoryCounts {
  operations: number
  undos: number
  edits: number
  keyRequests: number
}

interface Ctx {
  serviceDb: Kysely<Database>
  appDb: Kysely<Database>
  pid: string
  plan: ProjectPlan
  adminId: string
  userId(key: string): string
  /** Основная воронка проекта и её этапы по порядку. */
  pipelineId: string
  stageId(index: number): string
  /** id сделки плана по ключу; undefined — сделки нет (удалили руками, пропущена). */
  dealIds: Map<string, string>
  counts: HistoryCounts
}

/**
 * Пишет данные эпика crm-history проекта `plan` (проект, люди и сделки уже созданы).
 * `knownKeys` — секреты ключей API из файла учётных данных; возвращает секрет тестового ключа
 * проекта (null — ключ с тем же названием уже создан руками: его seed не трогает).
 */
export async function writeHistory(
  serviceDb: Kysely<Database>,
  appDb: Kysely<Database>,
  app: AppTarget,
  plan: ProjectPlan,
  userIds: ReadonlyMap<string, string>,
  adminId: string,
  origin: string,
  knownKeys: readonly ApiKeySecret[],
): Promise<{ counts: HistoryCounts; key: ApiKeySecret | null }> {
  const pid = await findSeedProject(serviceDb, plan.code)
  if (!pid) throw new Error(`проект ${plan.code} не создан`)
  const history = plan.history
  const { stages, dealIds } = await serviceDb.transaction().execute(async (trx) => ({
    stages: await trx
      .selectFrom('stage as s')
      .innerJoin('pipeline as p', 'p.id', 's.pipeline_id')
      .select(['s.id', 's.pipeline_id'])
      .where('p.project_id', '=', pid)
      .where('p.code', '=', history.pipelineCode)
      .where('s.deleted_at', 'is', null)
      .orderBy('s.position')
      .execute(),
    dealIds: await seededIds(trx, pid, 'deal'),
  }))
  const ctx: Ctx = {
    serviceDb,
    appDb,
    pid,
    plan,
    adminId,
    userId(key) {
      const id = userIds.get(key)
      if (!id) throw new Error(`нет пользователя ${key}`)
      return id
    },
    pipelineId: stages[0]?.pipeline_id ?? '',
    stageId(index) {
      const stage = stages[index]
      if (!stage) throw new Error(`нет этапа ${index} воронки ${history.pipelineCode}`)
      return stage.id
    },
    dealIds,
    counts: { operations: 0, undos: 0, edits: 0, keyRequests: 0 },
  }
  // Порядок выполнения — порядок времени: старые операции, запросы ключа (часы назад), свежие.
  for (const op of history.operations.filter((o) => o.ageDays > 0)) await writeOperation(ctx, op)
  const key = await writeApiKey(ctx, app, origin, knownKeys)
  for (const op of history.operations.filter((o) => o.ageDays === 0)) await writeOperation(ctx, op)
  return { counts: ctx.counts, key }
}

const service = <T>(ctx: Ctx, work: (trx: Trx) => Promise<T>) =>
  ctx.serviceDb.transaction().execute(work)

/** Сдвиг времени на `hours` часов назад (часы, а не сутки: не зависят от перехода на летнее). */
const hoursBack = (hours: number) => sql`make_interval(secs => ${Math.round(hours * 3600)})`

// --- Массовые операции -------------------------------------------------------------------------

async function writeOperation(ctx: Ctx, op: PlannedOperation): Promise<void> {
  const { jobs, ops } = await service(ctx, async (trx) => ({
    jobs: await seededIds(trx, ctx.pid, 'bulk_job'),
    ops: await seededIds(trx, ctx.pid, 'history_operation'),
  }))
  let jobId = jobs.get(op.key)
  if (!jobId) {
    const dealIds = op.dealKeys.flatMap((key) => {
      const id = ctx.dealIds.get(key)
      return id ? [id] : []
    })
    if (op.action !== TRANSFER_DEALS_ACTION && dealIds.length === 0) return
    jobId = await startOperation(ctx, op, dealIds)
    const id = jobId
    await service(ctx, (trx) => link(trx, ctx.pid, 'bulk_job', [{ id, key: op.key }]))
    ctx.counts.operations++
  }
  // Законченную задачу исполнитель не трогает; оборванную — доделывает.
  await runBulkJob(ctx.appDb, BULK_ACTIONS, { projectId: ctx.pid, bulkJobId: jobId })
  const operationId = await operationOfJob(ctx, jobId)
  // Операция ничего не изменила (все сделки отказали) — откатывать и править нечего.
  if (!operationId) return
  if (!ops.has(op.key)) {
    const id = jobId
    await service(ctx, async (trx) => {
      if (op.ageDays > 0) await shiftBulkOperation(trx, id, operationId, op.ageDays * 24)
      await link(trx, ctx.pid, 'history_operation', [{ id: operationId, key: op.key }])
    })
  }
  for (const edit of op.edits) await writeEdit(ctx, edit, null)
  if (op.undo && !ops.has(`${op.key}/undo`)) await writeUndo(ctx, op, operationId)
}

/** Запуск массовой операции — как маршрут POST /v1/bulk-jobs; возвращает id задачи. */
async function startOperation(ctx: Ctx, op: PlannedOperation, dealIds: string[]): Promise<string> {
  const initiatorId = ctx.userId(op.initiatorKey)
  return withProject(ctx.appDb, ctx.pid, async (trx) => {
    const action = BULK_ACTIONS.get(op.action)
    const access = await loadMemberAccess(trx, initiatorId)
    if (!action || !access || !bulkAllowed(access.permissions, action)) {
      throw new Error(`массовая операция ${op.key}: у ${op.initiatorKey} нет права на ${op.action}`)
    }
    const selection = op.action === TRANSFER_DEALS_ACTION ? { filter: {} } : { ids: dealIds }
    const params = operationParams(ctx, op)
    const invalid = await action.validate?.({
      params,
      ...('filter' in selection ? { filter: selection.filter } : {}),
      db: trx,
      projectId: ctx.pid,
      permissions: access.permissions,
    })
    if (invalid) throw new Error(`массовая операция ${op.key}: ${JSON.stringify(invalid)}`)
    const { id } = await trx
      .insertInto('bulk_job')
      .values({
        project_id: ctx.pid,
        initiator_id: initiatorId,
        action: op.action,
        selection: JSON.stringify(selection),
        params: JSON.stringify(params),
        ...('ids' in selection ? { total: selection.ids.length } : {}),
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    await audit.record(trx, ctx.pid, {
      action: 'bulk.started',
      actorId: initiatorId,
      ip: null,
      entity: { type: 'bulk_job', id },
      details: {
        action: op.action,
        selection: 'ids' in selection ? 'ids' : 'filter',
        ...('ids' in selection ? { count: selection.ids.length } : {}),
      },
    })
    return id
  })
}

function operationParams(ctx: Ctx, op: PlannedOperation): Record<string, unknown> {
  const p = op.params
  switch (p.kind) {
    case 'stage':
      return { stageId: ctx.stageId(p.stageIndex) }
    case 'owner':
      return { ownerId: ctx.userId(p.ownerKey) }
    case 'transfer':
      return { fromUserId: ctx.userId(p.fromKey), toUserId: ctx.userId(p.toKey) }
    default:
      return {}
  }
}

async function operationOfJob(ctx: Ctx, jobId: string): Promise<string | null> {
  const row = await ctx.serviceDb
    .selectFrom('history_operation')
    .select('id')
    .where('project_id', '=', ctx.pid)
    .where('bulk_job_id', '=', jobId)
    .executeTakeFirst()
  return row?.id ?? null
}

/**
 * Операция массовой задачи `jobId` прошла `hours` часов назад: операция истории (и срок отката),
 * её строки истории и созданное, задача и запись `bulk.started` в журнале.
 */
async function shiftBulkOperation(trx: Trx, jobId: string, operationId: string, hours: number) {
  const shift = hoursBack(hours)
  await sql`
    update bulk_job set created_at = created_at - ${shift}, started_at = started_at - ${shift},
      finished_at = finished_at - ${shift}
    where id = ${jobId}
  `.execute(trx)
  await sql`
    update audit_log set occurred_at = occurred_at - ${shift}
    where entity_type = 'bulk_job' and entity_id = ${jobId}
  `.execute(trx)
  await shiftOperation(trx, operationId, shift)
}

/** Операция истории, её строки истории и созданное — на `shift` назад. */
async function shiftOperation(trx: Trx, operationId: string, shift: ReturnType<typeof hoursBack>) {
  await sql`
    update history_operation set started_at = started_at - ${shift},
      finished_at = finished_at - ${shift}, undo_until = undo_until - ${shift}
    where id = ${operationId}
  `.execute(trx)
  await sql`
    update change_log set occurred_at = occurred_at - ${shift}, recorded_at = recorded_at - ${shift}
    where operation_id = ${operationId}
  `.execute(trx)
  await sql`
    update history_operation_created set created_at = created_at - ${shift}
    where operation_id = ${operationId}
  `.execute(trx)
}

// --- Ручные правки -----------------------------------------------------------------------------

/**
 * Ручная правка `edit` (см. заголовок файла). `created` — id сделок, созданных запросами ключа,
 * по ключу запроса. Правка, которая ничего не изменила или которой сделка отказала (удалена
 * руками), пропускается.
 */
async function writeEdit(
  ctx: Ctx,
  edit: PlannedEdit,
  created: ReadonlyMap<string, string> | null,
): Promise<void> {
  const done = await service(ctx, (trx) => seededIds(trx, ctx.pid, 'change_log'))
  if (done.has(edit.key)) return
  const dealId =
    'dealKey' in edit.deal ? ctx.dealIds.get(edit.deal.dealKey) : created?.get(edit.deal.requestKey)
  if (!dealId) return
  const userId = ctx.userId(edit.byKey)
  const change = edit.change
  const params =
    change.kind === 'stage'
      ? { stageId: ctx.stageId(change.stageIndex) }
      : change.kind === 'owner'
        ? { ownerId: ctx.userId(change.ownerKey) }
        : {}
  const changeId = await withProject(ctx.appDb, ctx.pid, async (trx) => {
    const access = await loadMemberAccess(trx, userId)
    if (!access) throw new Error(`ручная правка ${edit.key}: ${edit.byKey} не участник проекта`)
    const bulk: BulkContext = {
      bulkJobId: '',
      projectId: ctx.pid,
      initiatorId: userId,
      timeZone: null,
      access,
      viewer: await resolveViewer(trx, userId, PROJECT_TEAMS, access.permissions.pipelines),
      params,
    }
    try {
      await EDIT_ACTIONS[change.kind].apply(trx, dealId, bulk)
    } catch (error) {
      if (error instanceof BulkRecordError) return null
      throw error
    }
    const row = await trx
      .selectFrom('change_log')
      .select('id')
      .where('entity_type', '=', 'deal')
      .where('entity_id', '=', dealId)
      .where('actor_id', '=', userId)
      .where('operation_id', 'is', null)
      .orderBy(sql`coalesce(recorded_at, occurred_at)`, 'desc')
      .orderBy('id', 'desc')
      .executeTakeFirst()
    return row?.id ?? null
  })
  if (!changeId) return
  await service(ctx, (trx) => link(trx, ctx.pid, 'change_log', [{ id: changeId, key: edit.key }]))
  ctx.counts.edits++
}

// --- Откат -------------------------------------------------------------------------------------

/** Откат операции `operationId` администратором seed: запуск движком и выполнение до конца. */
async function writeUndo(ctx: Ctx, op: PlannedOperation, operationId: string): Promise<void> {
  const queued: BulkJobMessage[] = []
  const started = await withProject(ctx.appDb, ctx.pid, (trx) =>
    startUndo(
      trx,
      UNDO_REGISTRY,
      { actorId: ctx.adminId, target: { operationId } },
      async (_trx, message) => {
        queued.push(message)
      },
    ),
  )
  let undoId: string
  if (started.ok) {
    undoId = started.value.undoId
    ctx.counts.undos++
  } else if (started.code === 'OPERATION_ALREADY_UNDONE') {
    // Откат запущен прошлым запуском, а пометка не записана: доделать и пометить его.
    const row = await ctx.serviceDb
      .selectFrom('history_operation as o')
      .innerJoin('history_operation as u', 'u.id', 'o.undone_by')
      .select(['u.id', 'u.bulk_job_id'])
      .where('o.id', '=', operationId)
      .executeTakeFirstOrThrow()
    undoId = row.id
    if (row.bulk_job_id) queued.push({ projectId: ctx.pid, bulkJobId: row.bulk_job_id })
  } else {
    throw new Error(`откат ${op.key}: отказ ${started.code}`)
  }
  for (const message of queued) await runBulkJob(ctx.appDb, BULK_ACTIONS, message)
  await service(ctx, (trx) =>
    link(trx, ctx.pid, 'history_operation', [{ id: undoId, key: `${op.key}/undo` }]),
  )
}

// --- Тестовый ключ API -------------------------------------------------------------------------

/** Тестовый ключ: создание или секрет из файла, запросы, ручные правки после них. */
async function writeApiKey(
  ctx: Ctx,
  app: AppTarget,
  origin: string,
  knownKeys: readonly ApiKeySecret[],
): Promise<ApiKeySecret | null> {
  const plan = ctx.plan.history.apiKey
  const key = await service(ctx, (trx) => ensureApiKey(trx, ctx, plan.name, knownKeys))
  if (!key) return null
  const created = await service(ctx, async (trx) => {
    const deals = await seededIds(trx, ctx.pid, 'deal')
    return new Map(
      plan.requests.flatMap((r) => {
        const id = deals.get(`${r.key}/deal`)
        return id ? [[r.key, id] as const] : []
      }),
    )
  })
  for (const request of plan.requests) {
    await writeKeyRequest(ctx, app, origin, key, request, created)
  }
  for (const edit of plan.edits) await writeEdit(ctx, edit, created)
  return key
}

/**
 * Ключ проекта: создаётся (секрет — новый) или находится по пометке; секрет из файла, который
 * не подходит к отпечатку в базе (файл потерян), заменяется новым. null — ключ с тем же
 * названием создан руками.
 */
async function ensureApiKey(
  trx: Trx,
  ctx: Ctx,
  name: string,
  knownKeys: readonly ApiKeySecret[],
): Promise<ApiKeySecret | null> {
  const project = ctx.plan.code
  const id = (await seededIds(trx, ctx.pid, 'api_key')).get('api-key')
  if (id) {
    const row = await trx
      .selectFrom('api_key')
      .select('secret_hash')
      .where('id', '=', id)
      .executeTakeFirstOrThrow()
    const known = knownKeys.find(
      (k) => k.apiKeyId === id && hashApiKeySecret(k.secret) === row.secret_hash,
    )
    if (known) return known
    const issued = issueApiKeySecret()
    await trx
      .updateTable('api_key')
      .set({ secret_hash: issued.hash, secret_prefix: issued.shownPrefix })
      .where('id', '=', id)
      .execute()
    return { project, name, apiKeyId: id, secret: issued.secret }
  }
  const role = await trx
    .selectFrom('role')
    .select(['id', 'name'])
    .where('project_id', '=', ctx.pid)
    .where('template_key', '=', SEED_API_KEY_ROLE)
    .executeTakeFirstOrThrow()
  const issued = issueApiKeySecret()
  const inserted = await trx
    .insertInto('api_key')
    .values({
      project_id: ctx.pid,
      name,
      role_id: role.id,
      secret_hash: issued.hash,
      secret_prefix: issued.shownPrefix,
      created_by: ctx.adminId,
      expires_at: null,
    })
    // Ключ с тем же названием, созданный руками, остаётся; ключ плана не создаётся.
    .onConflict((oc) => oc.doNothing())
    .returning('id')
    .executeTakeFirst()
  if (!inserted) return null
  await audit.record(trx, ctx.pid, {
    action: 'api_key.created',
    actorId: ctx.adminId,
    ip: null,
    entity: { type: 'api_key', id: inserted.id },
    details: { name, role: { id: role.id, name: role.name }, expiresAt: null },
  })
  await link(trx, ctx.pid, 'api_key', [{ id: inserted.id, key: 'api-key' }])
  return { project, name, apiKeyId: inserted.id, secret: issued.secret }
}

/** Заметка, которую ключ написал запросом `noteKey`: id и сделка. */
interface KeyNoteTarget {
  id: string
  dealId: string
}

/** Запрос ключа к приложению: метод (по умолчанию POST), путь, тело и ожидаемый код. */
interface KeyRequestCall {
  method?: 'PATCH' | 'DELETE'
  path: string
  /** undefined — без тела. */
  body: unknown
  expected: number
}

/**
 * Запрос ключа `request`; null — его сделки или заметки больше нет. `note` — заметка правки или
 * удаления (keyNoteOf).
 */
function requestOf(
  ctx: Ctx,
  request: PlannedKeyRequest,
  created: ReadonlyMap<string, string>,
  note: KeyNoteTarget | null,
): KeyRequestCall | null {
  const deal = (target: { dealKey: string } | { requestKey: string }) =>
    'dealKey' in target ? ctx.dealIds.get(target.dealKey) : created.get(target.requestKey)
  const contact = (c: { firstName: string; lastName: string; email: string }) => ({
    firstName: c.firstName,
    lastName: c.lastName,
    emails: [c.email],
  })
  switch (request.kind) {
    case 'contact':
      return { path: '/v1/contacts', body: contact(request.contact), expected: 201 }
    case 'deal':
      return {
        path: '/v1/deals',
        body: {
          title: request.title,
          pipelineId: ctx.pipelineId,
          stageId: ctx.stageId(request.stageIndex),
          contact: contact(request.contact),
        },
        expected: 201,
      }
    case 'note': {
      const id = deal(request.deal)
      return id
        ? { path: `/v1/deals/${id}/notes`, body: { text: request.text }, expected: 201 }
        : null
    }
    case 'stage': {
      const id = deal({ dealKey: request.dealKey })
      return id
        ? {
            path: `/v1/deals/${id}/stage`,
            body: { stageId: ctx.stageId(request.stageIndex) },
            expected: 200,
          }
        : null
    }
    case 'owner': {
      const id = deal({ dealKey: request.dealKey })
      return id
        ? {
            path: `/v1/deals/${id}/owner`,
            body: { ownerId: ctx.userId(request.ownerKey) },
            expected: 200,
          }
        : null
    }
    case 'note-edit':
      return note
        ? {
            method: 'PATCH',
            path: `/v1/deals/${note.dealId}/notes/${note.id}`,
            body: { text: request.text },
            expected: 200,
          }
        : null
    case 'note-delete':
      return note
        ? {
            method: 'DELETE',
            path: `/v1/deals/${note.dealId}/notes/${note.id}`,
            body: undefined,
            expected: 204,
          }
        : null
  }
}

/**
 * Заметка, которую ключ написал запросом `noteKey`, — по созданному операцией этого запроса
 * (`ops` — операции запросов по ключу плана); и при повторном запуске seed, когда сам запрос
 * пропущен. null — запроса или заметки нет.
 */
async function keyNoteOf(
  ctx: Ctx,
  ops: ReadonlyMap<string, string>,
  noteKey: string,
): Promise<KeyNoteTarget | null> {
  const operationId = ops.get(noteKey)
  if (!operationId) return null
  const row = await ctx.serviceDb
    .selectFrom('history_operation_created as c')
    .innerJoin('note as n', 'n.id', 'c.entity_id')
    .select(['n.id', 'n.deal_id'])
    .where('c.operation_id', '=', operationId)
    .where('c.entity_type', '=', 'note')
    .executeTakeFirst()
  return row?.deal_id ? { id: row.id, dealId: row.deal_id } : null
}

/** Ответ запроса ключа: код и тело JSON (без тела — `{}`). */
async function keyCall(
  app: AppTarget,
  origin: string,
  key: ApiKeySecret,
  idempotencyKey: string,
  call: KeyRequestCall,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await app.request(call.path, {
    method: call.method ?? 'POST',
    headers: {
      origin,
      authorization: `Bearer ${key.secret}`,
      ...(call.body === undefined ? {} : { 'content-type': 'application/json' }),
      [IDEMPOTENCY_KEY_HEADER]: idempotencyKey,
    },
    ...(call.body === undefined ? {} : { body: JSON.stringify(call.body) }),
  })
  const text = await res.text()
  let json: Record<string, unknown> = {}
  try {
    json = JSON.parse(text) as Record<string, unknown>
  } catch {
    // Тело не JSON — код ответа скажет сам.
  }
  return { status: res.status, json }
}

/**
 * Запрос ключа `request`: HTTP-запрос к приложению, затем — служебной ролью — сдвиг времени его
 * операции на `hoursAgo` часов назад и пометки (операция; созданные сделка и контакт — как
 * записи seed, их удаляет --reset). Сделка или контакт плана, которых больше нет, — запрос
 * пропускается.
 */
async function writeKeyRequest(
  ctx: Ctx,
  app: AppTarget,
  origin: string,
  key: ApiKeySecret,
  request: PlannedKeyRequest,
  created: Map<string, string>,
): Promise<void> {
  const ops = await service(ctx, (trx) => seededIds(trx, ctx.pid, 'history_operation'))
  if (ops.has(request.key)) return
  const note =
    request.kind === 'note-edit' || request.kind === 'note-delete'
      ? await keyNoteOf(ctx, ops, request.noteKey)
      : null
  const call = requestOf(ctx, request, created, note)
  if (!call) return
  const answer = await keyCall(app, origin, key, `seed:${ctx.plan.code}:${request.key}`, call)
  if (answer.status !== call.expected) {
    // В тексте — только код ответа и код ошибки: секрета ключа в нём нет.
    throw new Error(
      `запрос тестового ключа ${request.key}: ответ ${answer.status} ${String(answer.json.code ?? '')}`,
    )
  }
  const recordId =
    request.kind === 'stage' || request.kind === 'owner'
      ? ctx.dealIds.get(request.dealKey)
      : request.kind === 'note-edit' || request.kind === 'note-delete'
        ? note?.id
        : (answer.json.id as string | undefined)
  if (!recordId) throw new Error(`запрос тестового ключа ${request.key}: в ответе нет id`)
  // Операция запроса — по записи, которую он создал или изменил: и для нового ответа, и для
  // повтора сохранённого (Idempotency-Key).
  const operation = await ctx.serviceDb
    .selectFrom('history_operation as o')
    .innerJoin('history_operation_record as r', 'r.operation_id', 'o.id')
    .select('o.id')
    .where('o.project_id', '=', ctx.pid)
    .where('o.api_key_id', '=', key.apiKeyId)
    .where('r.entity_id', '=', recordId)
    .where('o.id', 'not in', [...ops.values(), '00000000-0000-0000-0000-000000000000'])
    .orderBy('o.started_at', 'desc')
    .executeTakeFirst()
  // Запрос ничего не изменил (сделка уже у этого ответственного или на этом этапе — например,
  // осталась от прошлого запуска после --reset): операции нет, помечать нечего.
  if (!operation) return
  const dealId = request.kind === 'deal' ? recordId : null
  const contactId =
    request.kind === 'contact'
      ? recordId
      : request.kind === 'deal'
        ? (answer.json.primaryContactId as string | undefined)
        : undefined
  await service(ctx, async (trx) => {
    const shift = hoursBack(request.hoursAgo)
    // Время начала операции — из базы (в JS теряются микросекунды).
    const startedAt = sql`(select started_at from history_operation where id = ${operation.id})`
    // Запись запроса в журнале — той же транзакции, что операция: то же время начала.
    await sql`
      update audit_log set occurred_at = occurred_at - ${shift}
      where actor_api_key_id = ${key.apiKeyId} and occurred_at = ${startedAt}
    `.execute(trx)
    // Созданное запросом — тогда же, когда запрос.
    for (const table of ['deal', 'contact', 'note'] as const) {
      await sql`
        update ${sql.table(table)} set created_at = created_at - ${shift},
          updated_at = updated_at - ${shift}
        where id in (
          select entity_id from history_operation_created
          where operation_id = ${operation.id} and entity_type = ${table}
        )
      `.execute(trx)
    }
    // Правка и удаление заметки — тогда же, когда запрос.
    if (request.kind === 'note-edit' || request.kind === 'note-delete') {
      await sql`
        update note set deleted_at = deleted_at - ${shift},
          updated_at = case when updated_at >= ${startedAt} then updated_at - ${shift}
            else updated_at end
        where id = ${recordId}
      `.execute(trx)
    }
    await sql`
      update deal set stage_changed_at = stage_changed_at - ${shift}
      where id in (
        select entity_id from history_operation_record where operation_id = ${operation.id}
      ) and stage_changed_at >= ${startedAt}
    `.execute(trx)
    await shiftOperation(trx, operation.id, shift)
    await link(trx, ctx.pid, 'history_operation', [{ id: operation.id, key: request.key }])
    if (dealId) await link(trx, ctx.pid, 'deal', [{ id: dealId, key: `${request.key}/deal` }])
    if (contactId) {
      await link(trx, ctx.pid, 'contact', [{ id: contactId, key: `${request.key}/contact` }])
    }
  })
  if (dealId) created.set(request.key, dealId)
  ctx.counts.keyRequests++
}
