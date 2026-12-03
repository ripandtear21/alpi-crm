import { useTranslation } from 'react-i18next'
import type { TaskCalendarApi } from './calendar-api.ts'

// Календарь «Задачі» (тикет crm-tasks/10; .scratch/crm-tasks/spec.md, пункт 8): виды «День»,
// «Тиждень», «Місяць», кнопка «Сьогодні» и стрелки; фильтры по типу и ответственному — как в
// списке; перетаскивание задачи на другое время или день — `PATCH /v1/tasks/:id`.

/** Вид календаря. */
export type CalendarView = 'day' | 'week' | 'month'

export interface TasksCalendarPageProps {
  api: TaskCalendarApi
  projectId: string
  /** Код проекта — для ссылки «Список» (`/p/<код>/tasks`). */
  projectCode: string
  /** Вошедший пользователь: фильтр «Відповідальний» по умолчанию и ответственный новой задачи. */
  userId: string
  /** «Сегодня», YYYY-MM-DD; по умолчанию — по часам браузера. Тесты задают свою дату. */
  today?: string
}

export function TasksCalendarPage(_props: TasksCalendarPageProps) {
  const { t } = useTranslation('calendar')
  // shortcut: интерфейс для ранней проверки; реализация — после вердикта.
  return (
    <section className="tasks-calendar">
      <h1>{t('title')}</h1>
    </section>
  )
}
