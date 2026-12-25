import {
  can,
  DEFAULT_TASK_BUSY,
  isCalendarDay,
  type TaskBusy,
  type TaskPriority,
} from '@alpi/shared'
import { OpenAPIHono } from '@hono/zod-openapi'
import { sql } from 'kysely'
import { diffFields, type FieldChange, recordChanges } from '../change-log/record.ts'
import { type Ctx, fail, ok, refusalHook, refuse, typed, UUID } from '../contacts/http.ts'
import { contactScopePredicate } from '../contacts/scope.ts'
import { closedDealIds } from '../deals/scope.ts'
import { emitTaskEvent } from '../events/task-events.ts'
import { rememberRemoved } from '../files/content.ts'
import { readTaskListFilter } from '../filters/tasks.ts'
import { taskFromPipedriveRoutes } from '../from-pipedrive/routes.ts'
import { type PermissionsEnv, requirePermission } from '../middleware/permissions.ts'
import { notifyTaskAssignment } from '../notifications/notifications.ts'
import { OUT_OF_TRASH, trashedBy, trashedBySomeone } from '../trash/mark.ts'
import { checkListValue } from '../value-lists/value-lists.ts'
import { listTasks, type TaskListQuery, taskListZones, taskOwners, withLinkNames } from './list.ts'
import {
  completeTaskRoute,
  createTaskRoute,
  deleteTaskRoute,
  getTaskRoute,
  listTasksRoute,
  type OWNERS_MODES,
  patchTaskRoute,
  reopenTaskRoute,
  taskOwnersRoute,
} from './openapi.ts'
import { taskDealLinkAllowed } from './scope.ts'
import {
  checkTaskOwner,
  lockDealsOfTasks,
  type Result,
  reloadTask,
  TASK_LOGGED_FIELDS,
  type TaskContext,
  type TaskRow,
  type TaskView,
  taskContext,
  taskView,
  visibleTask,
  withoutClosedDeals,
  writableTask,
} from './store.ts'

export type { TaskOwner } from './list.ts'
export type { TasksErrorCode, TaskView } from './store.ts'

// Задачи проекта (тикет crm-tasks/04; .scratch/crm-tasks/spec.md, «API и события», «Права»):
// маршруты `/v1/tasks` (снаружи — /api/v1/tasks) — и сессией, и ключом API, одними функциями.
//
// - Охват — tasks/scope.ts (тикет 03): вне охвата чтения — 404, как несуществующая; в охвате
//   чтения, но не записи — 403. Право действия проверяет requirePermission маршрута.
// - Ответственный — любой действующий участник проекта, как в Pipedrive (taskOwnerAllowed, тикет
//   crm-tasks/14): внешний ключ task_owner_fkey отключённого участника пропускает, поэтому
//   проверка здесь. Передача (смена ответственного) — это изменение задачи: нужна запись в
//   текущую задачу; новый ответственный может быть вне охвата того, кто передаёт, — тогда задача
//   уходит из его охвата. У ключа API «себя» нет: ответственного он называет всегда; с охватом
//   «свои» или «команда» он не видит ни одной задачи, но создать задачу на участника может.
// - Сделка — в охвате сделок (taskDealLinkAllowed); организация и люди — живые записи проекта.
// - Все проверки — до первой записи: ответ 4xx фиксирует транзакцию запроса
//   (middleware/project-context.ts), и отказ не должен оставить ни строки, ни события.
// - Каждое изменение пишется в change_log (`entity_type = 'task'`, автор — пользователь или
//   ключ) и даёт событие task.* (events/task-events.ts) той же транзакцией; запрос без
//   изменений не пишет ни того, ни другого.
// - Новый ответственный — не автор изменения: «вам призначили задачу» в колокольчик той же
//   транзакцией (notifications/notifications.ts, тикет crm-tasks/11), после всех проверок.
// - Корзина — как у заметок: удаление ставит `deleted_at`; восстановить и удалить окончательно
//   — только сессией, с правами «Кошик». Восстановление события не даёт, как у сделок, а
//   окончательное удаление не пишется в журнал проекта, как у заметок (решено без владельца —
//   подтвердить).

const invalid = (path: string) => refuse(400, 'INVALID_TASK', { path })

/** Поля задачи из тела создания или изменения (после схемы openapi.ts). */
export interface TaskInput {
  typeId?: string
  subject?: string | null
  startDate?: string | null
  startTime?: string | null
  endDate?: string | null
  endTime?: string | null
  priority?: TaskPriority | null
  busy?: TaskBusy
  note?: string | null
  location?: string | null
  ownerId?: string
  dealId?: string | null
  organizationId?: string | null
  contactIds?: string[]
}

/** Задача после изменения: значения столбцов. */
interface TaskValues {
  type_id: string
  subject: string
  start_date: string | null
  start_time: string | null
  end_date: string | null
  end_time: string | null
  priority: string | null
  busy: string
  note: string | null
  location: string | null
  owner_id: string
  deal_id: string | null
  organization_id: string | null
}

/** Дата `date`, сдвинутая на столько дней, на сколько `to` позже `from`. */
export function shiftDate(date: string, from: string, to: string): string {
  const delta = Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)
  return new Date(Date.parse(`${date}T00:00:00Z`) + delta).toISOString().slice(0, 10)
}

type Period = Pick<TaskValues, 'start_date' | 'start_time' | 'end_date' | 'end_time'>

/**
 * Дата и время задачи после изменения. Начало и конец — существующие дни с годом в границах, конец
 * не раньше начала, время конца — только с временем начала. Иначе 400 с полем. Дата, которая уже
 * лежит в задаче (`before`), заново не проверяется: границы года появились позже неё
 * (crm-pipedrive-look/87).
 *
 * Задача без даты (тикет crm-tasks/16): `startDate: null` снимает дату вместе с концом и временем;
 * присланные с ним дата конца или время — отказ, как и пустая дата конца при заданном начале. Отказ
 * называет пустую дату из двух (`endDate` без начала — `startDate`) или само лишнее время.
 */
function periodOf(input: TaskInput, before: TaskRow | undefined): Result<Period> {
  const start = input.startDate === undefined ? (before?.start_date ?? null) : input.startDate
  if (start === null) {
    if (input.endDate) return invalid('startDate')
    if (input.startTime) return invalid('startTime')
    if (input.endTime) return invalid('endTime')
    return ok({ start_date: null, start_time: null, end_date: null, end_time: null })
  }
  // Начало проверяется до сдвига конца: сдвиг на несуществующий день посчитать нельзя.
  if (start !== before?.start_date && !isCalendarDay(start)) return invalid('startDate')
  if (input.endDate === null) return invalid('endDate')
  // Сдвиг начала без конца двигает и конец: длительность задачи сохраняется.
  const end =
    input.endDate ??
    (before && before.start_date !== null && before.end_date !== null
      ? shiftDate(before.end_date, before.start_date, start)
      : start)
  const startTime = input.startTime === undefined ? (before?.start_time ?? null) : input.startTime
  const endTime = input.endTime === undefined ? (before?.end_time ?? null) : input.endTime
  if (end !== before?.end_date && !isCalendarDay(end)) return invalid('endDate')
  if (endTime !== null && startTime === null) return invalid('endTime')
  if (end < start) return invalid('endDate')
  if (end === start && endTime !== null && endTime < (startTime ?? '')) return invalid('endTime')
  return ok({ start_date: start, start_time: startTime, end_date: end, end_time: endTime })
}

/** Тип задачи проекта: название; архивный — только если он уже стоит у задачи (`current`). */
async function checkType(
  ctx: Pick<TaskContext, 'db' | 'projectId'>,
  typeId: string,
  current?: string,
): Promise<Result<string>> {
  const type = await ctx.db
    .selectFrom('task_type')
    .select(['name', 'archived_at'])
    .where('id', '=', typeId)
    .where('project_id', '=', ctx.projectId)
    .executeTakeFirst()
  if (!type) return refuse(404, 'TASK_TYPE_NOT_FOUND')
  if (type.archived_at !== null && typeId !== current) return refuse(422, 'TASK_TYPE_ARCHIVED')
  return ok(type.name)
}

async function checkOrganization(ctx: TaskContext, id: string): Promise<Result<null>> {
  const row = await ctx.db
    .selectFrom('organization')
    .select('id')
    .where('id', '=', id)
    .where('project_id', '=', ctx.projectId)
    .where('deleted_at', 'is', null)
    .executeTakeFirst()
  return row ? ok(null) : refuse(404, 'ORGANIZATION_NOT_FOUND')
}

/**
 * Новые люди задачи: живые контакты проекта, не слитые, в охвате контактов роли — чтения и
 * изменения, как привязка контакта к сделке (deals/deals.ts, liveContact 'bind'); без права
 * «контакты: смотреть» — никого. Контакт вне охвата отвечает так же, как несуществующий: 404 с
 * его id, — ответ не выдаёт, есть ли такой контакт. Строки блокируются FOR SHARE до конца
 * транзакции: удаление контакта (FOR UPDATE) подождёт, и задача не встанет на удаляемый контакт.
 */
async function checkContacts(ctx: TaskContext, ids: readonly string[]): Promise<Result<null>> {
  if (ids.length === 0) return ok(null)
  const { read, write } = ctx.permissions.scopes.contacts
  const rows = can(ctx.permissions, 'contacts', 'view')
    ? await ctx.db
        .selectFrom('contact')
        .select('id')
        .where('id', 'in', [...ids])
        .where('project_id', '=', ctx.projectId)
        .where('deleted_at', 'is', null)
        // Слитый контакт скрыт (тикет crm-intake/01): условие охвата отсекает и его.
        .where((eb) => contactScopePredicate(eb, read, ctx.viewer))
        .where((eb) => contactScopePredicate(eb, write, ctx.viewer))
        .orderBy('id')
        .forShare()
        .execute()
    : []
  const found = new Set(rows.map((r) => r.id))
  const missing = ids.find((id) => !found.has(id))
  return missing === undefined ? ok(null) : refuse(404, 'CONTACT_NOT_FOUND', { contactId: missing })
}

/** id без повторов, по порядку — как их отдаёт ответ (store.ts, contact_ids). */
const normalizeIds = (ids: readonly string[]) =>
  [...new Set(ids.map((id) => id.toLowerCase()))].sort()

/**
 * Проверяет новые значения задачи против прежних (`before`; нет — создание): каждая проверка —
 * только для того, что меняется. Тема пустая — название типа.
 */
async function prepare(
  ctx: TaskContext,
  input: TaskInput,
  before: TaskRow | undefined,
): Promise<Result<{ values: TaskValues; contactIds: string[] | undefined }>> {
  const ownerId = input.ownerId ?? before?.owner_id ?? ctx.actorId
  // id записей — строчными, как их хранит и отдаёт база: иначе «A» и «a» сравнились бы как разные.
  const typeId = input.typeId?.toLowerCase() ?? before?.type_id
  const dealId = input.dealId === undefined ? undefined : (input.dealId?.toLowerCase() ?? null)
  const organizationId =
    input.organizationId === undefined ? undefined : (input.organizationId?.toLowerCase() ?? null)
  const period = periodOf(input, before)
  if (!period.ok) return period
  if (typeId === undefined) return invalid('typeId')
  // У ключа API «себя» нет: ответственного он называет сам.
  if (ownerId === null) return invalid('ownerId')
  const values: TaskValues = {
    type_id: typeId,
    subject: '',
    ...period.value,
    priority: input.priority === undefined ? (before?.priority ?? null) : input.priority,
    busy: input.busy ?? before?.busy ?? DEFAULT_TASK_BUSY,
    note: input.note === undefined ? (before?.note ?? null) : input.note === '' ? null : input.note,
    // Пустое место — не указано, как у должности контакта.
    location:
      input.location === undefined ? (before?.location ?? null) : input.location?.trim() || null,
    owner_id: ownerId,
    deal_id: dealId === undefined ? (before?.deal_id ?? null) : dealId,
    organization_id:
      organizationId === undefined ? (before?.organization_id ?? null) : organizationId,
  }
  const typeName = await checkType(ctx, typeId, before?.type_id)
  if (!typeName.ok) return typeName
  const subject = input.subject === undefined ? before?.subject : input.subject?.trim()
  values.subject = subject ? subject : typeName.value
  if (ownerId !== before?.owner_id) {
    const owner = await checkTaskOwner(ctx, ownerId)
    if (!owner.ok) return owner
  }
  if (values.deal_id !== null && values.deal_id !== before?.deal_id) {
    if (!(await taskDealLinkAllowed(ctx, values.deal_id))) {
      return refuse(403, 'PERMISSION_DENIED', { path: 'dealId' })
    }
  }
  if (values.organization_id !== null && values.organization_id !== before?.organization_id) {
    const organization = await checkOrganization(ctx, values.organization_id)
    if (!organization.ok) return organization
  }
  let contactIds: string[] | undefined
  if (input.contactIds !== undefined) {
    const ids = normalizeIds(input.contactIds)
    const current = before?.contact_ids ?? []
    if (JSON.stringify(ids) !== JSON.stringify(current)) {
      // Проверяются только добавленные: уже привязанный человек, который позже ушёл из охвата
      // роли, не мешает менять задачу (и его можно отвязать).
      const contacts = await checkContacts(
        ctx,
        ids.filter((id) => !current.includes(id)),
      )
      if (!contacts.ok) return contacts
      contactIds = ids
    }
  }
  return ok({ values, contactIds })
}

/** Люди задачи заменяются целиком: удаление и вставка (migrations/0036_tasks.ts). */
async function replaceContacts(ctx: TaskContext, taskId: string, ids: readonly string[]) {
  await ctx.db.deleteFrom('task_contact').where('task_id', '=', taskId).execute()
  if (ids.length === 0) return
  await ctx.db
    .insertInto('task_contact')
    .values(ids.map((id) => ({ project_id: ctx.projectId, task_id: taskId, contact_id: id })))
    .execute()
}

/** «Вам призначили задачу» ответственному `ownerId`; себе — ничего (notifyTaskAssignment). */
function notifyOwner(ctx: TaskContext, ownerId: string, taskId: string) {
  return notifyTaskAssignment(ctx.db, {
    projectId: ctx.projectId,
    recipientId: ownerId,
    taskIds: [taskId],
    actorId: ctx.actorId,
    actorApiKeyId: ctx.actorApiKeyId,
  })
}

/** После записи: история «было → стало», событие и ответ — задача после изменения. */
async function finish(
  ctx: TaskContext,
  before: TaskRow,
  kind: 'updated' | 'completed',
): Promise<TaskView> {
  const after = await reloadTask(ctx, before.id)
  const view = taskView(after)
  await recordChanges(
    ctx,
    { type: 'task', id: before.id },
    diffFields(taskView(before), view, TASK_LOGGED_FIELDS),
  )
  await emitTaskEvent(ctx, kind, after)
  return view
}

// ---- Действия -------------------------------------------------------------------------------

/** Дата, время и тип будущих задач — до их создания: массовое действие со сделками (crm-deals/29). */
export async function checkTaskTemplate(
  ctx: Pick<TaskContext, 'db' | 'projectId'>,
  input: TaskInput,
): Promise<Result<unknown>> {
  const period = periodOf(input, undefined)
  if (!period.ok) return period
  return input.typeId === undefined ? invalid('typeId') : checkType(ctx, input.typeId)
}

/** Создать задачу. `notify: false` — ответственному сообщит вызывающий: одним уведомлением на все. */
export async function createTask(
  ctx: TaskContext,
  input: TaskInput,
  { notify = true }: { notify?: boolean } = {},
): Promise<Result<TaskView>> {
  const prepared = await prepare(ctx, input, undefined)
  if (!prepared.ok) return prepared
  const { values, contactIds } = prepared.value
  const { id } = await ctx.db
    .insertInto('task')
    .values({
      project_id: ctx.projectId,
      ...values,
      created_by: ctx.actorId,
      api_key_id: ctx.actorApiKeyId,
    })
    .returning('id')
    .executeTakeFirstOrThrow()
  if (contactIds) await replaceContacts(ctx, id, contactIds)
  if (notify) await notifyOwner(ctx, values.owner_id, id)
  const row = await reloadTask(ctx, id)
  await emitTaskEvent(ctx, 'created', row)
  return ok(taskView(row))
}

/** Изменить задачу. `notify: false` — новому ответственному сообщит вызывающий, как у createTask. */
export async function updateTask(
  ctx: TaskContext,
  id: string,
  input: TaskInput,
  { notify = true }: { notify?: boolean } = {},
): Promise<Result<TaskView>> {
  // Сделка новой привязки — до строки задачи (deal-transfer.ts, порядок блокировок). Можно ли к
  // ней привязать, отвечает prepare: он же проверяет остальное.
  if (input.dealId) await taskDealLinkAllowed(ctx, input.dealId)
  const found = await writableTask(ctx, id)
  if (!found.ok) return found
  const before = found.value
  // Сделку закрытой воронки ответ не называет (withoutClosedDeals), и форма присылает её пустой:
  // это «не менялась», а не «отвязать» (тикет crm-build/33).
  const { dealId, ...rest } = input
  const hidden =
    dealId === null &&
    (await closedDealIds(ctx.db, ctx.viewer.pipelines, [before.deal_id])).size > 0
  const prepared = await prepare(ctx, hidden ? rest : input, before)
  if (!prepared.ok) return prepared
  const { values, contactIds } = prepared.value
  const changed = (Object.keys(values) as (keyof TaskValues)[]).filter(
    (column) => values[column] !== before[column],
  )
  if (changed.length === 0 && contactIds === undefined) return ok(taskView(before))
  await ctx.db
    .updateTable('task')
    .set({ ...Object.fromEntries(changed.map((c) => [c, values[c]])), updated_at: sql`now()` })
    .where('id', '=', before.id)
    .execute()
  if (contactIds) await replaceContacts(ctx, before.id, contactIds)
  if (notify && changed.includes('owner_id')) await notifyOwner(ctx, values.owner_id, before.id)
  return ok(await finish(ctx, before, 'updated'))
}

/**
 * Отметить выполненной: время — сейчас, кто — пользователь (у ключа — null). Уже выполненная
 * не меняется; переданный другой `result` заменяет прежний — это изменение задачи.
 */
export async function completeTask(
  ctx: TaskContext,
  id: string,
  result: string | null | undefined,
): Promise<Result<TaskView>> {
  if (UUID.test(id)) await lockDealsOfTasks(ctx, [id])
  const found = await writableTask(ctx, id)
  if (!found.ok) return found
  const before = found.value
  const problem = await checkListValue(ctx.db, ctx.projectId, 'taskResults', result, before.result)
  if (problem === 'unknown') return invalid('result')
  if (problem) return refuse(422, 'TASK_RESULT_ARCHIVED', { path: 'result' })
  if (before.done_at !== null) {
    if (result === undefined || result === before.result) return ok(taskView(before))
    await ctx.db
      .updateTable('task')
      .set({ result, updated_at: sql`now()` })
      .where('id', '=', before.id)
      .execute()
    return ok(await finish(ctx, before, 'updated'))
  }
  await ctx.db
    .updateTable('task')
    .set({
      done_at: sql`now()`,
      done_by: ctx.actorId,
      result: result ?? null,
      updated_at: sql`now()`,
    })
    .where('id', '=', before.id)
    .execute()
  return ok(await finish(ctx, before, 'completed'))
}

/** Открыть снова: снимает выполнение и результат; событие — task.updated. */
async function reopenTask(ctx: TaskContext, id: string): Promise<Result<TaskView>> {
  const found = await writableTask(ctx, id)
  if (!found.ok) return found
  const before = found.value
  if (before.done_at === null) return ok(taskView(before))
  await ctx.db
    .updateTable('task')
    .set({ done_at: null, done_by: null, result: null, updated_at: sql`now()` })
    .where('id', '=', before.id)
    .execute()
  return ok(await finish(ctx, before, 'updated'))
}

function deletedAtChange(before: Date | string | null, after: Date | string | null): FieldChange {
  const iso = (value: Date | string | null) =>
    value === null ? null : new Date(value).toISOString()
  return { field: 'deletedAt', before: iso(before), after: iso(after) }
}

/**
 * В корзину: кто положил — пользователь или ключ API; событие task.deleted. Зовут маршрут и движок
 * отката (history/bulk-undo/owners.ts) с правами того, кто откатывает.
 */
export async function trashTask(ctx: TaskContext, id: string): Promise<Result<null>> {
  const found = await writableTask(ctx, id)
  if (!found.ok) return found
  const { deleted_at } = await ctx.db
    .updateTable('task')
    .set({ deleted_at: sql`now()`, ...trashedBy(ctx) })
    .where('id', '=', found.value.id)
    .returning('deleted_at')
    .executeTakeFirstOrThrow()
  await recordChanges(ctx, { type: 'task', id: found.value.id }, [
    deletedAtChange(null, deleted_at),
  ])
  await emitTaskEvent(ctx, 'deleted', found.value)
  return ok(null)
}

/** Из корзины («Кошик», только сессия): задача возвращается как была. */
async function restoreTask(ctx: TaskContext, id: string): Promise<Result<TaskView>> {
  const found = await writableTask(ctx, id, 'any')
  if (!found.ok) return found
  const row = found.value
  if (row.deleted_at === null) return refuse(409, 'NOT_IN_TRASH')
  await ctx.db
    .updateTable('task')
    .set({ ...OUT_OF_TRASH, updated_at: sql`now()` })
    .where('id', '=', row.id)
    .execute()
  await recordChanges(ctx, { type: 'task', id: row.id }, [deletedAtChange(row.deleted_at, null)])
  return ok(taskView(await reloadTask(ctx, row.id)))
}

/** Окончательно из корзины: строка уходит вместе с людьми и историей (триггер 0036). */
async function purgeTask(ctx: TaskContext, id: string): Promise<Result<null>> {
  const found = await writableTask(ctx, id, 'any')
  if (!found.ok) return found
  if (found.value.deleted_at === null) return refuse(409, 'NOT_IN_TRASH')
  // Файлы уходят каскадом: убранный человеком перенос из Pipedrive возвращать не должен.
  const files = await ctx.db
    .selectFrom('file')
    .select(['id', 'deleted_by', 'deleted_by_api_key_id'])
    .where('task_id', '=', found.value.id)
    .execute()
  await rememberRemoved(
    ctx.db,
    files.filter(trashedBySomeone).map((file) => file.id),
  )
  await ctx.db.deleteFrom('task').where('id', '=', found.value.id).execute()
  return ok(null)
}

// ---- Маршруты -------------------------------------------------------------------------------

// Тела и строки запроса уже проверены схемой маршрута (openapi.ts), но c.req.valid() отдаёт их
// здесь как unknown: тип значения указывается явно, по той же схеме.

const respond = <T>(c: Ctx, outcome: Result<T>) =>
  outcome.ok ? c.json(outcome.value as object) : fail(c, outcome)

/** Задача в ответе — без сделки, закрытой от роли. */
async function respondTask(
  c: Ctx,
  ctx: TaskContext,
  outcome: Result<TaskView>,
  status: 200 | 201 = 200,
) {
  if (!outcome.ok) return fail(c, outcome)
  const [task] = await withoutClosedDeals(ctx, [outcome.value])
  return c.json(task as TaskView, status)
}

const noContent = (c: Ctx, outcome: Result<null>) =>
  outcome.ok ? c.body(null, 204) : fail(c, outcome)

/**
 * Маршруты задач: `/v1/tasks`. Открытые ключу — `openapi()` с keyRoute (openapi.ts); их же
 * вызывает сессия. Восстановление и окончательное удаление — только сессией: ключ получает 403
 * API_KEY_NOT_ALLOWED. Порядок регистрации — порядок разбора: `owners` — до `/:id`. Массовые
 * действия (bulk.ts) — `/v1/bulk-jobs`.
 */
export function tasksRoutes() {
  const app = new OpenAPIHono<PermissionsEnv>()
  const hook = refusalHook('INVALID_TASK')
  const id = (c: Ctx) => c.req.param('id') ?? ''
  app.openapi(
    listTasksRoute,
    async (c) => {
      // Фильтр `filter=` / `filter_id` (тикет crm-filters/17) — через «І» с остальными условиями.
      const filter = await readTaskListFilter(c)
      if (!filter.ok) return typed(fail(c, filter))
      const query = c.req.valid('query') as TaskListQuery
      const zones = await taskListZones(c, query.cursor, filter.value !== undefined)
      if (!zones.ok) return typed(fail(c, zones))
      const page = await listTasks(
        await taskContext(c),
        query,
        zones.value,
        undefined,
        filter.value,
      )
      return typed(
        respond(
          c,
          page.ok && query.include === 'names' ? ok(await withLinkNames(c, page.value)) : page,
        ),
      )
    },
    hook,
  )
  app.openapi(
    taskOwnersRoute,
    async (c) => {
      const query = c.req.valid('query') as {
        for: (typeof OWNERS_MODES)[number]
        withDisabled?: 'true' | 'false'
      }
      const withDisabled = query.withDisabled === 'true'
      return typed(c.json(await taskOwners(await taskContext(c), query.for, withDisabled)))
    },
    hook,
  )
  app.openapi(
    getTaskRoute,
    async (c) => {
      const ctx = await taskContext(c)
      const row = await visibleTask(ctx, id(c))
      return typed(await respondTask(c, ctx, row.ok ? ok(taskView(row.value)) : row))
    },
    hook,
  )
  app.openapi(
    createTaskRoute,
    async (c) => {
      const ctx = await taskContext(c)
      const created = await createTask(ctx, c.req.valid('json') as TaskInput)
      return typed(await respondTask(c, ctx, created, 201))
    },
    hook,
  )
  app.openapi(
    patchTaskRoute,
    async (c) => {
      const ctx = await taskContext(c)
      const updated = await updateTask(ctx, id(c), c.req.valid('json') as TaskInput)
      return typed(await respondTask(c, ctx, updated))
    },
    hook,
  )
  app.openapi(
    deleteTaskRoute,
    async (c) => typed(noContent(c, await trashTask(await taskContext(c), id(c)))),
    hook,
  )
  app.openapi(
    completeTaskRoute,
    async (c) => {
      const body = (c.req.valid('json') as { result?: string | null } | undefined) ?? {}
      const ctx = await taskContext(c)
      return typed(await respondTask(c, ctx, await completeTask(ctx, id(c), body.result)))
    },
    hook,
  )
  app.openapi(
    reopenTaskRoute,
    async (c) => {
      const ctx = await taskContext(c)
      return typed(await respondTask(c, ctx, await reopenTask(ctx, id(c))))
    },
    hook,
  )
  // Непринятые значения Pipedrive (тикет crm-pipedrive-sync/45): /:id/from-pipedrive.
  app.route('/', taskFromPipedriveRoutes())
  app.post('/:id/restore', requirePermission('trash', 'edit'), async (c) => {
    const ctx = await taskContext(c)
    return respondTask(c, ctx, await restoreTask(ctx, c.req.param('id')))
  })
  app.delete('/:id/permanent', requirePermission('trash', 'delete'), async (c) =>
    noContent(c, await purgeTask(await taskContext(c), c.req.param('id'))),
  )
  return app
}
