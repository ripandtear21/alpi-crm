import type { TaskChange } from '../task-form/tasks-api.ts'
import type { DayColumnTask } from './day-column.tsx'

// Даты календаря задач и перенос задачи перетаскиванием (тикет crm-tasks/10). Дата — YYYY-MM-DD,
// время — HH:MM в часовом поясе проекта, как в API: считаем их «наивными» (через UTC), как
// черновик формы (components/task-form/task-draft.ts), — иначе переход на летнее время сдвигал
// бы конец задачи на час.

/**
 * Куда бросили задачу: `time` — новое начало HH:MM (сетка часов); `null` — строка «без часу»
 * (время снимается); без поля — тот же час, другой день (клетка месяца).
 */
export interface TaskDropTarget {
  date: string
  time?: string | null
}

/** Дата через `days` дней. */
export function addDays(date: string, days: number): string {
  throw new Error(`not implemented: addDays(${date}, ${days})`)
}

/** Понедельник недели дня `date` (неделя — с понедельника). */
export function mondayOf(date: string): string {
  throw new Error(`not implemented: mondayOf(${date})`)
}

/**
 * Изменение задачи для `PATCH /v1/tasks/:id` после переноса: всегда четыре поля периода.
 * - на время: начало — там, конец — через ту же длительность (была без конца — без конца;
 *   была без времени — через DEFAULT_DURATION_MINUTES формы);
 * - в строку «без часу»: время снимается, число дней задачи то же;
 * - в клетку месяца: тот же час, обе даты сдвигаются на одно число дней.
 */
export function taskMove(task: DayColumnTask, target: TaskDropTarget): TaskChange {
  throw new Error(`not implemented: taskMove(${task.id}, ${target.date})`)
}
