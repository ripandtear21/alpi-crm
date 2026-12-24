import type { Database } from '@alpi/db'
import type { RolePermissions, TaskBusy, TaskPriority } from '@alpi/shared'
import { type Kysely, sql } from 'kysely'
import { requestAuthor } from '../api-keys/actor.ts'
import type { ChangeAuthor } from '../change-log/record.ts'
import { type Ctx, type Outcome, ok, refuse, UUID } from '../contacts/http.ts'
import { closedDealIds } from '../deals/scope.ts'
import { textStartOf } from '../notes/start.ts'
import type { MemberAccess } from '../roles/access.ts'
import { requestViewer, type Viewer } from '../roles/scope.ts'
import { taskInScope, taskOwnerAllowed, taskWritePredicate } from './scope.ts'

// Задачи в базе (тикет crm-tasks/04): контекст запроса, чтение строки в охвате, ответ API.
// Маршруты и правила действий — tasks.ts, список и ответственные — list.ts.
//
// Даты и время читаются текстом (to_char): драйвер не сдвигает их часовым поясом процесса, а
// время отдаётся как HH:MM — так же, как его принимает API.

/** Задача в ответах API. */
export interface TaskView {
  id: string
  typeId: string
  subject: string
  /** null — задача без даты: тогда пусты и дата конца, и оба времени. */
  startDate: string | null
  startTime: string | null
  endDate: string | null
  endTime: string | null
  priority: TaskPriority | null
  busy: TaskBusy
  note: string | null
  /** Место: адрес, комната или ссылка на встречу; null — не указано. */
  location: string | null
  ownerId: string
  /** null и у задачи сделки в воронке, закрытой роли (withoutClosedDeals). */
  dealId: string | null
  organizationId: string | null
  /** Люди задачи, по id. */
  contactIds: string[]
  doneAt: string | null
  doneBy: string | null
  /** Код из справочника проекта (value-lists). */
  result: string | null
  createdBy: string | null
  createdByApiKeyId: string | null
  createdAt: string
  updatedAt: string
}

/** Коды отказов API задач. */
export type TasksErrorCode =
  /** Тело или строка запроса не той формы: `details.path` — какое поле. */
  | 'INVALID_TASK'
  | 'TASK_NOT_FOUND'
  /**
   * Нет права на действие: задача в охвате чтения, но не записи; ответственный вне охвата
   * записи задач или сделка вне охвата сделок — тогда `details.path`.
   */
  | 'PERMISSION_DENIED'
  | 'TASK_TYPE_NOT_FOUND'
  /** Архивный тип не ставится новой задаче и при смене типа. */
  | 'TASK_TYPE_ARCHIVED'
  /** Архивный результат не ставится; у задачи, где он уже стоит, остаётся. */
  | 'TASK_RESULT_ARCHIVED'
  /** Ответственный — не действующий участник проекта. */
  | 'OWNER_NOT_MEMBER'
  | 'ORGANIZATION_NOT_FOUND'
  /** Человека нет в проекте или он в корзине: `details.contactId`. */
  | 'CONTACT_NOT_FOUND'
  | 'NOT_IN_TRASH'
  /** Условие `filter=` по пользовательскому полю, которого роль не видит или нет (тикет crm-filters/17). */
  | 'CUSTOM_FIELD_UNKNOWN'
  /** `filter_id`: фильтра нет, он не виден тому, кто спрашивает, или в другом проекте. */
  | 'FILTER_NOT_FOUND'
  /** `filter_id`: фильтр не задач. */
  | 'FILTER_TYPE_MISMATCH'
  /** Массовый сдвиг срока: у задачи нет даты (bulk.ts). */
  | 'TASK_HAS_NO_DATE'

export type Result<T> = Outcome<T, TasksErrorCode>

/** Запрос в контексте проекта: кто действует, его права, охват и транзакция. */
export interface TaskContext extends ChangeAuthor {
  /** null — запрос по ключу API (тогда заполнен `actorApiKeyId`). */
  actorId: string | null
  actorApiKeyId: string | null
  permissions: RolePermissions
  viewer: Viewer
}

export async function taskContext(c: Ctx): Promise<TaskContext> {
  const db = c.get('db')
  const actor = c.get('actor')
  const { permissions } = c.get('access')
  return {
    db,
    projectId: c.get('projectId'),
    ...requestAuthor(actor),
    permissions,
    viewer: await requestViewer(db, actor, permissions.pipelines),
  }
}

/** Контекст функций задач от имени пользователя вне запроса: порция массовой операции, её отмена. */
export function taskContextOf(
  db: Kysely<Database>,
  who: { projectId: string; actorId: string; access: MemberAccess; viewer: Viewer },
): TaskContext {
  return {
    db,
    projectId: who.projectId,
    actorId: who.actorId,
    actorApiKeyId: null,
    permissions: who.access.permissions,
    viewer: who.viewer,
  }
}

/** Строка задачи, как её читает selectTasks. */
export interface TaskRow {
  id: string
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
  contact_ids: string[]
  done_at: Date | string | null
  done_by: string | null
  result: string | null
  created_by: string | null
  api_key_id: string | null
  created_at: Date | string
  updated_at: Date | string
  deleted_at: Date | string | null
}

/**
 * Запрос строк задач со всеми полями ответа (таблица `task` без псевдонима). `noteStart` — вместо
 * всей заметки начало для списка (list.ts).
 */
export function selectTasks(db: Kysely<Database>, { noteStart = false } = {}) {
  return db
    .selectFrom('task')
    .select([
      'task.id',
      'task.type_id',
      'task.subject',
      'task.priority',
      'task.busy',
      'task.location',
      'task.owner_id',
      'task.deal_id',
      'task.organization_id',
      'task.done_at',
      'task.done_by',
      'task.result',
      'task.created_by',
      'task.api_key_id',
      'task.created_at',
      'task.updated_at',
      'task.deleted_at',
    ])
    .select([
      (noteStart ? textStartOf<string | null>('task.note') : sql<string | null>`task.note`).as(
        'note',
      ),
      sql<string | null>`to_char(task.start_date, 'YYYY-MM-DD')`.as('start_date'),
      sql<string | null>`to_char(task.start_time, 'HH24:MI')`.as('start_time'),
      sql<string | null>`to_char(task.end_date, 'YYYY-MM-DD')`.as('end_date'),
      sql<string | null>`to_char(task.end_time, 'HH24:MI')`.as('end_time'),
      sql<string[]>`array(
        select tc.contact_id::text from task_contact tc
        where tc.task_id = task.id order by tc.contact_id
      )`.as('contact_ids'),
    ])
}

const iso = (value: Date | string) => new Date(value).toISOString()
const isoOrNull = (value: Date | string | null) => (value === null ? null : iso(value))

export function taskView(row: TaskRow): TaskView {
  return {
    id: row.id,
    typeId: row.type_id,
    subject: row.subject,
    startDate: row.start_date,
    startTime: row.start_time,
    endDate: row.end_date,
    endTime: row.end_time,
    priority: row.priority as TaskPriority | null,
    busy: row.busy as TaskBusy,
    note: row.note,
    location: row.location,
    ownerId: row.owner_id,
    dealId: row.deal_id,
    organizationId: row.organization_id,
    contactIds: row.contact_ids,
    doneAt: isoOrNull(row.done_at),
    doneBy: row.done_by,
    result: row.result,
    createdBy: row.created_by,
    createdByApiKeyId: row.api_key_id,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  }
}

/**
 * Задачи в ответе: сделку в воронке, закрытой роли, ответ не называет — `dealId` null, будто задача
 * без сделки (тикет crm-build/33). Саму задачу исполнитель видит. История и события — с id сделки.
 */
export async function withoutClosedDeals<T extends { dealId: string | null }>(
  { db, viewer }: Pick<TaskContext, 'db' | 'viewer'>,
  tasks: readonly T[],
): Promise<T[]> {
  const closed = await closedDealIds(
    db,
    viewer.pipelines,
    tasks.map((task) => task.dealId),
  )
  return tasks.map((task) =>
    task.dealId !== null && closed.has(task.dealId) ? { ...task, dealId: null } : task,
  )
}

/** Люди задач `ids` по id контакта — в том же порядке, что `contact_ids` и история. */
export async function taskPeople(
  ctx: Pick<TaskContext, 'db' | 'projectId'>,
  ids: readonly string[],
): Promise<Map<string, string[]>> {
  const people = new Map<string, string[]>(ids.map((id) => [id, []]))
  if (ids.length === 0) return people
  const rows = await ctx.db
    .selectFrom('task_contact')
    .select(['task_id', 'contact_id'])
    .where('task_id', 'in', [...ids])
    .where('project_id', '=', ctx.projectId)
    .orderBy('contact_id')
    .execute()
  for (const row of rows) people.get(row.task_id)?.push(row.contact_id)
  return people
}

/**
 * Задачи `rows`, только что прочитанные с FOR UPDATE, — с нынешними людьми. Запрос, который ждал
 * строку задачи, её столбцы (сделка, организация) перечитывает, а людей — нет: они из снимка до
 * ожидания. Слияние контактов за это время их сменило, и правка вернула бы задачу скрытому контакту
 * (тикет crm-pipedrive-look/88). Людей меняют, только держа задачу, поэтому второго чтения хватает.
 */
async function withCurrentPeople(ctx: TaskContext, rows: readonly TaskRow[]): Promise<TaskRow[]> {
  const people = await taskPeople(
    ctx,
    rows.map((row) => row.id),
  )
  return rows.map((row) => ({ ...row, contact_ids: people.get(row.id) ?? [] }))
}

/** Задача проекта по id (в корзине или нет); `lock` — FOR UPDATE до конца транзакции. */
export async function findTask(
  ctx: TaskContext,
  id: string,
  { lock = false }: { lock?: boolean } = {},
): Promise<TaskRow | undefined> {
  if (!UUID.test(id)) return undefined
  // project_id в условии — вторая линия рядом с политикой RLS, не замена ей.
  const query = selectTasks(ctx.db)
    .where('task.id', '=', id)
    .where('task.project_id', '=', ctx.projectId)
  if (!lock) return (await query.executeTakeFirst()) as TaskRow | undefined
  const rows = (await query.forUpdate().execute()) as TaskRow[]
  return (await withCurrentPeople(ctx, rows))[0]
}

/** Задача для чтения: в охвате чтения и не в корзине, иначе 404 — как несуществующая. */
export async function visibleTask(ctx: TaskContext, id: string): Promise<Result<TaskRow>> {
  const row = await findTask(ctx, id)
  if (!row || row.deleted_at !== null || !taskInScope(ctx, row, 'read')) {
    return refuse(404, 'TASK_NOT_FOUND')
  }
  return ok(row)
}

/**
 * Задача для изменения, заблокированная до конца транзакции: вне охвата чтения — 404, в охвате
 * чтения, но не записи — 403 (как сделки). `trash` — где она должна быть: `live` — не в корзине
 * (в корзине — 404), `any` — где угодно (восстановление и окончательное удаление).
 */
export async function writableTask(
  ctx: TaskContext,
  id: string,
  trash: 'live' | 'any' = 'live',
): Promise<Result<TaskRow>> {
  const row = await findTask(ctx, id, { lock: true })
  if (!row || (trash === 'live' && row.deleted_at !== null) || !taskInScope(ctx, row, 'read')) {
    return refuse(404, 'TASK_NOT_FOUND')
  }
  if (!taskInScope(ctx, row, 'write')) return refuse(403, 'PERMISSION_DENIED')
  return ok(row)
}

/**
 * Сделки задач `ids`, которые вызывающий может менять, — под блокировкой до строк самих задач:
 * «виконано» сдвигает «час оновлення» сделки (триггер deal_touch, migrations/0040), а порядок
 * общий — сделка, потом задача (deal-transfer.ts). Режим — тот же, что у триггера.
 * shortcut: задачу привязали к другой сделке, пока ждали прежнюю, — новая блокируется уже после
 * задачи; переделать, если в журнале появятся взаимные блокировки «виконано» (40P01).
 */
export async function lockDealsOfTasks(ctx: TaskContext, ids: readonly string[]): Promise<void> {
  await ctx.db
    .selectFrom('deal')
    .select('id')
    .where('id', 'in', (eb) =>
      eb
        .selectFrom('task')
        .select('task.deal_id')
        .where('task.id', 'in', [...ids])
        .where('task.project_id', '=', ctx.projectId)
        .where('task.done_at', 'is', null)
        .where('task.deleted_at', 'is', null)
        .where(taskWritePredicate(ctx))
        .$narrowType<{ deal_id: string }>(),
    )
    .orderBy('id')
    .forNoKeyUpdate()
    .execute()
}

/** Поля задачи, изменения которых пишутся в историю, — по порядку (tasks.ts, bulk.ts). */
export const TASK_LOGGED_FIELDS = [
  'typeId',
  'subject',
  'startDate',
  'startTime',
  'endDate',
  'endTime',
  'priority',
  'busy',
  'note',
  'location',
  'ownerId',
  'dealId',
  'organizationId',
  'contactIds',
  'doneAt',
  'result',
] as const satisfies readonly (keyof TaskView)[]

/**
 * Новый ответственный: любой действующий участник проекта (иначе 422 OWNER_NOT_MEMBER), охват
 * записи задач здесь ни при чём (taskOwnerAllowed, тикет crm-tasks/14); роль без права «задачи:
 * смотреть» — 403 по `ownerId`. Создание, изменение и массовая передача.
 */
export async function checkTaskOwner(
  ctx: Pick<TaskContext, 'db' | 'projectId' | 'permissions'>,
  ownerId: string,
): Promise<Result<null>> {
  if (!taskOwnerAllowed(ctx)) return refuse(403, 'PERMISSION_DENIED', { path: 'ownerId' })
  const member = await ctx.db
    .selectFrom('project_member')
    .select('user_id')
    .where('project_id', '=', ctx.projectId)
    .where('user_id', '=', ownerId)
    .where('disabled_at', 'is', null)
    .executeTakeFirst()
  return member ? ok(null) : refuse(422, 'OWNER_NOT_MEMBER')
}

/** Задача после записи — той же транзакцией. */
export async function reloadTask(ctx: TaskContext, id: string): Promise<TaskRow> {
  const row = await findTask(ctx, id)
  if (!row) throw new Error(`задача ${id} пропала в своей же транзакции`)
  return row
}
