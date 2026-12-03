import type { TaskDefaults } from './task-form.tsx'
import type { Task, TaskAnchor } from './tasks-api.ts'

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

export function TaskDialog(_props: TaskDialogProps): never {
  throw new Error('not implemented')
}
