import { type Database, withProject } from '@alpi/db'
import type { CurrencyCode } from '@alpi/shared'
import { type Kysely, sql } from 'kysely'
import { addDays, type IsoDate } from './dates.ts'
import { type FetchNbuRatesOptions, fetchNbuRates, RATE_CURRENCIES } from './nbu.ts'
import { saveRates } from './store.ts'

// Догрузка курсов НБУ фоновой задачей rates-nbu (тикет crm-rates/01; apps/api/src/jobs/jobs.ts).
//
// EUR и USD — всегда и первыми. Окно — от даты после последней строки 'nbu' (по той валюте, что
// отстаёт) или от 30 дней назад, если строк 'nbu' нет, до завтра включительно: НБУ устанавливает курс
// на следующий рабочий день во второй половине дня. Строки 'seed' в окне перезаписываются. Сбой НБУ —
// исключение: задача падает, pg-boss её повторяет, сохранённые до сбоя даты остаются.
//
// Остальные валюты — из списков всех проектов, вместе с архивными: старые сделки в них считаются в
// итогах (тикет crm-build/40). У каждой своё окно, но не раньше 30 дней назад: валюта, которую НБУ не
// публикует, не сдвигает окно других. Сбой одной валюты не мешает остальным — ошибка бросается, когда
// все валюты пройдены.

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
  /** Запрошенные даты EUR и USD по порядку; пусто — всё уже загружено. */
  dates: IsoDate[]
  /** Сохранено строк (новых и заменённых) всех валют. */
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
  const backfill = addDays(options.today, -NBU_BACKFILL_DAYS)
  const request: FetchNbuRatesOptions = {
    fetch: options.fetch,
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  }
  const to = addDays(options.today, 1)

  const dates: IsoDate[] = []
  let saved = 0
  const errors: unknown[] = []
  /** Загружает `currencies` с даты `from` до завтра; ошибку запоминает и отдаёт управление дальше. */
  const load = async (
    currencies: readonly CurrencyCode[],
    from: IsoDate,
    onDate?: (date: IsoDate) => void,
  ) => {
    try {
      for (let date = from; date <= to; date = addDays(date, 1)) {
        const rates = await fetchNbuRates(date, request, currencies)
        // Каждая дата — сразу в базу: повтор после сбоя продолжит с первой несохранённой.
        await saveRates(db, rates)
        onDate?.(date)
        saved += rates.length
      }
    } catch (error) {
      errors.push(error)
    }
  }

  const starts = RATE_CURRENCIES.map((currency) => {
    const day = lastByCurrency.get(currency)
    return day === undefined ? backfill : addDays(day, 1)
  }).sort()
  await load(RATE_CURRENCIES, starts[0] ?? to, (date) => dates.push(date))

  for (const currency of await otherCurrencies(db)) {
    // Задачу остановили: дальше каждый запрос оборвётся сразу.
    if (options.signal?.aborted) break
    const day = lastByCurrency.get(currency)
    const next = day === undefined ? backfill : addDays(day, 1)
    await load([currency], next < backfill ? backfill : next)
  }

  // Первая ошибка: сбой EUR или USD виден раньше сбоя остальных.
  if (errors.length > 0) throw errors[0]
  return { dates, saved }
}

/** Валюты из списков всех проектов, кроме EUR, USD и UAH, без повторов, по алфавиту. */
async function otherCurrencies(db: Kysely<Database>): Promise<CurrencyCode[]> {
  const known = new Set<CurrencyCode>([...RATE_CURRENCIES, 'UAH'])
  const found = new Set<CurrencyCode>()
  // RLS показывает список только своего проекта — читаем их по одному, как остальные задачи.
  const projects = await db.selectFrom('project').select('id').orderBy('id').execute()
  for (const { id } of projects) {
    const rows = await withProject(db, id, (trx) =>
      trx.selectFrom('project_currency').select('code').execute(),
    )
    for (const { code } of rows) if (!known.has(code)) found.add(code)
  }
  return [...found].sort()
}
