import { type EventType, eventEntityFact } from '@alpi/shared'
import type { ChangeAuthor } from '../change-log/record.ts'
import { emitEvents } from './emit.ts'

// События заметок и файлов, которых не вывести из истории изменений (тикет
// crm-integrations-api/32): создание, закрепление, удаление и возврат — откат убирает созданное в
// корзину без строки истории. О правке текста заметки пишет events/record-events.ts. Факты — id
// заметки или файла и записи, к которой они прикреплены: без неё их по API не прочитать
// (`/v1/deals/:id/notes/:noteId`). Текста и названия файла в событии нет.

/** Запись, к которой прикреплены заметка или файл: заполнен один из id. */
interface AttachedTo {
  deal_id: string | null
  contact_id: string | null
  organization_id: string | null
  /** Только у файла (тикет crm-pipedrive-sync/46). */
  task_id?: string | null
}

/**
 * Пишет событие `type` о заметке или файле `id`, прикреплённых к `to`. `changedFields` — только у
 * `note.updated`.
 */
export async function emitAttachedEvent(
  author: ChangeAuthor,
  type: Extract<EventType, `note.${string}` | `file.${string}`>,
  id: string,
  { deal_id, contact_id, organization_id, task_id = null }: AttachedTo,
  changedFields?: readonly string[],
): Promise<void> {
  const facts = {
    [eventEntityFact(type)]: id,
    deal_id,
    contact_id,
    organization_id,
    ...(type.startsWith('file.') ? { task_id } : {}),
    ...(changedFields ? { changed_fields: changedFields } : {}),
  }
  await emitEvents(author.db, [{ author, type, facts }])
}
