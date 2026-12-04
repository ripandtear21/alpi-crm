// Отчёт переноса фильтров Pipedrive (тикет crm-filters/09) в Markdown: числа, причины и таблица
// «id Pipedrive → id CRM» для `filter_id` в сценариях n8n. Без email и имён: пользователь — id
// CRM. JSON отчёта — сам ImportReport.

import type { ImportReport } from './import.ts'

/** Текст отчёта Markdown. */
export function renderReport(_report: ImportReport): string {
  throw new Error('not implemented')
}
