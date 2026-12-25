import type { Database } from '@alpi/db'
import { type Kysely, type RawBuilder, sql } from 'kysely'
import type { ChangeAuthor } from '../change-log/record.ts'
import { rememberRemoved } from '../files/content.ts'

// Отметка корзины сделки, контакта, организации, задачи, заметки и файла: когда убрали и кто —
// пользователь (`deleted_by`) или ключ API (`deleted_by_api_key_id`, migrations/0034, 0036 и 0086),
// не оба сразу. Оба пусты — автор неизвестен: убрала синхронизация с Pipedrive или система.

/** Автор отметки корзины; время ставит вызывающий. */
export function trashedBy({
  actorId,
  actorApiKeyId,
}: Pick<ChangeAuthor, 'actorId' | 'actorApiKeyId'>) {
  return { deleted_by: actorId, deleted_by_api_key_id: actorApiKeyId ?? null }
}

/** Автор отметки корзины в строке базы. */
interface TrashMark {
  deleted_by: string | null
  deleted_by_api_key_id: string | null
}

/** Убрал человек или ключ API, а не синхронизация с Pipedrive или система. */
export const trashedBySomeone = (row: TrashMark) =>
  (row.deleted_by ?? row.deleted_by_api_key_id) !== null

/**
 * Строки `files` из корзины стирают окончательно: те, что убрал человек или ключ API, помнит ссылка
 * Pipedrive (rememberRemoved), и перенос файлов их не вернёт. `db` — та же транзакция, что и удаление.
 */
export const rememberTrashed = (
  db: Kysely<Database>,
  files: readonly (TrashMark & { id: string })[],
): Promise<void> =>
  rememberRemoved(
    db,
    files.filter(trashedBySomeone).map((file) => file.id),
  )

/** Запись не в корзине. База не даёт забыть автора: он бывает только вместе с временем. */
export const OUT_OF_TRASH = {
  deleted_at: null,
  deleted_by: null,
  deleted_by_api_key_id: null,
} as const

/** Название ключа, убравшего запись в корзину; `column` — её deleted_by_api_key_id. */
export function deleterKeyName(column: string): RawBuilder<string | null> {
  return sql<string | null>`(select k.name from api_key k where k.id = ${sql.ref(column)})`
}
