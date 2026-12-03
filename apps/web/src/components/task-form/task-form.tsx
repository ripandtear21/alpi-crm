import type { Task, TaskAnchor } from './tasks-api.ts'

// Форма задачи (тикет crm-tasks/05) — одна для окна TaskDialog и вкладки «Задача» в ленте
// карточки, вид как в нашем Pipedrive: тема, тип кнопками-значками, «з — по» с тривалістю,
// важность, «вільно / зайнято», заметка, ответственный, сделка, люди, организация, «Позначити
// як виконане» с «Результат»; справа — календарь дня ответственного на выбранную дату.

/** Начальные значения новой задачи (окно «следующая задача», клик по сетке календаря). */
export interface TaskDefaults {
  typeId?: string
  ownerId?: string
  startDate?: string
  startTime?: string | null
  endDate?: string
  endTime?: string | null
}

export interface TaskFormProps {
  projectId: string
  /** Ответственный новой задачи по умолчанию — «я». */
  currentUserId: string
  /** Изменить эту задачу; без неё — новая. */
  task?: Task
  /** Новая задача из записи: сделка подставляет свой основной контакт и организацию. */
  anchor?: TaskAnchor
  defaults?: TaskDefaults
  /** Задача сохранена (и, если отмечена, выполнена). */
  onSaved?: (task: Task) => void
  /** Кнопка «Скасувати»; без обработчика кнопки нет. */
  onCancel?: () => void
}

export function TaskForm(_props: TaskFormProps): never {
  throw new Error('not implemented')
}
