import type { Database } from '@alpi/db'
import { type Kysely, sql } from 'kysely'
import type { IsoDate } from './dates.ts'
import type { NbuRate, RateCurrency } from './nbu.ts'

// Курсы НБУ в базе (exchange_rate, миграция 0035; тикет crm-rates/01). Таблица общая для
// проектов, без RLS: функции ходят ролью приложения без withProject.

/** Валюта, курс которой можно спросить: UAH — всегда 1. */
export type RateQueryCurrency = RateCurrency | 'UAH'

/** Курс на дату: гривен за единицу и дата строки, по которой он взят. */
export interface RateOnDate {
  rate: number
  rateDate: IsoDate
}

/**
 * Сохраняет курсы НБУ: новая строка или замена существующей на ту же дату и валюту с
 * `source = 'nbu'` (НБУ может уточнить курс; выдуманная строка seed заменяется настоящей).
 */
export async function saveRates(db: Kysely<Database>, rates: readonly NbuRate[]): Promise<void> {
  if (rates.length === 0) return
  await db
    .insertInto('exchange_rate')
    .values(
      rates.map((r) => ({
        rate_date: r.rateDate,
        currency: r.currency,
        rate: r.rate,
        source: 'nbu' as const,
      })),
    )
    .onConflict((oc) =>
      oc.columns(['rate_date', 'currency']).doUpdateSet({
        rate: (eb) => eb.ref('excluded.rate'),
        source: 'nbu',
        fetched_at: sql<Date>`now()`,
      }),
    )
    .execute()
}

/**
 * Курс `currency` на дату `date`: строка с наибольшим `rate_date <= date` (выходные и праздники
 * получают последний рабочий курс). UAH — 1 на саму дату. Ни одной строки — null. Дату
 * «сегодня» передаёт вызывающий (todayIn).
 */
export async function rateOn(
  db: Kysely<Database>,
  currency: RateQueryCurrency,
  date: IsoDate,
): Promise<RateOnDate | null> {
  if (currency === 'UAH') return { rate: 1, rateDate: date }
  const row = await db
    .selectFrom('exchange_rate')
    .select([sql<string>`to_char(rate_date, 'YYYY-MM-DD')`.as('day'), 'rate'])
    .where('currency', '=', currency)
    .where('rate_date', '<=', date)
    .orderBy('rate_date', 'desc')
    .limit(1)
    .executeTakeFirst()
  return row ? { rate: Number(row.rate), rateDate: row.day } : null
}
