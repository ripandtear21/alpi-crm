import type { QueryKey } from '@tanstack/react-query'
import { createContext, type ReactNode, use } from 'react'
import { projectQueryKey } from '../project-switcher/current-project.tsx'
import { createTasksApi, type TasksApi } from './tasks-api.ts'

// Клиент задач — из контекста, а не пропсом: форму и окно задачи открывают карточки, «Фокус»,
// метка сделки, колокольчик и список задач, и каждый не должен протаскивать клиент через все
// уровни. По умолчанию — настоящий клиент; тесты подставляют fakeTasksApi провайдером (как
// CustomFieldsApiProvider).

const TasksApiContext = createContext<TasksApi>(createTasksApi())

export function TasksApiProvider({ api, children }: { api: TasksApi; children: ReactNode }) {
  return <TasksApiContext value={api}>{children}</TasksApiContext>
}

export function useTasksApi(): TasksApi {
  return use(TasksApiContext)
}

/** Корень ключей кэша задач проекта: после записи задачи сбрасывается целиком. */
export function tasksQueryKey(projectId: string, ...rest: unknown[]): QueryKey {
  return projectQueryKey(projectId, 'tasks', ...rest)
}
