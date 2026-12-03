import { createContext, use } from 'react'
import type { Task } from './tasks-api.ts'

// Канал от хука useCompleteTask к окну «Запланувати наступну задачу» (тикет crm-tasks/08).
// Отдельный файл, чтобы хук не импортировал окно: окно рисует форму, а форма зовёт хук.

/** Предложить следующую задачу после «виконано» этой задачи. */
export type OfferNextTask = (projectId: string, task: Task) => void

/** Вне NextTaskPromptProvider окна нет: предложение молча пропускается. */
export const NextTaskOfferContext = createContext<OfferNextTask>(() => {})

export function useOfferNextTask(): OfferNextTask {
  return use(NextTaskOfferContext)
}
