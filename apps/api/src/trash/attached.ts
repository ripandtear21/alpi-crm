import type { Database } from '@alpi/db'
import { type Kysely, sql } from 'kysely'
import { UUID } from '../contacts/http.ts'

// Корзина заметок и файлов (тикет crm-history/02; migrations/0033_note_file_trash.ts). В корзину их
// кладёт откат операции (движок — apps/api/src/history/undo, тикеты 03 и 05) и удаление заметки
// ключом (notes/notes.ts, тикет crm-history/12; кто положил — note.deleted_by_api_key_id,
// migrations/0034); удаление руками стирает сразу (notes/notes.ts, files/files.ts). В корзине
// заметка и файл не видны в ленте, в списках и по id (404), файл не скачивается. Вернуть и стереть
// окончательно — маршруты записи (`/v1/<раздел>/:id/notes/:noteId/restore` и `…/permanent`, то же
// у файлов), через 30 дней стирает задача очистки (trash/purgers.ts).

/** Заметка и файл: вложения записи (сделки, контакта, организации), у которых есть корзина. */
export const ATTACHED_TYPES = ['note', 'file'] as const
export type AttachedType = (typeof ATTACHED_TYPES)[number]

/** Кто кладёт в корзину: пользователь (`user.id`; null — неизвестно) или ключ API — только заметку. */
export type TrashedBy = string | null | { apiKeyId: string }

/**
 * Кладёт заметку или файл `id` в корзину от имени `deletedBy`: пользователь (null — неизвестно)
 * или, только заметку, ключ API (удаление заметки ключом, notes/notes.ts; тикет crm-history/12).
 * `db` — транзакция проекта: RLS показывает только его строки. Охват и права проверяет
 * вызывающий (движок отката, маршрут заметки), он же блокирует запись до вложения. Время
 * корзины — положено; null — такой живой заметки или файла нет (уже в корзине, стёрта, другой
 * проект).
 */
export async function trashAttached(
  db: Kysely<Database>,
  type: 'note',
  id: string,
  deletedBy: TrashedBy,
): Promise<Date | null>
export async function trashAttached(
  db: Kysely<Database>,
  type: AttachedType,
  id: string,
  deletedBy: string | null,
): Promise<Date | null>
export async function trashAttached(
  db: Kysely<Database>,
  type: AttachedType,
  id: string,
  deletedBy: TrashedBy,
): Promise<Date | null> {
  if (!UUID.test(id)) return null
  const byKey = typeof deletedBy === 'object' && deletedBy !== null
  if (byKey && type !== 'note') throw new Error('от имени ключа в корзину кладётся только заметка')
  const query = byKey
    ? db.updateTable('note').set({
        deleted_at: sql`now()`,
        deleted_by: null,
        deleted_by_api_key_id: deletedBy.apiKeyId,
      })
    : db.updateTable(type).set({ deleted_at: sql`now()`, deleted_by: deletedBy })
  const row = await query
    .where('id', '=', id.toLowerCase())
    .where('deleted_at', 'is', null)
    .returning('deleted_at')
    .executeTakeFirst()
  return row?.deleted_at ? new Date(row.deleted_at) : null
}
