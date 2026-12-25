import { type Database, withProject } from '@alpi/db'
import { type ExpressionBuilder, type Kysely, sql, type Transaction } from 'kysely'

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
  'deal_participant',
  'deal_label',
  'lead',
  'task',
  'note',
  'file',
] as const

export type PipedriveEntityType = (typeof PIPEDRIVE_ENTITY_TYPES)[number]

/** id записи Pipedrive: число или ключ (у полей — хэш, у вариантов — `<ключ>:<id>`). */
export type PipedriveId = number | string

/**
 * Текущий проект транзакции (`app.project_id`): строки ссылок, справочников и
 * `pipedrive_unmapped` пишутся в него (политика RLS требует того же). Одно место для всех
 * модулей синхронизации.
 */
export const currentProject = sql<string>`nullif(current_setting('app.project_id', true), '')::uuid`

/** Строки ссылок Pipedrive типа `entityType` в текущем проекте (RLS). */
function pipedriveLinks(trx: Transaction<Database>, entityType: PipedriveEntityType) {
  return trx
    .selectFrom('external_link')
    .where('entity_type', '=', entityType)
    .where('source', '=', PIPEDRIVE_SOURCE)
}

/** id записи CRM, связанной с `pipedriveId` в текущем проекте; связи нет — `null`. */
export async function findLinked(
  trx: Transaction<Database>,
  entityType: PipedriveEntityType,
  pipedriveId: PipedriveId,
): Promise<string | null> {
  const row = await pipedriveLinks(trx, entityType)
    .select('entity_id')
    .where('external_id', '=', String(pipedriveId))
    .executeTakeFirst()
  return row?.entity_id ?? null
}

/** id Pipedrive уже связан с другой записью CRM (`link`). */
export class LinkTaken extends Error {
  override name = 'LinkTaken'
  readonly entityType: PipedriveEntityType

  constructor(entityType: PipedriveEntityType, message: string) {
    super(message)
    this.entityType = entityType
  }
}

/**
 * Связывает запись CRM `entityId` с `pipedriveId` в текущем проекте. Повтор с той же парой —
 * без новой строки. `pipedriveId` уже связан с другой записью — ошибка LinkTaken: перевод
 * ссылки — `relink`. `sourceEmail` — только у `user`: email в Pipedrive (users.ts, linkedAccount).
 */
export async function link(
  trx: Transaction<Database>,
  entityType: PipedriveEntityType,
  entityId: string,
  pipedriveId: PipedriveId,
  sourceEmail: string | null = null,
): Promise<void> {
  const externalId = String(pipedriveId)
  await trx
    .insertInto('external_link')
    .values({
      project_id: currentProject,
      entity_type: entityType,
      entity_id: entityId,
      source: PIPEDRIVE_SOURCE,
      external_id: externalId,
      source_email: sourceEmail,
    })
    .onConflict((oc) =>
      oc.columns(['project_id', 'entity_type', 'source', 'external_id']).doNothing(),
    )
    .execute()
  const linked = await findLinked(trx, entityType, externalId)
  if (linked !== entityId) {
    throw new LinkTaken(
      entityType,
      `id Pipedrive ${entityType} ${externalId} уже связан с записью ${linked}; перевод ссылки — relink`,
    )
  }
}

/**
 * Переводит ссылку `pipedriveId` на запись `entityId` (объединение записей): строка ссылки
 * остаётся одна, меняется её запись. Ссылки не было — создаёт. Возвращает прежнюю запись
 * ссылки или `null`. Другие ссылки записи `entityId` не трогает: после перевода у неё может
 * быть несколько id Pipedrive.
 *
 * Перенесённая ссылка получает `created_at` = момент перевода. Номер Pipedrive у записи
 * показывается по самой ранней ссылке (`created_at`, затем меньший номер; тикет
 * crm-pipedrive-sync/03), и собственная ссылка записи должна остаться первой, а не ссылка
 * записи, которую Pipedrive удалил при объединении. `clock_timestamp()`, а не `now()`: и
 * собственная ссылка, созданная в той же транзакции (`now()` — её начало), остаётся раньше.
 */
export async function relink(
  trx: Transaction<Database>,
  entityType: PipedriveEntityType,
  entityId: string,
  pipedriveId: PipedriveId,
): Promise<string | null> {
  const externalId = String(pipedriveId)
  const previous = await pipedriveLinks(trx, entityType)
    .select(['id', 'entity_id'])
    .where('external_id', '=', externalId)
    .forUpdate()
    .executeTakeFirst()
  if (!previous) {
    await link(trx, entityType, entityId, externalId)
    return null
  }
  if (previous.entity_id !== entityId) {
    await trx
      .updateTable('external_link')
      .set({
        entity_id: entityId,
        created_at: sql`clock_timestamp()`,
        updated_at: sql`clock_timestamp()`,
      })
      .where('id', '=', previous.id)
      .execute()
  }
  return previous.entity_id
}

/** Все ссылки типа `entityType` в текущем проекте: id Pipedrive → id записи CRM (для сверки). */
export async function linkedIds(
  trx: Transaction<Database>,
  entityType: PipedriveEntityType,
): Promise<Map<string, string>> {
  const rows = await pipedriveLinks(trx, entityType).select(['external_id', 'entity_id']).execute()
  return new Map(rows.map((r) => [r.external_id, r.entity_id]))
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
  /**
   * Версия записи Pipedrive (`update_time`; тикет 16, миграция 0060). У открытия — версия, которая
   * подняла проблему (хранится самая новая); у закрытия — закрываются только проблемы без версии
   * или не новее её. Не задана — закрывается любая (удаление, объединение).
   */
  version?: Date | null
}

export interface PipedriveIssue extends PipedriveIssueKey {
  /** Проблема мешает записать сущность. */
  blocking: boolean
}

/** `fn` в проекте `projectId`: `db` — уже его транзакция записи — в ней, иначе — своей. */
function inProject<T>(
  db: Kysely<Database>,
  projectId: string,
  fn: (trx: Transaction<Database>) => Promise<T>,
): Promise<T> {
  return db.isTransaction ? fn(db as Transaction<Database>) : withProject(db, projectId, fn)
}

/**
 * Открывает проблему или, если такая уже открыта, обновляет её `last_seen_at` и `blocking`.
 * `db` — не транзакция: своя транзакция, проблема остаётся, даже если запись сущности откатилась.
 * `db` — транзакция записи того же проекта (flushIssues, issues.ts): проблема — вместе с записью.
 */
export async function raiseIssue(db: Kysely<Database>, issue: PipedriveIssue): Promise<void> {
  const pipedriveId = String(issue.pipedriveId)
  const { projectId } = issue
  const version = issue.version ?? null
  if (projectId === null) {
    await sql`
      select pipedrive_account_issue_raise(${issue.entity}, ${pipedriveId}, ${issue.code},
        ${issue.blocking}, ${version}::timestamptz)
    `.execute(db)
    return
  }
  await inProject(db, projectId, (trx) =>
    trx
      .insertInto('pipedrive_issue')
      .values({
        project_id: projectId,
        entity: issue.entity,
        pipedrive_id: pipedriveId,
        code: issue.code,
        blocking: issue.blocking,
        source_time: version,
      })
      .onConflict((oc) =>
        oc
          .columns(['entity', 'pipedrive_id', 'code', 'project_id'])
          .where('resolved_at', 'is', null)
          .doUpdateSet({
            last_seen_at: sql`now()`,
            blocking: issue.blocking,
            // Самая новая версия: опоздавшая старая её не понижает (greatest пропускает null).
            source_time: sql`greatest(pipedrive_issue.source_time, excluded.source_time)`,
          }),
      )
      .execute(),
  )
}

/**
 * Закрывает открытую проблему (`resolved_at`); с версией `key.version` — только проблему без
 * версии или не новее её. Возвращает число закрытых строк (0 или 1). `db` — как у raiseIssue.
 */
export async function resolveIssue(db: Kysely<Database>, key: PipedriveIssueKey): Promise<number> {
  const pipedriveId = String(key.pipedriveId)
  const { projectId } = key
  const version = key.version ?? null
  if (projectId === null) {
    const { rows } = await sql<{ resolved: number }>`
      select pipedrive_account_issue_resolve(${key.entity}, ${pipedriveId}, ${key.code},
        ${version}::timestamptz) as resolved
    `.execute(db)
    return rows[0]?.resolved ?? 0
  }
  const result = await inProject(db, projectId, (trx) =>
    trx
      .updateTable('pipedrive_issue')
      .set({ resolved_at: sql`now()` })
      .where('project_id', '=', projectId)
      .where('entity', '=', key.entity)
      .where('pipedrive_id', '=', pipedriveId)
      .where('code', '=', key.code)
      .where('resolved_at', 'is', null)
      .where(notNewerThan(version))
      .executeTakeFirst(),
  )
  return Number(result.numUpdatedRows)
}

/**
 * Отбор проблем, которые версия `version` может закрыть: без версии или не новее её. Для
 * закрытия проблем пачкой внутри транзакции записи (deals.ts).
 */
export function notNewerThan(version: Date | null) {
  return (eb: ExpressionBuilder<Database, 'pipedrive_issue'>) =>
    version === null
      ? eb.lit(true)
      : eb.or([eb('source_time', 'is', null), eb('source_time', '<=', version)])
}
