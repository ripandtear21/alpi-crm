import { afterCommit, type Database } from '@alpi/db'
import type { Kysely } from 'kysely'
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
