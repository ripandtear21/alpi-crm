import type { DayColumnActions, DayColumnTask } from './day-column.tsx'

// Месяц календаря задач (тикет crm-tasks/10): недели с понедельника, в клетке дня — задачи
// списком по началу, не больше MONTH_CELL_LIMIT; остальные — кнопкой «ще N», она открывает день.
// Задачу можно перетащить в другую клетку: тот же час, другой день.

/** Сколько задач помещается в клетке месяца; больше — «ще N». */
export const MONTH_CELL_LIMIT = 3

export interface MonthGridProps {
  /** Первый день сетки — понедельник, YYYY-MM-DD. */
  from: string
  /** Последний день сетки — воскресенье. */
  to: string
  /** Месяц, YYYY-MM: дни других месяцев — приглушённые. */
  month: string
  /** Задачи, чей период задевает сетку. */
  tasks: readonly DayColumnTask[]
  /** Перенос в клетку месяца — `onDrop(id, date, undefined)`: время задачи не меняется. */
  actions: Omit<DayColumnActions, 'onDrop'> & {
    onDrop: (taskId: string, date: string) => void
  }
  /** «ще N» и число дня — открыть этот день. */
  onOpenDay: (date: string) => void
  loading?: boolean
}

export function MonthGrid(_props: MonthGridProps) {
  // shortcut: интерфейс для ранней проверки; реализация — после вердикта.
  return null
}
