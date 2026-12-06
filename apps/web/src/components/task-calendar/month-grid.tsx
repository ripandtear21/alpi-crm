import { useTranslation } from 'react-i18next'
import { useFormat } from '../../format/format-provider.tsx'
import { cx } from '../../ui/cx.ts'
import {
  carriesTask,
  type DayColumnActions,
  type DayColumnTask,
  DraggableTask,
  TASK_DRAG_TYPE,
} from './day-column.tsx'
import { coversDay, daysFrom } from './task-move.ts'
import './month-grid.css'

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
  /** Перенос в клетку месяца — `onDrop(id, date)`: время задачи не меняется. */
  actions: Omit<DayColumnActions, 'onDrop'> & {
    onDrop: (taskId: string, date: string) => void
  }
  /** «ще N» и число дня — открыть этот день. */
  onOpenDay: (date: string) => void
  loading?: boolean
}

const startKey = (task: DayColumnTask) => `${task.startDate}T${task.startTime ?? ''}`

export function MonthGrid({
  from,
  to,
  month,
  tasks,
  actions,
  onOpenDay,
  loading = false,
}: MonthGridProps) {
  const { t } = useTranslation('calendar')
  const format = useFormat()
  const days = daysFrom(from, to)
  const sorted = [...tasks].sort((a, b) => startKey(a).localeCompare(startKey(b)))
  // Дни недели и даты — модулем формата (тикет crm-pipedrive-look/39): «чт» / «Thu».
  const weekdays = days.slice(0, 7).map((date) => format.formatWeekday(date, 'short'))

  return (
    <div className="month-grid">
      {weekdays.map((weekday) => (
        <div key={weekday} className="month-grid__weekday" aria-hidden="true">
          {weekday}
        </div>
      ))}
      {days.map((date) => {
        const label = format.formatDateLong(date)
        const dayTasks = sorted.filter((task) => coversDay(task, date))
        const shown = dayTasks.slice(0, MONTH_CELL_LIMIT)
        const hidden = dayTasks.length - shown.length
        return (
          <section
            key={date}
            className={cx('month-grid__cell', !date.startsWith(month) && 'month-grid__cell--other')}
            aria-label={label}
            aria-busy={loading}
            data-date={date}
            onDragOver={(event) => {
              if (!carriesTask(event)) return
              event.preventDefault()
              event.dataTransfer.dropEffect = 'move'
            }}
            onDrop={(event) => {
              const taskId = event.dataTransfer.getData(TASK_DRAG_TYPE)
              if (!taskId) return
              event.preventDefault()
              actions.onDrop(taskId, date)
            }}
          >
            {actions.onCreate && (
              <button
                type="button"
                tabIndex={-1}
                className="month-grid__create"
                aria-label={t('allDaySlot', { date: label })}
                onClick={() => actions.onCreate?.(date, null)}
              />
            )}
            <button
              type="button"
              className="month-grid__day"
              aria-label={t('month.openDay', { date: label })}
              onClick={() => onOpenDay(date)}
            >
              {Number(date.slice(8))}
            </button>
            <ul className="month-grid__tasks">
              {shown.map((task) => (
                <DraggableTask
                  key={task.id}
                  task={task}
                  actions={actions}
                  className={cx(
                    'day-column__task',
                    task.busy === 'free' && 'day-column__task--free',
                    task.doneAt !== null && 'day-column__task--done',
                  )}
                >
                  {task.startTime && task.startDate === date && (
                    <span className="day-column__time">{format.formatTime(task.startTime)} </span>
                  )}
                  {task.subject}
                </DraggableTask>
              ))}
            </ul>
            {hidden > 0 && (
              <button
                type="button"
                className="month-grid__more"
                aria-label={t('month.moreLabel', { count: hidden, date: label })}
                onClick={() => onOpenDay(date)}
              >
                {t('month.more', { count: hidden })}
              </button>
            )}
          </section>
        )
      })}
    </div>
  )
}
