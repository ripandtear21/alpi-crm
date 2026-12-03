import { useTranslation } from 'react-i18next'
import {
  NextTaskBadge,
  type NextTaskBadgeProps,
} from '../../../components/next-task/next-task-badge.tsx'

// Ячейка колонки «Наступна задача» списка сделок (тикет crm-tasks/15): цветная метка и рядом —
// дата ближайшей задачи и время, если оно есть, как в Pipedrive. У сделки без задач и у задачи вне
// охвата пользователя даты нет: API её не отдаёт.

export function NextTaskCell(props: NextTaskBadgeProps) {
  const { i18n } = useTranslation()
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
          {/* Дата — календарная дата проекта: полдень UTC, чтобы пояс браузера не сдвинул день. */}
          {new Intl.DateTimeFormat(i18n.language, {
            day: 'numeric',
            month: 'short',
            timeZone: 'UTC',
          }).format(new Date(`${startDate}T12:00:00Z`))}
          {startTime ? `, ${startTime}` : ''}
        </time>
      )}
    </span>
  )
}
