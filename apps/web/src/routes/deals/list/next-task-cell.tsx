import {
  NextTaskBadge,
  type NextTaskBadgeProps,
} from '../../../components/next-task/next-task-badge.tsx'
import { useFormat } from '../../../format/format-provider.tsx'

// Ячейка колонки «Наступна задача» списка сделок (тикет crm-tasks/15): цветная метка и рядом —
// дата ближайшей задачи и время, если оно есть, как в Pipedrive. У сделки без задач и у задачи вне
// охвата пользователя даты нет: API её не отдаёт.

export function NextTaskCell(props: NextTaskBadgeProps) {
  const format = useFormat()
  const { nextTask } = props
  if (!nextTask) return null
  const { startDate, startTime } = nextTask
  return (
    <span className="list-next-task">
      <NextTaskBadge {...props} />
      {startDate && (
        <time
          className="list-next-task__when"
          data-state={nextTask.state}
          dateTime={startTime ? `${startDate}T${startTime}` : startDate}
        >
          {/* Дата — календарный день проекта, время — на часах: модуль не сдвигает их поясом. */}
          {format.formatDayMonth(startDate)}
          {startTime ? `, ${format.formatTime(startTime)}` : ''}
        </time>
      )}
    </span>
  )
}
