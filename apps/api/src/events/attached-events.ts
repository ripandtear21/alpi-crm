import type { ChangeAuthor } from '../change-log/record.ts'
import { emitEvent } from './emit.ts'

// События заметок и файлов, у которых нет строки в истории изменений (тикет
// crm-integrations-api/32): создание, удаление и закрепление. Текст заметки в истории есть, и о его
// правке пишет events/record-events.ts. Факты — id заметки или файла и записи, к которой они
// прикреплены: без неё их по API не прочитать (`/v1/deals/:id/notes/:noteId`). Текста и названия
// файла в событии нет.

/** Запись, к которой прикреплены заметка или файл: заполнен один из id. */
export interface AttachedTo {
  deal_id: string | null
  contact_id: string | null
  organization_id: string | null
}

const targets = ({ deal_id, contact_id, organization_id }: AttachedTo): AttachedTo => ({
  deal_id,
  contact_id,
  organization_id,
})

/** Заметку добавили или удалили. */
export async function emitNoteEvent(
  author: ChangeAuthor,
  kind: 'created' | 'trashed',
  id: string,
  to: AttachedTo,
): Promise<void> {
  await emitEvent(author, `note.${kind}`, { note_id: id, ...targets(to) })
}

/** Файл или ссылку добавили или удалили. */
export async function emitFileEvent(
  author: ChangeAuthor,
  kind: 'created' | 'trashed',
  id: string,
  to: AttachedTo,
): Promise<void> {
  await emitEvent(author, `file.${kind}`, { file_id: id, ...targets(to) })
}

/** Поле `field` заметки изменилось, а в историю это не пишется. */
export async function emitNoteUpdated(
  author: ChangeAuthor,
  id: string,
  to: AttachedTo,
  field: 'text' | 'pinnedAt',
): Promise<void> {
  await emitEvent(author, 'note.updated', {
    note_id: id,
    ...targets(to),
    changed_fields: [field],
  })
}
