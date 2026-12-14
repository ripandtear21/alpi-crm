import { type Database, withProject } from '@alpi/db'
import { type Kysely, sql, type Transaction } from 'kysely'

// Контекст записи синхронизации с Pipedrive (тикет crm-pipedrive-sync/02; spec.md, «Запись»).
// Запись идёт ролью приложения в транзакции одного проекта (withProject: RLS действует) с
// настройкой транзакции app.sync_source = 'pipedrive'. По ней база отличает запись
// синхронизации: триггер deal_touch (0040) не сдвигает «Час оновлення» сделки, а
// pipedrive_apply_source_times (0059) разрешает записать время из Pipedrive. Флаг — не защита:
// функция времени сама проверяет проект и ссылку pipedrive записи.

/** Значение `app.sync_source` транзакции синхронизации. */
export const SYNC_SOURCE = 'pipedrive'

/**
 * Ключ advisory lock записи синхронизации: его держат загрузка (load.ts), опрос (poll.ts),
 * ночная сверка (reconcile.ts) и перечитывание записи. Записи синхронизации не идут
 * одновременно и не блокируют друг друга взаимно (40P01, тикет 16). Имя ключа — прежнее имя
 * блокировки загрузки (тикет 15).
 */
export const SYNC_LOCK_KEY = 'alpi.pipedrive-sync.load'

/**
 * Выполняет `fn` под advisory lock синхронизации (SYNC_LOCK_KEY), если его удалось взять сразу;
 * занят — `{ locked: false }` без вызова `fn`. Блокировка сессии — на отдельном соединении `db`
 * на всё время `fn`. Advisory lock доступен любой роли, поэтому опрос под ролью приложения и
 * загрузка под служебной ролью исключают друг друга. Снять блокировку не удалось (соединение
 * оборвалось — она ушла вместе с сессией) — результат или ошибка `fn` остаются как есть.
 */
export async function trySyncLock<T>(
  db: Kysely<Database>,
  fn: () => Promise<T>,
): Promise<{ locked: true; value: T } | { locked: false }> {
  return db.connection().execute(async (conn) => {
    const { rows } = await sql<{ locked: boolean }>`
      select pg_try_advisory_lock(hashtext(${SYNC_LOCK_KEY})) as locked
    `.execute(conn)
    if (rows[0]?.locked !== true) return { locked: false }
    try {
      return { locked: true, value: await fn() }
    } finally {
      await sql`select pg_advisory_unlock(hashtext(${SYNC_LOCK_KEY}))`
        .execute(conn)
        .catch(() => undefined)
    }
  })
}

/**
 * Выполняет `fn` в транзакции проекта `projectId` (`withProject`) с `app.sync_source =
 * 'pipedrive'`. Настройка локальна для транзакции: после неё соединение возвращается в пул без
 * проекта и без флага.
 */
export async function withSyncProject<T>(
  db: Kysely<Database>,
  projectId: string,
  fn: (trx: Transaction<Database>) => Promise<T>,
): Promise<T> {
  return withProject(db, projectId, async (trx) => {
    await sql`select set_config('app.sync_source', ${SYNC_SOURCE}, true)`.execute(trx)
    return fn(trx)
  })
}

/**
 * Столбцы времени из Pipedrive, которые роль приложения при вставке не пишет, — белый список
 * функции `pipedrive_apply_source_times` (SOURCE_TIMES в 0059_pipedrive_sync_model). Оба списка
 * сверяются с одним и тем же — правами роли приложения в базе: этот — в context.test.ts,
 * SOURCE_TIMES — в project-isolation.test.ts; разойдутся — упадёт один из тестов.
 */
export const SOURCE_TIME_COLUMNS = {
  deal: ['created_at', 'updated_at', 'stage_changed_at'],
  contact: ['created_at', 'updated_at'],
  organization: ['created_at', 'updated_at'],
  note: ['created_at', 'updated_at'],
  file: ['created_at'],
  task: ['created_at', 'updated_at'],
} as const

export type SourceTimesEntity = keyof typeof SOURCE_TIME_COLUMNS

/** Столбцы времени сущности `E`. */
export type SourceTimeColumn<E extends SourceTimesEntity> = (typeof SOURCE_TIME_COLUMNS)[E][number]

/**
 * Пишет время из Pipedrive в запись `id` сущности `entity` (функция базы
 * `pipedrive_apply_source_times`). Только внутри `withSyncProject` и только для записи со
 * ссылкой `pipedrive` в этом проекте; иначе база отказывает и ничего не меняет. У сделки с
 * `stage_changed_at` функция ставит то же время и входу в текущий этап (`deal_stage_entry`).
 */
export async function applySourceTimes<E extends SourceTimesEntity>(
  trx: Transaction<Database>,
  entity: E,
  id: string,
  times: Partial<Record<SourceTimeColumn<E>, Date | string>>,
): Promise<void> {
  // Date в JSON — строка ISO с зоной UTC.
  await sql`
    select pipedrive_apply_source_times(${entity}, ${id}::uuid, ${JSON.stringify(times)}::jsonb)
  `.execute(trx)
}
