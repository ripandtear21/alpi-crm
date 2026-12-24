import { type Database, withProject } from '@alpi/db'
import { type Kysely, sql } from 'kysely'
import type { FileStorage } from '../storage/storage.ts'

// Объекты хранилища без строки `file` (тикет crm-deals/27). Содержимое файла стирается после
// фиксации транзакции (files.ts, trash/purgers.ts): хранилище отказало или процесс упал — строки
// уже нет, а объект остался. Каскад от окончательно удалённой сделки, контакта или организации тоже
// убирает только строки. Такие объекты убирает ночная очистка корзины.
//
// Удаление окончательное, поэтому при любом сомнении объект остаётся:
// - Перечисляются только каталоги проектов из таблицы `project` (trash/purge.ts, purgeTrash):
//   объекты неизвестного проекта не трогаются.
// - Строка объекта `<проект>/<файл>` бывает только в этом проекте (проверка starts_with таблицы
//   file, migrations/0012), и ищется она в его контексте row-level security. Тот же запрос сверяет
//   и контекст, и проект в ключе: не совпали — объект «без строки» не назван и остаётся.
// - Объект новее ORPHAN_MIN_AGE_MS не трогается: загрузка (files.ts) и перенос из Pipedrive
//   (pipedrive-sync/files.ts) кладут содержимое раньше строки, но в том же запросе или в том же
//   шаге задачи — на минуты, не на сутки.
// Каталог хранилища принадлежит одной базе: у копии базы с тем же каталогом нет строк файлов,
// загруженных после копирования, и её очистка стёрла бы их содержимое.
//
// shortcut: каждую ночь читаются имена и время всех объектов проекта и сверяются с базой порциями,
// переделать, когда очистка перестанет укладываться в срок задачи pg-boss (15 минут).

/** Объекты новее суток не трогаются: файл ещё могут загружать. */
export const ORPHAN_MIN_AGE_MS = 24 * 60 * 60 * 1000

/** Сколько ключей сверяется с базой одним запросом. */
const BATCH_SIZE = 500

/** Ключи из `keys`, для которых в проекте `projectId` нет строки `file` (в корзине — есть). */
function withoutRow(
  db: Kysely<Database>,
  projectId: string,
  keys: readonly string[],
): Promise<string[]> {
  return withProject(db, projectId, async (trx) => {
    const { rows } = await sql<{ key: string }>`
      select k.key from unnest(${keys}::text[]) as k(key)
      where current_setting('app.project_id', true) = ${projectId}
        and starts_with(k.key, ${projectId} || '/')
        and not exists (select from file f where f.storage_key = k.key)
    `.execute(trx)
    return rows.map((row) => row.key)
  })
}

/**
 * Убирает из `storage` объекты проекта `projectId`, у которых нет строки `file` и которые к `now`
 * старше ORPHAN_MIN_AGE_MS. Отказ (одного объекта, перечисления, базы) — в `failed`.
 */
export async function removeOrphanObjects(
  db: Kysely<Database>,
  storage: FileStorage,
  projectId: string,
  now: Date,
  failed: (id: string, error: unknown) => void,
): Promise<void> {
  const writtenBefore = new Date(now.getTime() - ORPHAN_MIN_AGE_MS)
  const removeFrom = async (keys: readonly string[]) => {
    for (const key of await withoutRow(db, projectId, keys)) {
      try {
        await storage.delete(key)
      } catch (error) {
        failed(key, error)
      }
    }
  }
  try {
    let batch: string[] = []
    for await (const { key, writtenAt } of storage.list(projectId)) {
      if (!(writtenAt < writtenBefore)) continue
      batch.push(key)
      if (batch.length < BATCH_SIZE) continue
      await removeFrom(batch)
      batch = []
    }
    if (batch.length > 0) await removeFrom(batch)
  } catch (error) {
    failed(`${projectId}/`, error)
  }
}
