import type { TasksScreenApi } from './tasks-screen-api.ts'

// Экран «Задачі» (тикет crm-tasks/09; .scratch/crm-tasks/spec.md, пункт 8): переключатель
// «Список / Календар» (календарь — тикет 10), быстрые фильтры, фильтры по типу и ответственному,
// «показати виконані», настраиваемые колонки, сортировка, массовые «Виконано» и «Передати».

export interface TasksPageProps {
  api: TasksScreenApi
  projectId: string
  /** Вошедший пользователь: фильтр «Відповідальний» по умолчанию и ключ сохранённых колонок. */
  userId: string
}

export function TasksPage(_props: TasksPageProps) {
  return null
}
