import type { TaskBusy } from '@alpi/shared'

// Колонка дня календаря задач (тикет crm-tasks/05): задачи без времени и на несколько дней —
// строкой сверху, задачи со временем — блоками на сетке часов по длительности. Её показывает
// форма задачи справа (день ответственного) и возьмёт календарь «Задачі» (тикет crm-tasks/10).
// Колонка только рисует: какие задачи — решает тот, кто её показывает.

/** Задача в колонке: время — в часовом поясе проекта, как в API. */
export interface DayColumnTask {
  id: string
  subject: string
  startDate: string
  startTime: string | null
  endDate: string
  endTime: string | null
  busy: TaskBusy
  doneAt: string | null
}

export interface DayColumnProps {
  /** День колонки, YYYY-MM-DD. */
  date: string
  /** Задачи, чей период задевает этот день. */
  tasks: readonly DayColumnTask[]
  /** Подсвеченная задача — та, что сейчас ставят или меняют в форме. */
  highlightId?: string | null
  /** Доступное имя колонки («День Олени, 10 грудня»). */
  label: string
  /** День ещё загружается. */
  loading?: boolean
}

export function DayColumn(_props: DayColumnProps): never {
  throw new Error('not implemented')
}
