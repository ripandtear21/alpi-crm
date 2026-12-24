import {
  can,
  type DealProductSummary,
  type DealRegistrationField,
  dealRegistrationField,
} from '@alpi/shared'
import { type SqlBool, sql } from 'kysely'
import { contactScopePredicate } from '../contacts/scope.ts'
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
 * Последняя заявка сделок `dealIds` — тот же порядок, что в карточке (registrations.ts). Заявка, чей
 * контакт в корзине или вне охвата контактов читателя, не считается, как будто её нет: так же её
 * видят условия фильтра по этим полям (filters/compile.ts, inContactScope).
 */
export async function lastRegistrations(
  ctx: DealContext,
  dealIds: readonly string[],
  fields: readonly DealRegistrationField[],
): Promise<Map<string, DealLastRegistration>> {
  if (dealIds.length === 0 || !can(ctx.permissions, 'contacts', 'view')) return new Map()
  const rows = await ctx.db
    .selectFrom('registration as r')
    .distinctOn('r.deal_id')
    .select([
      'r.deal_id',
      'r.webinar',
      'r.utm_source as utmSource',
      'r.utm_medium as utmMedium',
      'r.utm_campaign as utmCampaign',
      'r.utm_content as utmContent',
      'r.utm_term as utmTerm',
    ])
    .where('r.deal_id', 'in', [...dealIds])
    .where((eb) =>
      eb.exists(
        eb
          .selectFrom('contact')
          .select('contact.id')
          .where(sql<SqlBool>`contact.id = r.contact_id`)
          .where('contact.deleted_at', 'is', null)
          .where((inner) =>
            contactScopePredicate(inner, ctx.permissions.scopes.contacts.read, ctx.viewer),
          ),
      ),
    )
    .orderBy('r.deal_id')
    .orderBy('r.created_at', 'desc')
    .orderBy('r.id', 'desc')
    .execute()
  return new Map(
    rows.map((row) => [
      row.deal_id ?? '',
      Object.fromEntries(fields.map((field) => [field, row[field]])),
    ]),
  )
}
