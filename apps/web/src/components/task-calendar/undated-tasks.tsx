import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '../../ui/button.tsx'
import { cx } from '../../ui/cx.ts'
import { type DayColumnActions, type DayColumnTask, DraggableTask } from './day-column.tsx'
import './undated-tasks.css'

// Список «Без дати» календаря задач (тикет crm-tasks/16): невыполненные задачи без даты сбоку от
// сетки. Перетащили на день или час — задача получает эту дату; клик открывает форму. На телефоне
// сбоку места нет и пальцем задачу не тащат: список открывает кнопка, дату ставят в форме.

export interface UndatedTasksProps {
  tasks: readonly DayColumnTask[]
  /** Задач больше, чем загружено. */
  truncated: boolean
  /** Телефон: список свёрнут под кнопку. */
  phone: boolean
  actions: Pick<DayColumnActions, 'canDrag' | 'onOpen'>
}

export function UndatedTasks({ tasks, truncated, phone, actions }: UndatedTasksProps) {
  const { t } = useTranslation('calendar')
  const listId = useId()
  const [open, setOpen] = useState(false)
  if (tasks.length === 0) return null
  return (
    <aside className="undated-tasks" aria-label={t('undated.title')}>
      {phone ? (
        <Button
          size="sm"
          aria-expanded={open}
          aria-controls={listId}
          onClick={() => setOpen(!open)}
        >
          {t('undated.show', { count: tasks.length })} {open ? '▴' : '▾'}
        </Button>
      ) : (
        <>
          <h3 className="undated-tasks__title">{t('undated.title')}</h3>
          {tasks.some(actions.canDrag) && (
            <p className="undated-tasks__hint">{t('undated.hint')}</p>
          )}
        </>
      )}
      <ul id={listId} className="undated-tasks__list" hidden={phone && !open}>
        {tasks.map((task) => (
          <DraggableTask
            key={task.id}
            task={task}
            actions={actions}
            className={cx('day-column__task', task.busy === 'free' && 'day-column__task--free')}
          >
            {task.subject}
          </DraggableTask>
        ))}
      </ul>
      {truncated && (!phone || open) && (
        <p className="undated-tasks__hint">{t('undated.truncated', { count: tasks.length })}</p>
      )}
    </aside>
  )
}
