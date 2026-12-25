import { useQuery } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { loadFailed } from '../../offline.ts'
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
  if (taskId !== undefined) {
    // Перечитывание оборвалось без ответа сервера — форма и введённое остаются. Сервер ответил
    // отказом — показан он, даже если задача в кэше: её удалили или передали вне охвата (404); при
    // 401 и 403 данные из кэша убирает denied-data.ts.
    if (loadFailed(task)) {
      return (
        <p className="task-form__error" role="alert">
          {errorText(task.error)}
        </p>
      )
    }
    if (!task.data) return <Progress label={t('form.loading')} />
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
