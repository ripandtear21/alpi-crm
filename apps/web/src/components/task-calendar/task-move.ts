import type { TaskTimes } from '../../format/zones.ts'
import { DEFAULT_DURATION_MINUTES } from '../task-form/task-draft.ts'
import { type DayColumnTask, isAllDay } from './day-column.tsx'

// Даты календаря задач и перенос задачи перетаскиванием (тикет crm-tasks/10). Дата — YYYY-MM-DD,
// время — HH:MM часами смотрящего (тикет crm-build/35): считаем их «наивными» (через UTC), как
// черновик формы (components/task-form/task-draft.ts), — иначе переход на летнее время сдвигал
// бы конец задачи на час. В часы проекта результат переводит календарь перед отправкой.

/**
 * Куда бросили задачу: `time` — новое начало HH:MM (сетка часов); `null` — строка «без часу»; без
 * поля — тот же час, другой день (клетка месяца).
 */
export interface TaskDropTarget {
  date: string
  time?: string | null
}

const DAY_MS = 24 * 60 * 60_000
const pad = (value: number) => String(value).padStart(2, '0')

/** Дата и время как миллисекунды «наивного» UTC. */
function toMs(date: string, time = '00:00'): number {
  const [year = 0, month = 1, day = 1] = date.split('-').map(Number)
  const [hours = 0, minutes = 0] = time.split(':').map(Number)
  return Date.UTC(year, month - 1, day, hours, minutes)
}

function dateOf(ms: number): string {
  const at = new Date(ms)
  return `${at.getUTCFullYear()}-${pad(at.getUTCMonth() + 1)}-${pad(at.getUTCDate())}`
}

function timeOf(ms: number): string {
  const at = new Date(ms)
  return `${pad(at.getUTCHours())}:${pad(at.getUTCMinutes())}`
}

/** Дата через `days` дней. */
export function addDays(date: string, days: number): string {
  return dateOf(toMs(date) + days * DAY_MS)
}

/** Число дней от `from` до `to`. */
export function daysBetween(from: string, to: string): number {
  return Math.round((toMs(to) - toMs(from)) / DAY_MS)
}

/** Дни с `from` по `to` включительно. */
export function daysFrom(from: string, to: string): string[] {
  return Array.from({ length: daysBetween(from, to) + 1 }, (_, index) => addDays(from, index))
}

/** Задача задевает день `date`; задача без даты — ни одного. */
export function coversDay(
  task: Pick<DayColumnTask, 'startDate' | 'endDate'>,
  date: string,
): boolean {
  if (task.startDate === null || task.endDate === null) return false
  return task.startDate <= date && date <= task.endDate
}

/** Период после переноса: дни в нём есть всегда. */
type MovedTimes = TaskTimes & { startDate: string; endDate: string }

/** Понедельник недели дня `date` (неделя — с понедельника). */
export function mondayOf(date: string): string {
  const weekday = (new Date(toMs(date)).getUTCDay() + 6) % 7
  return addDays(date, -weekday)
}

/**
 * Период задачи после переноса: всегда четыре поля.
 * - на время: начало — там, конец — через ту же длительность (была без конца — без конца;
 *   была без времени — через DEFAULT_DURATION_MINUTES формы);
 * - из сетки в строку «без часу»: время снимается, число дней задачи то же;
 * - из строки «без часу» в неё же (там и задачи через полночь — у человека с другим поясом это
 *   может быть обычный звонок) и в клетку месяца: тот же час, обе даты сдвигаются на одно число
 *   дней.
 * Задача без даты получает день, куда её бросили, как задача на этот день.
 */
export function taskMove(task: DayColumnTask, target: TaskDropTarget): MovedTimes {
  const from = task.startDate ?? target.date
  const to = task.endDate ?? from
  const span = Math.max(daysBetween(from, to), 0)
  const inAllDay = target.time === null && task.startTime !== null && isAllDay(task)
  if (target.time === undefined || inAllDay) {
    const shift = daysBetween(from, target.date)
    return {
      startDate: target.date,
      startTime: task.startTime,
      endDate: addDays(to, shift),
      endTime: task.endTime,
    }
  }
  if (target.time === null) {
    return {
      startDate: target.date,
      startTime: null,
      endDate: addDays(target.date, span),
      endTime: null,
    }
  }
  const start = toMs(target.date, target.time)
  if (task.startTime !== null && task.endTime === null) {
    return { startDate: target.date, startTime: target.time, endDate: target.date, endTime: null }
  }
  const duration =
    task.startTime !== null && task.endTime !== null
      ? Math.max(toMs(to, task.endTime) - toMs(from, task.startTime), 0)
      : DEFAULT_DURATION_MINUTES * 60_000
  return {
    startDate: target.date,
    startTime: target.time,
    endDate: dateOf(start + duration),
    endTime: timeOf(start + duration),
  }
}
