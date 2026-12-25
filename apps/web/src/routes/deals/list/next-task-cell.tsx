import { useTranslation } from 'react-i18next'
import {
  NextTaskBadge,
  type NextTaskBadgeProps,
} from '../../../components/next-task/next-task-badge.tsx'
import { useFormat, useZones } from '../../../format/format-provider.tsx'
import { TaskZoneMark } from '../../../format/zone-mark.tsx'
import { startForViewer } from '../../../format/zones.ts'

// Ячейка колонки «Наступна задача» списка сделок (тикет crm-tasks/15): цветная метка и рядом —
// дата ближайшей задачи и время, если оно есть, как в Pipedrive. У сделки без задач и у задачи вне
// охвата пользователя даты нет: API её не отдаёт. Есть только задачи без даты — «Без дати» (тикет
// crm-tasks/16), и у задачи вне охвата тоже: это состояние, а не подробность.

export function NextTaskCell(props: NextTaskBadgeProps) {
  const format = useFormat()
  const zones = useZones()
  const { t } = useTranslation('deals')
  const { nextTask } = props
  if (!nextTask) return null
  // Часами смотрящего (тикет crm-build/35).
  const seen = startForViewer(
    { startDate: nextTask.startDate ?? null, startTime: nextTask.startTime ?? null },
    zones,
  )
  const { startDate, startTime } = seen
  return (
    <span className="list-next-task">
      <NextTaskBadge {...props} />
      {nextTask.state === 'undated' && (
        <span className="list-next-task__when" data-state="undated">
          {t('nextTask.undated')}
        </span>
      )}
      {startDate && (
        <time
          className="list-next-task__when"
          data-state={nextTask.state}
          dateTime={startTime ? `${startDate}T${startTime}` : startDate}
        >
          {format.formatDayMonth(startDate)}
          {startTime ? `, ${format.formatTime(startTime)}` : ''}
          <TaskZoneMark task={seen} />
        </time>
      )}
    </span>
  )
}
