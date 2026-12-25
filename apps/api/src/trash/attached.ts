import type { Database } from '@alpi/db'
import { type Kysely, sql } from 'kysely'
import { UUID } from '../contacts/http.ts'
import { emitAttachedEvent } from '../events/attached-events.ts'
import { OUT_OF_TRASH, trashedBy } from './mark.ts'

// Корзина заметок и файлов (тикет crm-history/02; migrations/0033_note_file_trash.ts). В корзину их
// кладёт откат операции (движок — apps/api/src/history/undo, тикеты 03 и 05), удаление ключом
// (notes/notes.ts, тикет crm-history/12; files/files.ts, тикет crm-integrations-api/30; кто
// положил — deleted_by_api_key_id, migrations/0034 и 0086) и удаление заметки руками (тикет
// crm-deals/30; кто положил — deleted_by); файл удаление руками стирает сразу. В корзине
// заметка и файл не видны в ленте, в списках и по id (404), файл не скачивается. Вернуть и стереть
// окончательно — маршруты записи (`/v1/<раздел>/:id/notes/:noteId/restore` и `…/permanent`, то же
// у файлов), через 30 дней стирает задача очистки (trash/purgers.ts). Файл задачи (тикет
// crm-pipedrive-sync/46) и руками уходит в корзину.

/** Заметка и файл: вложения записи (сделки, контакта, организации), у которых есть корзина. */
export const ATTACHED_TYPES = ['note', 'file'] as const
export type AttachedType = (typeof ATTACHED_TYPES)[number]

/** Столбец `task_id` вложения: задача бывает только у файла (миграция 0094), у заметки — null. */
export const attachedTask = (type: AttachedType) =>
  (type === 'file' ? sql<string | null>`task_id` : sql<string | null>`null::uuid`).as('task_id')

/**
 * Кладёт заметку или файл `id` в корзину от имени `author`: пользователь или ключ API. `db` —
 * транзакция проекта: RLS показывает только его строки. Охват и права проверяет вызывающий (движок
 * отката, маршрут записи), он же блокирует запись до вложения. Время корзины — положено; null —
 * такой живой заметки или файла нет (уже в корзине, стёрта, другой проект). Здесь же — событие
 * `note.trashed` или `file.trashed` (тикет crm-integrations-api/32); без автора его нет.
 */
export async function trashAttached(
  db: Kysely<Database>,
  type: AttachedType,
  id: string,
  author: Parameters<typeof trashedBy>[0],
): Promise<Date | null> {
  if (!UUID.test(id)) return null
  const row = await db
    .updateTable(type)
    .set({ deleted_at: sql`now()`, ...trashedBy(author) })
    .where('id', '=', id.toLowerCase())
    .where('deleted_at', 'is', null)
    .returning(['deleted_at', 'project_id', 'deal_id', 'contact_id', 'organization_id'])
    .returning(attachedTask(type))
    .executeTakeFirst()
  if (!row?.deleted_at) return null
  if (author.actorId || author.actorApiKeyId) {
    const by = { ...author, db, projectId: row.project_id }
    await emitAttachedEvent(by, `${type}.trashed`, id.toLowerCase(), row)
  }
  return new Date(row.deleted_at)
}

/**
 * Возвращает заметку или файл `id` из корзины от имени `author` — с событием `note.restored` или
 * `file.restored` (тикет crm-integrations-api/32). Права, охват, блокировка и строка истории — у
 * вызывающего: маршрута записи или отмены изменений ключа (history/key-undo/parts.ts).
 */
export async function restoreAttached(
  db: Kysely<Database>,
  type: AttachedType,
  id: string,
  author: Parameters<typeof trashedBy>[0],
): Promise<void> {
  const row = await db
    .updateTable(type)
    .set(OUT_OF_TRASH)
    .where('id', '=', id)
    .where('deleted_at', 'is not', null)
    .returning(['project_id', 'deal_id', 'contact_id', 'organization_id'])
    .returning(attachedTask(type))
    .executeTakeFirst()
  if (!row) return
  const by = { ...author, db, projectId: row.project_id }
  await emitAttachedEvent(by, `${type}.restored`, id, row)
}
