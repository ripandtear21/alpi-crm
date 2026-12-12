import type { Database } from '@alpi/db'
import type { Kysely, Transaction } from 'kysely'

// Контекст записи синхронизации с Pipedrive (тикет crm-pipedrive-sync/02; spec.md, «Запись»).
// Запись идёт ролью приложения в транзакции одного проекта (withProject: RLS действует) с
// настройкой транзакции app.sync_source = 'pipedrive'. По ней база отличает запись
// синхронизации: триггер deal_touch (0040) не сдвигает «Час оновлення» сделки, а
// pipedrive_apply_source_times (0059) разрешает записать время из Pipedrive.

/** Значение `app.sync_source` транзакции синхронизации. */
export const SYNC_SOURCE = 'pipedrive'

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
  void db
  void projectId
  void fn
  throw new Error('not implemented')
}

/**
 * Столбцы времени из Pipedrive, которые роль приложения при вставке не пишет, — белый список
 * функции `pipedrive_apply_source_times` (SOURCE_TIMES в 0059_pipedrive_sync_model).
 */
export interface SourceTimeColumns {
  deal: 'created_at' | 'updated_at' | 'stage_changed_at'
  contact: 'created_at' | 'updated_at'
  organization: 'created_at' | 'updated_at'
  note: 'created_at' | 'updated_at'
  file: 'created_at'
  task: 'created_at' | 'updated_at'
}

export type SourceTimesEntity = keyof SourceTimeColumns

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
  times: Partial<Record<SourceTimeColumns[E], Date | string>>,
): Promise<void> {
  void trx
  void entity
  void id
  void times
  throw new Error('not implemented')
}
