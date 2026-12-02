import type { Database } from '@alpi/db'
import { type Kysely, sql } from 'kysely'
import { UUID } from '../contacts/http.ts'

// Корзина заметок и файлов (тикет crm-history/02; migrations/0033_note_file_trash.ts). В корзину их
// кладёт только откат операции (движок — apps/api/src/history/undo, тикеты 03 и 05): обычное
// удаление руками и ключом стирает сразу (notes/notes.ts, files/files.ts). В корзине заметка и
// файл не видны в ленте, в списках и по id (404), файл не скачивается. Вернуть и стереть
// окончательно — маршруты записи (`/v1/<раздел>/:id/notes/:noteId/restore` и `…/permanent`, то же
// у файлов), через 30 дней стирает задача очистки (trash/purgers.ts).

/** Заметка и файл: вложения записи (сделки, контакта, организации), у которых есть корзина. */
export const ATTACHED_TYPES = ['note', 'file'] as const
export type AttachedType = (typeof ATTACHED_TYPES)[number]

/**
 * Кладёт заметку или файл `id` в корзину от имени `deletedBy` (пользователь; null — неизвестно).
 * `db` — транзакция проекта: RLS показывает только его строки. Охват и права проверяет
 * вызывающий (движок отката), он же блокирует запись до вложения. true — положено; false — такой
 * живой заметки или файла нет (уже в корзине, стёрта, другой проект).
 */
export async function trashAttached(
  db: Kysely<Database>,
  type: AttachedType,
  id: string,
  deletedBy: string | null,
): Promise<boolean> {
  if (!UUID.test(id)) return false
  const row = await db
    .updateTable(type)
    .set({ deleted_at: sql`now()`, deleted_by: deletedBy })
    .where('id', '=', id.toLowerCase())
    .where('deleted_at', 'is', null)
    .returning('id')
    .executeTakeFirst()
  return row !== undefined
}
