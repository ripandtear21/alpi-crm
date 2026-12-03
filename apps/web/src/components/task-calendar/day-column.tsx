import type { TaskBusy } from '@alpi/shared'
import { type CSSProperties, type ReactNode, useEffect, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import { cx } from '../../ui/cx.ts'
import './day-column.css'

// Колонка дня календаря задач (тикет crm-tasks/05): задачи без времени и на несколько дней —
// строкой сверху, задачи со временем — блоками на сетке часов по длительности. Её показывает
// форма задачи справа (день ответственного) и возьмёт календарь «Задачі» (тикет crm-tasks/10).
// Колонка только рисует: какие задачи — решает тот, кто её показывает. Календарю она ещё
// отдаёт перетаскивание и клики (`actions`); форме они не нужны.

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
  /** Заголовок над колонкой (календарь: день недели и число). */
  heading?: ReactNode
  /** Подписи часов слева; в неделе календаря — только у первого дня. По умолчанию — да. */
  showHours?: boolean
  /** Календарь «Задачі»: перетаскивание и клики. Без них колонка только рисует. */
  actions?: DayColumnActions
}

/** Что календарь делает с задачами колонки. */
export interface DayColumnActions {
  /** Можно ли тащить задачу; без права записи — нельзя. */
  canDrag: (task: DayColumnTask) => boolean
  /** Задачу бросили: `time` — новое начало HH:MM, `null` — строка «без часу». */
  onDrop: (taskId: string, date: string, time: string | null) => void
  /** Клик по задаче — открыть её. */
  onOpen: (taskId: string) => void
  /** Клик по пустому месту — новая задача с этим временем; нет — пустое место не нажимается. */
  onCreate?: ((date: string, time: string | null) => void) | undefined
}

/** Тип данных перетаскивания: id задачи. */
export const TASK_DRAG_TYPE = 'application/x-alpi-task'

const HOURS = Array.from({ length: 24 }, (_, hour) => hour)
/** Сетка открывается с 8:00 — начало рабочего дня. */
const FIRST_VISIBLE_HOUR = 8
/** Короче — блок задачи не прочитать. */
const MIN_BLOCK_MINUTES = 20
const DAY_MINUTES = 24 * 60

/** Без времени или на несколько дней — строкой сверху дня. */
function isAllDay(task: DayColumnTask): boolean {
  return task.startTime === null || task.startDate !== task.endDate
}

function minutesOf(time: string): number {
  const [hours = 0, minutes = 0] = time.split(':').map(Number)
  return hours * 60 + minutes
}

/** Место блока на сетке: доля суток сверху и высота. */
function blockStyle(task: DayColumnTask): CSSProperties {
  const start = minutesOf(task.startTime ?? '00:00')
  const end = task.endTime === null ? start : minutesOf(task.endTime)
  const length = Math.max(end - start, MIN_BLOCK_MINUTES)
  return {
    top: `${(start / DAY_MINUTES) * 100}%`,
    height: `${(Math.min(length, DAY_MINUTES - start) / DAY_MINUTES) * 100}%`,
  }
}

function timeText(task: DayColumnTask): string {
  return task.endTime ? `${task.startTime}–${task.endTime}` : (task.startTime ?? '')
}

export function DayColumn({ date, tasks, highlightId, label, loading = false }: DayColumnProps) {
  const { t } = useTranslation('tasks')
  const grid = useRef<HTMLDivElement>(null)
  const allDay = tasks.filter(isAllDay)
  const timed = tasks
    .filter((task) => !isAllDay(task))
    .sort((a, b) => (a.startTime ?? '').localeCompare(b.startTime ?? ''))

  // Сетка прокручена к началу рабочего дня один раз — дальше её листает пользователь.
  useEffect(() => {
    const element = grid.current
    if (element) element.scrollTop = (element.scrollHeight / 24) * FIRST_VISIBLE_HOUR
  }, [])

  const itemClass = (task: DayColumnTask) =>
    cx(
      'day-column__task',
      task.busy === 'free' && 'day-column__task--free',
      task.doneAt !== null && 'day-column__task--done',
      task.id === highlightId && 'day-column__task--current',
    )

  return (
    <section className="day-column" aria-label={label} aria-busy={loading} data-date={date}>
      <ul className="day-column__all-day" aria-label={t('day.allDay')}>
        {allDay.map((task) => (
          <li
            key={task.id}
            className={itemClass(task)}
            aria-current={task.id === highlightId ? 'true' : undefined}
          >
            {task.subject}
          </li>
        ))}
      </ul>
      <div className="day-column__grid" ref={grid}>
        <div className="day-column__hours" aria-hidden="true">
          {HOURS.map((hour) => (
            <span key={hour} className="day-column__hour">
              {`${String(hour).padStart(2, '0')}:00`}
            </span>
          ))}
        </div>
        <ul className="day-column__timed" aria-label={t('day.timed')}>
          {timed.map((task) => (
            <li
              key={task.id}
              className={cx(itemClass(task), 'day-column__block')}
              style={blockStyle(task)}
              aria-current={task.id === highlightId ? 'true' : undefined}
            >
              <span className="day-column__time">{timeText(task)}</span> {task.subject}
            </li>
          ))}
        </ul>
      </div>
      {loading ? (
        <p className="day-column__note">{t('day.loading')}</p>
      ) : (
        tasks.length === 0 && <p className="day-column__note">{t('day.empty')}</p>
      )}
    </section>
  )
}
