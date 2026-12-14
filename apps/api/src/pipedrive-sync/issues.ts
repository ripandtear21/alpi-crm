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
 * Проблемы меток сделки (тикет 24, labels.ts): у сделки в Pipedrive больше 20 меток; метки нет в
 * справочнике проекта. Здесь, а не в labels.ts: сделка (deals.ts) закрывает их вместе со своими,
 * когда копия ушла в корзину, слита или записана.
 */
export const DEAL_LABEL_LIMIT = 'DEAL_LABEL_LIMIT'
export const PENDING_LABEL = 'PENDING_LABEL'

/**
 * Проблемы прохода записи: открыть и закрыть после транзакции. Проблемы о несопоставленных
 * полях (UNMAPPED_FIELD) вызывающий кладёт в `raise` сам (`unmappedFieldIssues`, fields.ts).
 */
export interface PendingIssues {
  raise: PipedriveIssue[]
  resolve: PipedriveIssueKey[]
  /**
   * Версия записи Pipedrive прохода (`update_time`; тикет 16): проблемы без своей `version`
   * открываются и закрываются с ней — старая версия не закрывает проблему более новой.
   */
  version?: Date | null
}

export const newIssues = (version: Date | null = null): PendingIssues => ({
  raise: [],
  resolve: [],
  version,
})

/** Проблемы прохода записи — после транзакции записи: сначала закрываются, потом открываются. */
export async function flushIssues(db: Kysely<Database>, issues: PendingIssues): Promise<void> {
  const version = issues.version ?? null
  for (const key of issues.resolve) await resolveIssue(db, { version, ...key })
  for (const issue of issues.raise) await raiseIssue(db, { version, ...issue })
}
