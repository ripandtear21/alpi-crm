import { afterCommit, type Database } from '@alpi/db'
import { type Kysely, sql } from 'kysely'
import type { FileStorage } from '../storage/storage.ts'

/**
 * Стирает из `storage` содержимое удалённой строки `file` — только после фиксации: запрос
 * откатится — строка вернётся, а файл нет. У файла-ссылки (тикет crm-deals/23) ключа нет, и
 * хранилище не тронуто.
 */
export function deleteContentAfterCommit(
  db: Kysely<Database>,
  storage: FileStorage,
  { storage_key: key }: { storage_key: string | null },
): void {
  if (key !== null) afterCommit(db, () => storage.delete(key))
}

/**
 * Помнит, что файлы `ids`, чьи строки `file` стёрты, удалил человек или ключ API: ссылка файла из Pipedrive
 * остаётся, и по отметке external_link.removed_version (0087) перенос файлов его не возвращает
 * (pipedrive-sync/files.ts, тикет crm-pipedrive-sync/41). Строку, которую в корзину убрала сама
 * синхронизация, отмечать нельзя. `db` — та же транзакция проекта, что и удаление.
 */
export async function rememberRemoved(db: Kysely<Database>, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return
  await db
    .updateTable('external_link')
    .set({ removed_version: sql`now()` })
    .where('entity_type', '=', 'file')
    // Массивом: просроченных файлов бывает больше 65 535 — столько параметров принимает запрос.
    .where(sql<boolean>`entity_id = any(${[...ids]}::text[])`)
    .execute()
}
