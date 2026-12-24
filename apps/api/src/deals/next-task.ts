import type { NextTaskState, SortDirection } from '@alpi/shared'
import { type RawBuilder, sql } from 'kysely'
import type { SortKey } from '../filters/page.ts'
import { addDays } from '../rates/dates.ts'
import { type TaskScopeContext, taskInScope } from '../tasks/scope.ts'
import {
  dateSql,
  ownDay,
  type TimeZones,
  timestampSql,
  viewerDayStart,
  viewerMidnightSql,
  viewerToday,
} from '../time-zone/zones.ts'
import type { DealStatus } from './store.ts'

// Метка следующей задачи сделки (тикет crm-tasks/07; .scratch/crm-tasks/spec.md, «Термины»).
//
// Следующая задача — невыполненная задача сделки не в корзине с самым ранним началом. Начало
// задачи на день — конец её дня: так задача на день сегодня — «сегодня», пока не кончился день,
// а задача на время, которая уже прошла, — «просрочена», даже если на тот же день есть задача
// на день. Задача без даты (тикет crm-tasks/16) — после всех задач с датой: она становится
// следующей, только если других открытых задач у сделки нет, и метка тогда — `undated` («є задача
// без дати»), а не «немає задач». Метка вычисляется при чтении, не хранится: подзапрос по индексу task_deal_open_idx
// (migrations/0036_tasks.ts, `(project_id, deal_id) where done_at is null and deleted_at is
// null`). «Сейчас» — момент запроса, «сегодня» — день смотрящего (time-zone/zones.ts, тикет
// crm-build/34). Дата и время задачи — часы проекта (`project.timezone`), и в ответе тоже: своими
// часами их показывает экран. Задача на день кончается вместе с днём смотрящего.
//
// Состояние метки считается по всем задачам сделки, а не только по видимым пользователю: это
// свойство сделки. Подробности ближайшей задачи (id, тип, дата и время) — только если задача в
// охвате чтения задач того, кто смотрит (tasks/scope.ts); иначе — `hidden: true` без них.
// У выигранной и проигранной сделки метки нет — null.

/** Метка следующей задачи в ответе выдачи сделок. */
export interface NextTask {
  state: NextTaskState
  /** Ближайшая задача — только если она в охвате чтения задач пользователя. */
  taskId?: string
  /** YYYY-MM-DD в часовом поясе проекта; null — задача без даты (`state: 'undated'`). */
  startDate?: string | null
  /** HH:MM; null — задача на день. */
  startTime?: string | null
  typeId?: string
  /** Ближайшая задача вне охвата задач пользователя: подробностей нет. */
  hidden?: true
}

/** Начало задачи `t` для порядка «ближайшая»: задача на день — конец её дня; без даты — null. */
const TASK_START = sql`(t.start_date + coalesce(t.start_time, time '23:59:59.999999'))`

/** Задача `t` — открытая задача сделки строки `deal`: не выполнена и не в корзине. */
const OPEN_TASK_OF_DEAL = sql`t.project_id = deal.project_id and t.deal_id = deal.id
  and t.done_at is null and t.deleted_at is null`

/** «Сейчас» `now` в часовом поясе `zone` (timestamp без пояса). */
const localNow = (now: Date, zone: RawBuilder<unknown>) =>
  sql`(cast(${now.toISOString()} as timestamptz) at time zone ${zone})`

// Значения состояний — параметрами, как все значения фильтра (filters/compile.ts): текст запроса не
// содержит значений из белого списка поля.
const state = (value: NextTaskState) => sql`cast(${value} as text)`

/**
 * Состояние сделки, у которой открытые задачи есть, — по началу ближайшей `start` (null — у них нет
 * дат) и местному «сейчас» `now`.
 */
function stateByStart(start: RawBuilder<unknown>, now: RawBuilder<unknown>) {
  return sql<NextTaskState>`(case
    when ${start} is null then ${state('undated')}
    when ${start} < ${now} then ${state('overdue')}
    when ${start} < cast(${now} as date) + 1 then ${state('today')}
    else ${state('future')} end)`
}

/** Начало задачи со временем `t` часами проекта; у задачи на день и без даты — null. */
const TIMED_START = sql`(t.start_date + t.start_time)`

/**
 * То же состояние для дня смотрящего, когда его день — не день проекта: по началу ближайшей задачи со
 * временем `timed` (часы проекта) и дню ближайшей задачи на день `day`; нет — null. Пояс — только у
 * параметров: столбцы задач остаются без функций.
 */
function ownDayState(
  timed: RawBuilder<unknown>,
  day: RawBuilder<unknown>,
  now: Date,
  zones: TimeZones,
) {
  const today = viewerToday(zones, now)
  const time = localNow(now, sql`cast(${zones.project} as text)`)
  const tomorrow = timestampSql(viewerDayStart(addDays(today, 1), zones))
  return sql<NextTaskState>`(case
    when ${timed} is null and ${day} is null then ${state('undated')}
    when ${timed} < ${time} or ${day} < ${dateSql(today)} then ${state('overdue')}
    when ${timed} < ${tomorrow} or ${day} = ${dateSql(today)} then ${state('today')}
    else ${state('future')} end)`
}

/** Конец дня `day` у смотрящего — часами проекта. */
const ownDayEnd = (day: RawBuilder<unknown>, zones: TimeZones) =>
  sql`(${viewerMidnightSql(sql`${day} + 1`, zones)} - interval '1 microsecond')`

/** Начало ближайшей задачи сделки строки `deal`; у не открытой сделки и без задач с датой — null. */
function nextStart(zones: TimeZones): RawBuilder<unknown> {
  // Пояс — к ближайшей задаче на день, а не к каждой задаче сделки.
  const start = ownDay(zones)
    ? sql`least(min(${TIMED_START}),
      ${ownDayEnd(sql`min(t.start_date) filter (where t.start_time is null)`, zones)})`
    : sql`min(${TASK_START})`
  return sql`(case when deal.status = 'open' then
    (select ${start} from task t where ${OPEN_TASK_OF_DEAL}) end)`
}

/**
 * Состояние метки сделки строки `deal` на момент `now` выражением SQL: 'none' | 'undated' |
 * 'future' | 'today' | 'overdue'; у не открытой сделки — null. Для фильтра «Наступна задача».
 * Пояса — параметрами, а не чтением проекта на каждую сделку (замер — next-task-volume.test.ts).
 */
export function nextTaskStateSql(now: Date, zones: TimeZones): RawBuilder<NextTaskState | null> {
  // Один подзапрос на сделку: агрегат без группировки всегда даёт строку (min — null, если задач с
  // датой нет, count — 0, если нет никаких), и начало ближайшей задачи вычисляется один раз.
  if (ownDay(zones)) {
    const own = ownDayState(sql.ref('x.timed'), sql.ref('x.day'), now, zones)
    return sql<NextTaskState | null>`(case when deal.status = 'open' then
    (select case when x.tasks = 0 then ${state('none')} else ${own} end
      from (select min(${TIMED_START}) as timed,
          min(t.start_date) filter (where t.start_time is null) as day, count(*) as tasks
        from task t where ${OPEN_TASK_OF_DEAL}) x) end)`
  }
  const dated = stateByStart(sql.ref('x.start'), localNow(now, sql`cast(${zones.project} as text)`))
  return sql<NextTaskState | null>`(case when deal.status = 'open' then
    (select case when x.tasks = 0 then ${state('none')} else ${dated} end
      from (select min(${TASK_START}) as start, count(*) as tasks
        from task t where ${OPEN_TASK_OF_DEAL}) x) end)`
}

/**
 * Ключ сортировки «Наступна задача»: начало ближайшей задачи; сделки без задач с датой (и не
 * открытые) — в конце при обоих направлениях: пустое значение заменено бесконечностью в сторону конца.
 * Значение в курсоре — время без пояса до микросекунд или `infinity` / `-infinity`.
 */
export function nextTaskSortKey(direction: SortDirection, zones: TimeZones): SortKey {
  const last = direction === 'asc' ? 'infinity' : '-infinity'
  const start = nextStart(zones)
  return {
    order: sql`coalesce(${start}, cast(${last} as timestamp))`,
    // to_char пустого значения — null: замена строится отдельно, а не форматированием бесконечности.
    text: sql<string>`coalesce(to_char(${start}, 'YYYY-MM-DD"T"HH24:MI:SS.US'), ${last})`,
    cast: 'timestamp',
  }
}

/**
 * Метки сделок страницы по id на момент `now`: открытая — метка, не открытая — null. Одним
 * запросом: ближайшая открытая задача каждой сделки (distinct on по индексу task_deal_open_idx)
 * и её состояние по дню смотрящего; подробности — только задачи в охвате чтения задач.
 */
export async function loadNextTasks(
  ctx: TaskScopeContext,
  deals: readonly { id: string; status: DealStatus }[],
  now: Date,
  zones: TimeZones,
): Promise<Map<string, NextTask | null>> {
  const result = new Map<string, NextTask | null>()
  const open: string[] = []
  for (const deal of deals) {
    if (deal.status === 'open') open.push(deal.id)
    else result.set(deal.id, null)
  }
  if (open.length === 0) return result
  const start = ownDay(zones)
    ? sql`(case when t.start_time is null then ${ownDayEnd(sql.ref('t.start_date'), zones)}
        else ${TIMED_START} end)`
    : TASK_START
  const nearestState = ownDay(zones)
    ? ownDayState(
        TIMED_START,
        sql`(case when t.start_time is null then t.start_date end)`,
        now,
        zones,
      )
    : stateByStart(
        TASK_START,
        localNow(now, sql`(select p.timezone from project p where p.id = t.project_id)`),
      )
  const rows = await ctx.db
    .selectFrom('task as t')
    .distinctOn('t.deal_id')
    .select(['t.deal_id', 't.id', 't.type_id', 't.owner_id'])
    .select(sql<string | null>`to_char(t.start_date, 'YYYY-MM-DD')`.as('start_date'))
    .select(sql<string | null>`to_char(t.start_time, 'HH24:MI')`.as('start_time'))
    .select(nearestState.as('state'))
    .where('t.deal_id', 'in', open)
    .where('t.done_at', 'is', null)
    .where('t.deleted_at', 'is', null)
    .orderBy('t.deal_id')
    // Без даты — null: при возрастании PostgreSQL ставит его последним.
    .orderBy(start)
    .orderBy('t.id')
    .execute()
  const nearest = new Map(rows.map((row) => [row.deal_id, row]))
  for (const id of open) {
    const row = nearest.get(id)
    if (!row) result.set(id, { state: 'none' })
    else if (!taskInScope(ctx, row, 'read')) result.set(id, { state: row.state, hidden: true })
    else {
      result.set(id, {
        state: row.state,
        taskId: row.id,
        startDate: row.start_date,
        startTime: row.start_time,
        typeId: row.type_id,
      })
    }
  }
  return result
}
