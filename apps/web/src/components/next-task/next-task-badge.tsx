import type { NextTaskState } from '@alpi/shared'

// Метка следующей задачи сделки (тикет crm-tasks/07) на карточке канбана и в колонке списка
// «Наступна задача»: жёлтый ⚠ — задач нет, серая — будущая, зелёная — сегодня, красная —
// просрочена; значок — тип ближайшей задачи. По клику — окно: ближайшая задача (тема, время,
// «Виконано» через useCompleteTask) и «+ Заплануй задачу» (TaskDialog со сделкой). Задача вне
// охвата задач — «задача поза вашим охопленням», без темы. Состояние считает сервер
// (apps/api/src/deals/next-task.ts); после изменения задачи кэш канбана и списка сбрасывается.

/** Метка следующей задачи — как её отдаёт выдача сделок (BoardDeal.nextTask). */
export interface NextTaskLabel {
  state: NextTaskState
  /** Ближайшая задача — только если она в охвате задач пользователя. */
  taskId?: string
  /** YYYY-MM-DD в часовом поясе проекта. */
  startDate?: string
  /** HH:MM; null — задача на день. */
  startTime?: string | null
  typeId?: string
  /** Ближайшая задача вне охвата задач пользователя. */
  hidden?: true
}

export interface NextTaskBadgeProps {
  /** null — сделка выиграна или проиграна: метки нет. */
  nextTask: NextTaskLabel | null
  projectId: string
  currentUserId: string
  deal: { id: string; title: string }
}

export function NextTaskBadge(_props: NextTaskBadgeProps) {
  // Ранний обзор (тикет crm-tasks/07): метка и окно появятся реализацией.
  return null
}
