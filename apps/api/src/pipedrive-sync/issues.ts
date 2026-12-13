import type { Database } from '@alpi/db'
import type { Kysely } from 'kysely'
import { type PipedriveIssue, type PipedriveIssueKey, raiseIssue, resolveIssue } from './links.ts'

// Проблемы прохода записи копии (тикет crm-pipedrive-sync/29): запись копии в транзакции
// проекта собирает, какие проблемы открыть и какие закрыть, а открываются и закрываются они уже
// после транзакции, своими транзакциями (links.ts): проблема остаётся, даже если запись
// откатилась. Общее у всех сущностей записи (организации и контакты — тикет 09, сделки — 11).

/** Проблема: связанной записи (организации контакта; контакта, этапа… сделки) ещё нет в проекте. */
export const PENDING_LINK = 'PENDING_LINK'

/**
 * Проблемы прохода записи: открыть и закрыть после транзакции. Проблемы о несопоставленных
 * полях (UNMAPPED_FIELD) вызывающий кладёт в `raise` сам (`unmappedFieldIssues`, fields.ts).
 */
export interface PendingIssues {
  raise: PipedriveIssue[]
  resolve: PipedriveIssueKey[]
}

export const newIssues = (): PendingIssues => ({ raise: [], resolve: [] })

/** Проблемы прохода записи — после транзакции записи: сначала закрываются, потом открываются. */
export async function flushIssues(db: Kysely<Database>, issues: PendingIssues): Promise<void> {
  for (const key of issues.resolve) await resolveIssue(db, key)
  for (const issue of issues.raise) await raiseIssue(db, issue)
}
