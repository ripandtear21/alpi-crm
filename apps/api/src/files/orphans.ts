import { type Database, withProject } from '@alpi/db'
import { type Kysely, sql } from 'kysely'
import type { FileStorage } from '../storage/storage.ts'
import type { PurgeFailed } from '../trash/purge.ts'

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
// - Срок — тот же, что у корзины (TRASH_RETENTION_DAYS, purge.ts): объект новее не трогается. Базу
//   восстановили на прошлый момент или каталог по ошибке общий у двух баз — есть 30 дней, чтобы
//   это заметить. Файл, который сейчас загружают (содержимое пишется раньше строки), тоже новее.
// - Стирание начинается, только когда прочитано всё: перечисление или база отказали — не стёрто
//   ничего. В проекте нет ни одной строки `file` с содержимым (файлы-ссылки, тикет crm-deals/23, не в
//   счёт) — база похожа на пустую, и не стёрто ничего.
//
// shortcut: каждую ночь читаются имена и время всех объектов проекта и сверяются с базой порциями,
// переделать, когда очистка перестанет укладываться в срок задачи pg-boss (15 минут).

/** Сколько ключей сверяется с базой одним запросом. */
const BATCH_SIZE = 500

/**
 * Ключи из `keys`, для которых в проекте `projectId` нет строки `file` (в корзине — есть). В
 * проекте нет ни одной строки с содержимым — null: сверять не с чем.
 */
function withoutRow(
  db: Kysely<Database>,
  projectId: string,
  keys: readonly string[],
): Promise<string[] | null> {
  return withProject(db, projectId, async (trx) => {
    const stored = trx.selectFrom('file').select('id').where('storage_key', 'is not', null)
    if (!(await stored.limit(1).executeTakeFirst())) return null
    const found: string[] = []
    for (let i = 0; i < keys.length; i += BATCH_SIZE) {
      const { rows } = await sql<{ key: string }>`
        select k.key from unnest(${keys.slice(i, i + BATCH_SIZE)}::text[]) as k(key)
        where current_setting('app.project_id', true) = ${projectId}
          and starts_with(k.key, ${projectId} || '/')
          and not exists (select from file f where f.storage_key = k.key)
      `.execute(trx)
      for (const row of rows) found.push(row.key)
    }
    return found
  })
}

/**
 * Убирает из `storage` объекты проекта `projectId`, у которых нет строки `file` и которые записаны
 * раньше `cutoff`. Отказ — в `failed`: перечисления или базы — не стёрто ничего, одного объекта —
 * остальные стираются.
 */
export async function removeOrphanObjects(
  db: Kysely<Database>,
  storage: FileStorage,
  projectId: string,
  cutoff: Date,
  failed: PurgeFailed,
): Promise<void> {
  let orphans: string[] | null
  try {
    const old: string[] = []
    for await (const { key, writtenAt } of storage.list(projectId)) {
      if (writtenAt < cutoff) old.push(key)
    }
    if (old.length === 0) return
    orphans = await withoutRow(db, projectId, old)
  } catch (error) {
    failed(`${projectId}/`, error)
    return
  }
  if (orphans === null) {
    console.warn(
      `хранилище проекта ${projectId}: в базе нет ни одного файла, старые объекты не убраны`,
    )
    return
  }
  for (const key of orphans) {
    try {
      await storage.delete(key)
    } catch (error) {
      failed(key, error)
    }
  }
}
