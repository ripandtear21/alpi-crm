import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { Dialog } from '../../ui/dialog.tsx'
import { Progress } from '../../ui/feedback.tsx'
import { useTaskErrorText } from './task-errors.ts'
import { type TaskDefaults, TaskForm } from './task-form.tsx'
import type { Task, TaskAnchor } from './tasks-api.ts'
import { tasksQueryKey, useTasksApi } from './tasks-api-context.tsx'
import './task-form.css'

// Окно задачи (тикет crm-tasks/05): создать или изменить задачу из любого места — «Фокус»
// карточки, метка следующей задачи, колокольчик, список и календарь задач. Внутри — та же
// форма TaskForm, что во вкладке «Задача» ленты.

export interface TaskDialogProps {
  open: boolean
  onClose: () => void
  projectId: string
  currentUserId: string
  /** Изменить задачу с этим id (окно само её загрузит); без него — новая задача. */
  taskId?: string
  /** Новая задача из сделки, контакта или организации. */
  anchor?: TaskAnchor
  defaults?: TaskDefaults
  /** Задача сохранена; окно после этого закрывается само (onClose). */
  onSaved?: (task: Task) => void
}

export function TaskDialog({ open, onClose, onSaved, taskId, ...form }: TaskDialogProps) {
  const { t } = useTranslation('tasks')
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={taskId ? t('form.edit') : t('form.new')}
      className="task-dialog"
    >
      {open && (
        <DialogBody
          {...form}
          {...(taskId === undefined ? {} : { taskId })}
          onCancel={onClose}
          onSaved={(task) => {
            onSaved?.(task)
            onClose()
          }}
        />
      )}
    </Dialog>
  )
}

function DialogBody({
  projectId,
  currentUserId,
  taskId,
  anchor,
  defaults,
  onSaved,
  onCancel,
}: Omit<TaskDialogProps, 'open' | 'onClose' | 'onSaved'> & {
  onSaved: (task: Task) => void
  onCancel: () => void
}) {
  const { t } = useTranslation('tasks')
  const api = useTasksApi()
  const errorText = useTaskErrorText()
  const task = useQuery({
    queryKey: tasksQueryKey(projectId, 'task', taskId ?? null),
    queryFn: () => (taskId ? api.get(projectId, taskId) : null),
    enabled: taskId !== undefined,
  })
  // Задачу перечитали и получили отказ, а форма уже открыта — введённое остаётся.
  if (taskId !== undefined && !task.data) {
    if (!task.isError) return <Progress label={t('form.loading')} />
    return (
      <p className="task-form__error" role="alert">
        {errorText(task.error)}
      </p>
    )
  }
  return (
    <TaskForm
      projectId={projectId}
      currentUserId={currentUserId}
      {...(task.data ? { task: task.data } : {})}
      {...(anchor ? { anchor } : {})}
      {...(defaults ? { defaults } : {})}
      onSaved={onSaved}
      onCancel={onCancel}
    />
  )
}
