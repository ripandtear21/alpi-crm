import type { Database } from '@alpi/db'
import type { FieldEntity } from '@alpi/shared'
import type { Kysely } from 'kysely'
import { raiseUnmappedFields } from './fields.ts'
import { type PipedriveIssue, type PipedriveIssueKey, raiseIssue, resolveIssue } from './links.ts'

// Проблемы прохода записи копии (тикет crm-pipedrive-sync/29): запись копии в транзакции
// проекта собирает, какие проблемы открыть и какие закрыть, а открываются и закрываются они уже
// после транзакции, своими транзакциями (links.ts): проблема остаётся, даже если запись
// откатилась. Общее у организаций, контактов (тикет 09) и сделок (тикет 11).

/** Проблема: связанной записи (организации контакта; контакта, этапа… сделки) ещё нет в проекте. */
export const PENDING_LINK = 'PENDING_LINK'

/** Проблемы прохода записи: открыть и закрыть после транзакции. */
export interface PendingIssues {
  raise: PipedriveIssue[]
  resolve: PipedriveIssueKey[]
  /** Ключи полей Pipedrive для UNMAPPED_FIELD (mapCustomValues, fields.ts). */
  unmappedFields: string[]
}

export const newIssues = (): PendingIssues => ({ raise: [], resolve: [], unmappedFields: [] })

/**
 * Проблемы прохода записи сущности `entity` в проекте `projectId` — после транзакции записи:
 * сначала закрываются, потом открываются, потом UNMAPPED_FIELD.
 */
export async function flushIssues(
  db: Kysely<Database>,
  projectId: string,
  entity: FieldEntity,
  issues: PendingIssues,
): Promise<void> {
  for (const key of issues.resolve) await resolveIssue(db, key)
  for (const issue of issues.raise) await raiseIssue(db, issue)
  await raiseUnmappedFields(db, projectId, entity, issues.unmappedFields)
}
