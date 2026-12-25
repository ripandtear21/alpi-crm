import { type Database, withProject } from '@alpi/db'
import type { CurrencyCode } from '@alpi/shared'
import { type Kysely, sql } from 'kysely'
import { addDays, type IsoDate } from './dates.ts'
import {
  type FetchNbuRatesOptions,
  fetchLatestRate,
  fetchNbuRates,
  NbuError,
  type NbuRate,
  NbuUnreachableError,
  RATE_CURRENCIES,
} from './nbu.ts'
import { saveRates } from './store.ts'

// Догрузка курсов НБУ фоновой задачей rates-nbu (тикет crm-rates/01; apps/api/src/jobs/jobs.ts).
//
// EUR и USD — всегда и первыми. Окно — от даты после последней строки 'nbu' (по той валюте, что
// отстаёт) или от 30 дней назад, если строк 'nbu' нет, до завтра включительно: НБУ устанавливает курс
// на следующий рабочий день во второй половине дня. Строки 'seed' в окне перезаписываются. Сбой НБУ —
// исключение: задача падает, pg-boss её повторяет, сохранённые до сбоя даты остаются.
//
// Остальные валюты — из списков всех проектов, вместе с архивными: старые сделки в них считаются в
// итогах (тикет crm-build/40). Итоги берут последний курс, поэтому истории за 30 дней им не нужно —
// только он, а после пропуска и предыдущий (saveLatestRate). Первыми — валюты, чей курс уже был: коды,
// которых НБУ не публикует, срок задачи у них не отнимут. НБУ ответил отказом по одной валюте —
// остальные загружаются, и задача падает в конце; не ответил вовсе — следующие валюты ждали бы так же,
// и задача падает сразу.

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

export async function loadNbuRates(
  db: Kysely<Database>,
  { today, ...request }: LoadNbuRatesOptions,
): Promise<void> {
  const last = await db
    .selectFrom('exchange_rate')
    .select(['currency', sql<string>`to_char(max(rate_date), 'YYYY-MM-DD')`.as('day')])
    .where('source', '=', 'nbu')
    .groupBy('currency')
    .execute()
  const lastByCurrency = new Map(last.map((r) => [r.currency, r.day]))
  const tomorrow = addDays(today, 1)

  const failures: NbuError[] = []
  /** Отказ по одной валюте запоминает; НБУ не отвечает или сбой базы — дальше идти незачем. */
  const attempt = async (load: () => Promise<void>) => {
    try {
      await load()
    } catch (error) {
      if (!(error instanceof NbuError) || error instanceof NbuUnreachableError) throw error
      failures.push(error)
    }
  }

  await attempt(async () => {
    const starts = RATE_CURRENCIES.map((currency) => {
      const day = lastByCurrency.get(currency)
      return day === undefined ? addDays(today, -NBU_BACKFILL_DAYS) : addDays(day, 1)
    }).sort()
    for (let date = starts[0] ?? tomorrow; date <= tomorrow; date = addDays(date, 1)) {
      // Каждая дата — сразу в базу: повтор после сбоя продолжит с первой несохранённой.
      await saveRates(db, await fetchNbuRates(date, request, RATE_CURRENCIES))
    }
  })

  const others = await otherCurrencies(db)
  const rated = others.filter((code) => lastByCurrency.has(code))
  const never = others.filter((code) => !lastByCurrency.has(code))
  for (const currency of [...rated, ...never]) {
    const after = lastByCurrency.get(currency)
    if (after !== undefined && after >= tomorrow) continue
    await attempt(async () => {
      const day = after === undefined ? today : tomorrow
      const latest = await fetchLatestRate(currency, day, request, after)
      if (latest !== null) await saveLatestRate(db, latest, request, after)
    })
  }

  // Первая ошибка: отказ по EUR или USD виден раньше остальных.
  if (failures.length > 0) throw failures[0]
}

/**
 * Последний курс валюты `latest` — и тот, что до него, если между `latest` и последним сохранённым
 * `after` есть пропуск (у новой валюты — всегда). Итог ищет курс на «сегодня» проекта: `latest` бывает
 * уже на завтра, а западнее Киева «сегодня» — ещё вчера. С одной строкой итог взял бы там курс до
 * пропуска или не нашёл бы никакого. Обе строки — разом: сбой между ними не оставит пропуск навсегда.
 */
export async function saveLatestRate(
  db: Kysely<Database>,
  latest: NbuRate,
  request: FetchNbuRatesOptions,
  after: IsoDate = '',
): Promise<void> {
  const day = addDays(latest.rateDate, -1)
  const earlier = day > after ? await fetchLatestRate(latest.currency, day, request, after) : null
  await saveRates(db, earlier ? [latest, earlier] : [latest])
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
