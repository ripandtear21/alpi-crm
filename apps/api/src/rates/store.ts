import type { Database } from '@alpi/db'
import type { Kysely } from 'kysely'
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
  void db
  void rates
  throw new Error('not implemented')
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
  void db
  void currency
  void date
  throw new Error('not implemented')
}
