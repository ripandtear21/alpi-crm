import type { TaskResult } from '@alpi/shared'
import { type UseMutationResult, useMutation, useQueryClient } from '@tanstack/react-query'
import { projectQueryKey } from '../project-switcher/current-project.tsx'
import { useOfferNextTask } from './next-task-offer.ts'
import type { Task } from './tasks-api.ts'
import { tasksQueryKey, useTasksApi } from './tasks-api-context.tsx'

// Отметка «виконано» (тикет crm-tasks/05) — единственный путь во всех местах: форма, «Фокус»,
// метка следующей задачи, список задач. После ответа хук предлагает окно «Запланувати наступну
// задачу» (тикет crm-tasks/08) — поэтому никто не зовёт `api.complete` мимо хука.

export interface CompleteTaskVariables {
  taskId: string
  /** «Результат»; null — не указан. Повторный вызов у выполненной задачи меняет результат. */
  result: TaskResult | null
  /**
   * Предложить следующую задачу (по умолчанию — да, если задача привязана к сделке, человеку
   * или организации). false — массовое «виконано» экрана «Задачі» и смена «Результату» уже
   * выполненной задачи.
   */
  offerNext?: boolean
}

/**
 * Мутация «виконано» задачи проекта. После ответа сбрасывает кэш задач проекта и лент записей:
 * выполненная задача уходит из открытых и появляется в истории.
 */
export function useCompleteTask(
  projectId: string,
): UseMutationResult<Task, unknown, CompleteTaskVariables> {
  const api = useTasksApi()
  const queryClient = useQueryClient()
  const offerNextTask = useOfferNextTask()
  return useMutation({
    mutationFn: ({ taskId, result }: CompleteTaskVariables) =>
      api.complete(projectId, taskId, result),
    onSuccess: (task, { offerNext = true }) => {
      if (offerNext) offerNextTask(projectId, task)
      return Promise.all([
        queryClient.invalidateQueries({ queryKey: tasksQueryKey(projectId) }),
        queryClient.invalidateQueries({ queryKey: projectQueryKey(projectId, 'timeline') }),
      ])
    },
  })
}
