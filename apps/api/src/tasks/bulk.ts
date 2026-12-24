import type { Database } from '@alpi/db'
import { can, isCalendarDay, MAX_TASK_SHIFT_DAYS } from '@alpi/shared'
import type { Transaction } from 'kysely'
import {
  applied,
  type CardOutcome,
  extraParam,
  parsedParams,
  problemFrom,
} from '../bulk/refusals.ts'
import type { BulkAction, BulkContext, BulkProblem } from '../bulk/registry.ts'
import { ok, refuse } from '../contacts/http.ts'
import { addDays } from '../rates/dates.ts'
import {
  ownDay,
  projectClock,
  projectTimezone,
  viewerClock,
  zonesOf,
} from '../time-zone/zones.ts'
import { taskWritePredicate } from './scope.ts'
import {
  checkTaskOwner,
  lockDealsOfTasks,
  type Result,
  type TaskContext,
  type TaskRow,
  taskContextOf,
  writableTask,
} from './store.ts'
import { completeTask, shiftDate, updateTask } from './tasks.ts'

// Массовые действия экрана «Задачі» (тикет crm-tasks/17): выполнить, передать, поставить или снять
// дату, сдвинуть срок на N дней — действия каркаса crm-deals/04 (bulk/runner.ts): порции, ход, журнал
// ошибок, повтор после обрыва, права инициатора заново на каждой порции. Прежний синхронный
// `POST /v1/tasks/bulk` (до 500 задач, всё или ничего, без отмены) убран: отменено 2026-12-24,
// 13.0.5.
//
// - Каждую задачу меняют функции её карточки (tasks.ts): те же правила значений, история и события.
//   Дата переносит и конец, время остаётся; напоминание считается от даты и времени задачи
//   (notifications/reminders.ts) и переходит вместе с ними.
// - День и время — того, кто запустил, в поясе запуска (`bulk_job.time_zone`, тикет crm-build/34): у
//   человека в другом поясе задача встаёт в выбранный им день и на его часах остаётся в то же время.
// - Право — «задачи: изменять», «массовых операций» не нужно; задача вне охвата изменения, в корзине
//   или чужая — в журнал (OUT_OF_SCOPE), остальные меняются.
// - Сдвиг задачи без даты — TASK_HAS_NO_DATE в журнале: в итоге видно, какие задачи не сдвинулись.
// - Новому ответственному — одно уведомление на операцию (bulk/runner.ts, notifyMovedTasks).
// - Выбор — только список id: экран загружает отобранные задачи сам. Решено исполнителем.
// - Отмена — history/bulk-undo/owners.ts.

export const TASK_BULK_ACTIONS = {
  complete: 'tasks.complete',
  assign: 'tasks.assign',
  date: 'tasks.date',
  shift: 'tasks.shift',
} as const

type Params = Record<string, unknown>

const invalid = (path: string) => refuse(400, 'INVALID_TASK', { path })

/** Функции карточки — от имени инициатора операции. */
const contextOf = (trx: Transaction<Database>, ctx: BulkContext) =>
  taskContextOf(trx, { ...ctx, actorId: ctx.initiatorId })

/**
 * Задачи из `ids`, которые инициатор может менять, — под блокировкой до первой записи порции, по
 * порядку id. `completing` — «виконано»: до них — их сделки, у которых оно сдвигает «час оновлення».
 */
async function writable(
  trx: Transaction<Database>,
  ids: readonly string[],
  ctx: BulkContext,
  completing: boolean,
): Promise<ReadonlySet<string>> {
  if (ids.length === 0) return new Set()
  const task = contextOf(trx, ctx)
  if (completing) await lockDealsOfTasks(task, ids)
  const rows = await trx
    .selectFrom('task')
    .select('id')
    .where('id', 'in', [...ids])
    .where('project_id', '=', ctx.projectId)
    .where('deleted_at', 'is', null)
    .where(taskWritePredicate(task))
    .orderBy('id')
    .forUpdate()
    .execute()
  return new Set(rows.map((row) => row.id))
}

interface TaskChange<T> {
  /** Параметр действия; нет — действие без данных. */
  key?: string
  /** Разбор параметров: и при запуске, и на каждой задаче. */
  read(params: Params): Result<T>
  /** Проверка параметров по базе при запуске. */
  check?(
    input: Pick<TaskContext, 'db' | 'projectId' | 'permissions'>,
    value: T,
  ): Promise<Result<unknown>>
  /** «Виконано»: порции нужны и сделки её задач (writable). */
  completing?: boolean
  /** Изменить одну задачу. */
  change(ctx: TaskContext, id: string, value: T, bulk: BulkContext): Promise<CardOutcome<unknown>>
}

/** Действие с правом «задачи: изменять» поверх функции карточки. */
function taskChange<T>({
  key,
  read,
  check,
  completing = false,
  change,
}: TaskChange<T>): BulkAction {
  return {
    authorize: (permissions) => can(permissions, 'tasks', 'edit'),
    async validate({ params, filter, ...input }): Promise<BulkProblem | null> {
      if (filter !== undefined) return 'ожидается список id задач'
      const extra = extraParam('INVALID_TASK', params, key === undefined ? [] : [key])
      if (extra) return extra
      const value = read(params)
      if (!value.ok) return problemFrom(value)
      return check ? problemFrom(await check(input, value.value)) : null
    },
    select: () => Promise.reject(new Error('массовое действие с задачами: выбор только по id')),
    inScope: (trx, ids, ctx) => writable(trx, ids, ctx, completing),
    async apply(trx, id, ctx) {
      applied(await change(contextOf(trx, ctx), id, parsedParams(read(ctx.params)), ctx))
    },
  }
}

const completeTasks = taskChange<null>({
  read: () => ok(null),
  completing: true,
  change: (ctx, id) => completeTask(ctx, id, undefined),
})

const assignTasks = taskChange<string>({
  key: 'ownerId',
  read: ({ ownerId }) =>
    typeof ownerId === 'string' && ownerId !== '' ? ok(ownerId) : invalid('ownerId'),
  check: checkTaskOwner,
  change: (ctx, id, ownerId) => updateTask(ctx, id, { ownerId }, { notify: false }),
})

/**
 * Перенести задачу со временем на день `dayOf(её день)` у того, кто запустил операцию: на его часах
 * начало и конец остаются в то же время. undefined — его день и день проекта совпадают или времени
 * нет: дату меняет обычная правка.
 */
async function ownMove(
  { db, projectId }: TaskContext,
  { start_date, start_time, end_date, end_time }: TaskRow,
  { timeZone }: BulkContext,
  dayOf: (day: string) => string,
) {
  if (timeZone === null || start_date === null || start_time === null) return undefined
  const zones = zonesOf(await projectTimezone(db, projectId), timeZone)
  if (!ownDay(zones)) return undefined
  const start = viewerClock({ date: start_date, time: start_time }, zones)
  const day = dayOf(start.date)
  const moved = projectClock({ ...start, date: day }, zones)
  const input = { startDate: moved.date, startTime: moved.time }
  if (end_date === null || end_time === null) return input
  const end = viewerClock({ date: end_date, time: end_time }, zones)
  const movedEnd = projectClock({ ...end, date: shiftDate(end.date, start.date, day) }, zones)
  return { ...input, endDate: movedEnd.date, endTime: movedEnd.time }
}

/** `startDate`: день или null — снять дату вместе с концом и временем. */
const dateTasks = taskChange<string | null>({
  key: 'startDate',
  read: ({ startDate }) =>
    startDate === null || isCalendarDay(startDate) ? ok(startDate) : invalid('startDate'),
  async change(ctx, id, startDate, bulk) {
    // Своего пояса нет — без лишнего чтения задачи: день проекта.
    if (startDate === null || bulk.timeZone === null) return updateTask(ctx, id, { startDate })
    const found = await writableTask(ctx, id)
    if (!found.ok) return found
    const own = await ownMove(ctx, found.value, bulk, () => startDate)
    return updateTask(ctx, id, own ?? { startDate })
  },
})

/** `days`: на сколько дней позже; отрицательное — раньше. */
const shiftTasks = taskChange<number>({
  key: 'days',
  read: ({ days }) =>
    typeof days === 'number' &&
    Number.isInteger(days) &&
    days !== 0 &&
    Math.abs(days) <= MAX_TASK_SHIFT_DAYS
      ? ok(days)
      : invalid('days'),
  async change(ctx, id, days, bulk) {
    const found = await writableTask(ctx, id)
    if (!found.ok) return found
    const { start_date } = found.value
    if (start_date === null) return refuse(422, 'TASK_HAS_NO_DATE')
    const own = await ownMove(ctx, found.value, bulk, (day) => addDays(day, days))
    return updateTask(ctx, id, own ?? { startDate: addDays(start_date, days) })
  },
})

/** Действия экрана «Задачі» для реестра массовых операций (index.ts). */
export const TASK_BULK_REGISTRY: ReadonlyArray<readonly [string, BulkAction]> = [
  [TASK_BULK_ACTIONS.complete, completeTasks],
  [TASK_BULK_ACTIONS.assign, assignTasks],
  [TASK_BULK_ACTIONS.date, dateTasks],
  [TASK_BULK_ACTIONS.shift, shiftTasks],
]
