import {
  type DealProductSummary,
  type DealRegistrationField,
  dealRegistrationField,
} from '@alpi/shared'
import type { DealContext } from './store.ts'

// Колонки «Товари» и поля последней заявки в списке сделок (тикет crm-filters/43). Значения
// отдаются только для колонок из `columns=`, каждое — одним запросом на страницу.

/** Поля последней заявки сделки — только запрошенные; пустое — null. */
export type DealLastRegistration = Partial<Record<DealRegistrationField, string | null>>

/** Поля заявки, которые просят колонки `columns`. */
export const registrationFieldsOf = (columns: readonly string[]): DealRegistrationField[] =>
  columns.flatMap((column) => dealRegistrationField(column) ?? [])

/** Товары сделок `dealIds`: названия по порядку строк без повторов и число строк. */
export async function dealProductSummaries(
  { db }: Pick<DealContext, 'db'>,
  dealIds: readonly string[],
): Promise<Map<string, DealProductSummary>> {
  const byDeal = new Map<string, DealProductSummary>()
  if (dealIds.length === 0) return byDeal
  const rows = await db
    .selectFrom('deal_product as l')
    .innerJoin('product as p', 'p.id', 'l.product_id')
    .select(['l.deal_id', 'p.name'])
    .where('l.deal_id', 'in', [...dealIds])
    .orderBy('l.created_at')
    .orderBy('l.id')
    .execute()
  for (const { deal_id, name } of rows) {
    const summary = byDeal.get(deal_id) ?? { names: [], lines: 0 }
    summary.lines += 1
    if (!summary.names.includes(name)) summary.names.push(name)
    byDeal.set(deal_id, summary)
  }
  return byDeal
}

/**
 * Последняя заявка сделок `dealIds` — тот же порядок, что в карточке. Вебинар и метки видит каждый,
 * кто видит сделку, как в карточке: охват контакта на них не влияет (ADR 0007, тикет
 * crm-filters/43).
 */
export async function lastRegistrations(
  { db }: Pick<DealContext, 'db'>,
  dealIds: readonly string[],
  fields: readonly DealRegistrationField[],
): Promise<Map<string, DealLastRegistration>> {
  if (dealIds.length === 0) return new Map()
  const rows = await db
    .selectFrom('registration')
    .distinctOn('deal_id')
    .select([
      'deal_id',
      'webinar',
      'utm_source as utmSource',
      'utm_medium as utmMedium',
      'utm_campaign as utmCampaign',
      'utm_content as utmContent',
      'utm_term as utmTerm',
    ])
    .where('deal_id', 'in', [...dealIds])
    .orderBy('deal_id')
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .execute()
  return new Map(
    rows.map((row) => [
      row.deal_id ?? '',
      Object.fromEntries(fields.map((field) => [field, row[field]])),
    ]),
  )
}
