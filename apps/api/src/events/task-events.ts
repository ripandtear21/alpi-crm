import type { ChangeAuthor } from '../change-log/record.ts'
import { emitEvent } from './emit.ts'

// События задачи (тикет crm-tasks/04; .scratch/crm-tasks/spec.md, «API и события»): тонкие, как
// deal.* (deal-events.ts), — id задачи, её сделки и ответственного; автор изменения — в `actor`
// (emit.ts). Пишутся той же транзакцией, что изменение, сразу после записи истории: отказ
// (4xx) и откат транзакции события не оставляют. Повторное открытие — task.updated.

/** То в задаче, о чём пишутся события: состояние после изменения. */
export interface TaskEventState {
  id: string
  deal_id: string | null
  owner_id: string
}

/** Вид события задачи: создана, изменена (в том числе открыта заново), выполнена, удалена. */
export type TaskEventKind = 'created' | 'updated' | 'completed' | 'deleted'

/** Событие `task.<kind>` по состоянию задачи `task` той же транзакцией `author.db`. */
export async function emitTaskEvent(
  author: ChangeAuthor,
  kind: TaskEventKind,
  task: TaskEventState,
): Promise<void> {
  await emitEvent(author, `task.${kind}`, {
    task_id: task.id,
    deal_id: task.deal_id,
    owner_id: task.owner_id,
  })
}
