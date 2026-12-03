import type { Page } from '@alpi/shared'
import { sql } from 'kysely'
import { ok, refuse } from '../contacts/http.ts'
import {
  afterPosition,
  decodePageCursor,
  encodePageCursor,
  type PagePosition,
  type SortKey,
} from '../filters/page.ts'
import type { DONE_FILTERS, OWNERS_MODES, TASK_PERIODS } from './openapi.ts'
import { taskOwnerAllowed, taskReadPredicate } from './scope.ts'
import {
  type Result,
  selectTasks,
  type TaskContext,
  type TaskRow,
  type TaskView,
  taskView,
} from './store.ts'

// Список задач и список ответственных (тикет crm-tasks/04).
//
// - Список — только задачи в охвате чтения (taskReadPredicate) и не в корзине: условие охвата
//   корзину не трогает, её отсекает запрос сам.
// - Сортировка — по началу: дата и время, задача на день — как 00:00 того же дня, при равном
//   начале — по id. Курсор — начало и id последней строки (filters/page.ts): следующая страница
//   строго после этой пары, поэтому строки с равным началом не теряются и не повторяются.
// - Период `from`–`to` — пересечение: задача на несколько дней попадает в каждый день периода.
// - «Просрочена» — по времени проекта (`project.timezone`): открытая задача, чей конец прошёл;
//   конец — дата конца и время конца (нет — время начала); задача без времени просрочена со
//   следующего дня после даты конца.

/** Участник в ответе `GET /v1/tasks/owners`. */
export interface TaskOwner {
  id: string
  name: string
}

export interface TaskListQuery {
  limit: number
  cursor?: string
  from?: string
  to?: string
  /** Ответственные через запятую. */
  owner?: string
  /** Типы через запятую. */
  type?: string
  period?: (typeof TASK_PERIODS)[number]
  deal?: string
  contact?: string
  organization?: string
  done?: (typeof DONE_FILTERS)[number]
  overdue?: 'true' | 'false'
}

const SORT = 'start:asc'

/** Начало задачи — `timestamptz` в UTC «как есть», чтобы курсор был тем же значением. */
const START = sql`task.start_date + coalesce(task.start_time, time '00:00')`
const START_KEY: SortKey = {
  order: sql`((${START}) at time zone 'UTC')`,
  text: sql<string>`to_char(${START}, 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
  cast: 'timestamptz',
}

/** Существующий день YYYY-MM-DD (схема проверяет только вид). */
export function realDate(value: string): boolean {
  const date = new Date(`${value}T00:00:00Z`)
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value
}

const invalid = (path: string) => refuse(400, 'INVALID_TASK', { path })

export async function listTasks(
  ctx: TaskContext,
  query: TaskListQuery,
): Promise<Result<Page<TaskView>>> {
  for (const path of ['from', 'to'] as const) {
    const value = query[path]
    if (value !== undefined && !realDate(value)) return invalid(path)
  }
  let cursor: PagePosition | undefined
  if (query.cursor !== undefined) {
    cursor = decodePageCursor(query.cursor, SORT, START_KEY.cast)
    if (!cursor) return invalid('cursor')
  }
  let rows = selectTasks(ctx.db)
    .select(START_KEY.text.as('sort_key'))
    .where('task.project_id', '=', ctx.projectId)
    .where('task.deleted_at', 'is', null)
    .where(taskReadPredicate(ctx))
  if (query.from !== undefined) rows = rows.where('task.end_date', '>=', query.from)
  if (query.to !== undefined) rows = rows.where('task.start_date', '<=', query.to)
  if (query.owner !== undefined) rows = rows.where('task.owner_id', '=', query.owner)
  if (query.type !== undefined) rows = rows.where('task.type_id', '=', query.type)
  if (query.deal !== undefined) rows = rows.where('task.deal_id', '=', query.deal)
  if (query.organization !== undefined) {
    rows = rows.where('task.organization_id', '=', query.organization)
  }
  if (query.contact !== undefined) {
    const contact = query.contact
    rows = rows.where((eb) =>
      eb.exists(
        eb
          .selectFrom('task_contact as tc')
          .select('tc.task_id')
          .whereRef('tc.task_id', '=', 'task.id')
          .where('tc.contact_id', '=', contact),
      ),
    )
  }
  const done = query.done ?? 'false'
  if (done !== 'all') rows = rows.where('task.done_at', done === 'true' ? 'is not' : 'is', null)
  if (query.overdue !== undefined) {
    const now = sql`(now() at time zone (select p.timezone from project p where p.id = ${ctx.projectId}))`
    const overdue = sql<boolean>`(task.done_at is null and case
      when coalesce(task.end_time, task.start_time) is null then task.end_date < (${now})::date
      else task.end_date + coalesce(task.end_time, task.start_time) < ${now}
    end)`
    rows = rows.where(query.overdue === 'true' ? overdue : sql<boolean>`not ${overdue}`)
  }
  if (cursor) rows = rows.where(afterPosition(START_KEY, 'asc', 'task.id', cursor))
  const found = (await rows
    .orderBy(START_KEY.order)
    .orderBy('task.id')
    .limit(query.limit + 1)
    .execute()) as (TaskRow & { sort_key: string })[]
  const page = found.slice(0, query.limit)
  const last = page.at(-1)
  return ok({
    data: page.map(taskView),
    next_cursor:
      found.length > query.limit && last
        ? encodePageCursor(SORT, { v: last.sort_key, id: last.id })
        : null,
  })
}

/**
 * Ответственные задач: действующие участники проекта по имени. `write` — кого роль может
 * назначить ответственным (охват записи задач, taskOwnerAllowed); `filter` — чьи задачи она
 * видит (охват чтения задач). Охват сделок здесь ни при чём (GET /v1/deals/owners — он).
 */
export async function taskOwners(
  ctx: TaskContext,
  mode: (typeof OWNERS_MODES)[number],
): Promise<TaskOwner[]> {
  let query = ctx.db
    .selectFrom('project_member as m')
    .innerJoin('user as u', 'u.id', 'm.user_id')
    .select(['u.id', 'u.name'])
    .where('m.project_id', '=', ctx.projectId)
    .where('m.disabled_at', 'is', null)
  if (mode === 'filter') query = query.where(taskReadPredicate(ctx, sql.ref('m.user_id')))
  const members = await query.orderBy('u.name').orderBy('u.id').execute()
  return mode === 'write' ? members.filter((m) => taskOwnerAllowed(ctx, m.id)) : members
}
