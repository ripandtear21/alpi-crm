import type { Database } from '@alpi/db'
import type { CurrencyCode } from '@alpi/shared'
import { type Kysely, sql } from 'kysely'
import type { IsoDate } from './dates.ts'
import type { NbuRate } from './nbu.ts'

// Курсы НБУ в базе (exchange_rate, миграции 0035 и 0098; тикет crm-rates/01). Таблица общая для
// проектов, без RLS: функции ходят ролью приложения без withProject.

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
 * Курсы `currencies` на дату `date` одним запросом: у каждой — строка с наибольшим
 * `rate_date <= date` (выходные и праздники получают последний рабочий курс). UAH — 1 на саму дату.
 * Валюты без единой строки в ответе нет. Дату «сегодня» передаёт вызывающий (todayIn).
 */
export async function ratesOn(
  db: Kysely<Database>,
  currencies: readonly CurrencyCode[],
  date: IsoDate,
): Promise<Map<CurrencyCode, RateOnDate>> {
  const { rows } = await sql<{ currency: string; day: string; rate: string }>`
    select c.currency, to_char(r.rate_date, 'YYYY-MM-DD') as day, r.rate
    from unnest(${[...new Set(currencies)]}::text[]) as c(currency)
    cross join lateral (
      select e.rate_date, e.rate from exchange_rate e
      where e.currency = c.currency and e.rate_date <= ${date}::date
      order by e.rate_date desc
      limit 1
    ) r
  `.execute(db)
  const rates = new Map(rows.map((r) => [r.currency, { rate: Number(r.rate), rateDate: r.day }]))
  if (currencies.includes('UAH')) rates.set('UAH', { rate: 1, rateDate: date })
  return rates
}
