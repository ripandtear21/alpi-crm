import type { Database } from '@alpi/db'
import { type Kysely, sql } from 'kysely'
import { addDays, type IsoDate } from './dates.ts'
import { fetchNbuRates, RATE_CURRENCIES } from './nbu.ts'
import { saveRates } from './store.ts'

// Догрузка курсов НБУ фоновой задачей rates-nbu (тикет crm-rates/01; apps/api/src/jobs/jobs.ts).
// Окно — от даты после последней строки 'nbu' (по той валюте, что отстаёт) или от 30 дней назад,
// если строк 'nbu' нет, до завтра включительно: НБУ устанавливает курс на следующий рабочий день
// во второй половине дня. Строки 'seed' в окне перезаписываются. Сбой НБУ — исключение: задача
// падает, pg-boss её повторяет, сохранённые до сбоя даты остаются.

/** Сколько дней назад начинать, если строк 'nbu' ещё нет. */
export const NBU_BACKFILL_DAYS = 30

export interface LoadNbuRatesOptions {
  /** Подменяется в тестах; сеть в тестах не ходит. */
  fetch: typeof fetch
  /** «Сегодня» по Киеву (todayIn): часы не читаются внутри. */
  today: IsoDate
  /** Таймаут одного запроса, мс; по умолчанию — как у fetchNbuRates. */
  timeoutMs?: number
  /** Сигнал задачи pg-boss. */
  signal?: AbortSignal
}

export interface LoadNbuRatesResult {
  /** Запрошенные даты по порядку; пусто — всё уже загружено. */
  dates: IsoDate[]
  /** Сохранено строк (новых и заменённых). */
  saved: number
}

export async function loadNbuRates(
  db: Kysely<Database>,
  options: LoadNbuRatesOptions,
): Promise<LoadNbuRatesResult> {
  const last = await db
    .selectFrom('exchange_rate')
    .select(['currency', sql<string>`to_char(max(rate_date), 'YYYY-MM-DD')`.as('day')])
    .where('source', '=', 'nbu')
    .groupBy('currency')
    .execute()
  const lastByCurrency = new Map(last.map((r) => [r.currency, r.day]))
  const starts = RATE_CURRENCIES.map((currency) => {
    const day = lastByCurrency.get(currency)
    return day === undefined ? addDays(options.today, -NBU_BACKFILL_DAYS) : addDays(day, 1)
  }).sort()
  const to = addDays(options.today, 1)

  const dates: IsoDate[] = []
  let saved = 0
  for (let date = starts[0] ?? to; date <= to; date = addDays(date, 1)) {
    const rates = await fetchNbuRates(date, {
      fetch: options.fetch,
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    })
    // Каждая дата — сразу в базу: повтор после сбоя продолжит с первой несохранённой.
    await saveRates(db, rates)
    dates.push(date)
    saved += rates.length
  }
  return { dates, saved }
}
