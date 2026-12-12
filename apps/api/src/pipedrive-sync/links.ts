import type { Database } from '@alpi/db'
import type { Kysely, Transaction } from 'kysely'

// Сопоставление id Pipedrive с записями CRM и проблемы синхронизации (тикет
// crm-pipedrive-sync/02; spec.md, «Модель данных»). Одна точка для всех тикетов записи.
//
// - Ссылка — строка external_link с source = 'pipedrive' в текущем проекте (RLS: проект берётся
//   из app.project_id транзакции). Отдельных столбцов pipedrive_id в таблицах нет.
// - Проблема — строка pipedrive_issue: с проектом — обычная запись в withProject, без проекта —
//   функции базы pipedrive_account_issue_* (строки без проекта роли приложения не видны).

/** Источник внешней ссылки Pipedrive (`external_link.source`). */
export const PIPEDRIVE_SOURCE = 'pipedrive'

/**
 * Типы записей CRM со ссылкой на Pipedrive (`external_link.entity_type`; spec.md, «Модель
 * данных»). `field` — ключ-хэш поля, `field_option` — `<ключ>:<id варианта>`,
 * `deal_product_field` — строка товара из поля брони или пакета.
 */
export const PIPEDRIVE_ENTITY_TYPES = [
  'user',
  'pipeline',
  'stage',
  'lost_reason',
  'task_type',
  'product',
  'field',
  'field_option',
  'organization',
  'contact',
  'deal',
  'deal_product',
  'deal_product_field',
  'deal_label',
  'lead',
  'task',
  'note',
  'file',
] as const

export type PipedriveEntityType = (typeof PIPEDRIVE_ENTITY_TYPES)[number]

/** id записи Pipedrive: число или ключ (у полей — хэш, у вариантов — `<ключ>:<id>`). */
export type PipedriveId = number | string

/** id записи CRM, связанной с `pipedriveId` в текущем проекте; связи нет — `null`. */
export async function findLinked(
  trx: Transaction<Database>,
  entityType: PipedriveEntityType,
  pipedriveId: PipedriveId,
): Promise<string | null> {
  void trx
  void entityType
  void pipedriveId
  throw new Error('not implemented')
}

/**
 * Связывает запись CRM `entityId` с `pipedriveId` в текущем проекте. Повтор с той же парой —
 * без новой строки. `pipedriveId` уже связан с другой записью — ошибка: перевод ссылки —
 * `relink`.
 */
export async function link(
  trx: Transaction<Database>,
  entityType: PipedriveEntityType,
  entityId: string,
  pipedriveId: PipedriveId,
): Promise<void> {
  void trx
  void entityType
  void entityId
  void pipedriveId
  throw new Error('not implemented')
}

/**
 * Переводит ссылку `pipedriveId` на запись `entityId` (объединение записей); ссылки не было —
 * создаёт. Возвращает прежнюю запись ссылки или `null`.
 */
export async function relink(
  trx: Transaction<Database>,
  entityType: PipedriveEntityType,
  pipedriveId: PipedriveId,
  entityId: string,
): Promise<string | null> {
  void trx
  void entityType
  void pipedriveId
  void entityId
  throw new Error('not implemented')
}

/** Все ссылки типа `entityType` в текущем проекте: id Pipedrive → id записи CRM (для сверки). */
export async function linkedIds(
  trx: Transaction<Database>,
  entityType: PipedriveEntityType,
): Promise<Map<string, string>> {
  void trx
  void entityType
  throw new Error('not implemented')
}

/** Ключ проблемы синхронизации: без названий и имён — только сущность, id и код. */
export interface PipedriveIssueKey {
  /** Сущность Pipedrive: `deal`, `person`, `pipeline`… */
  entity: string
  pipedriveId: PipedriveId
  /** Проект, если известен; `null` — проблема аккаунта (`NO_ROUTE`, `UNKNOWN_USER`). */
  projectId: string | null
  /** `NO_ROUTE`, `UNKNOWN_USER`, `PENDING_LINK`… — заглавные латинские буквы, цифры и `_`. */
  code: string
}

export interface PipedriveIssue extends PipedriveIssueKey {
  /** Проблема мешает записать сущность. */
  blocking: boolean
}

/**
 * Открывает проблему или, если такая уже открыта, обновляет её `last_seen_at` и `blocking`.
 * Своя транзакция (`db` — не транзакция записи): проблема остаётся, даже если запись сущности
 * откатилась.
 */
export async function raiseIssue(db: Kysely<Database>, issue: PipedriveIssue): Promise<void> {
  void db
  void issue
  throw new Error('not implemented')
}

/** Закрывает открытую проблему (`resolved_at`). Возвращает число закрытых строк (0 или 1). */
export async function resolveIssue(db: Kysely<Database>, key: PipedriveIssueKey): Promise<number> {
  void db
  void key
  throw new Error('not implemented')
}
