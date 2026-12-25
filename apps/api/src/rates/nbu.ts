import type { CurrencyCode } from '@alpi/shared'
import { addDays, type IsoDate } from './dates.ts'

// Загрузка официального курса НБУ (тикет crm-rates/01; .scratch/crm-rates/spec.md, «Модель»).
// Адрес постоянный и не берётся из запроса или настроек — подменить его нельзя. Ответ НБУ —
// массив `[{ r030, txt, rate, cc, exchangedate: 'ДД.ММ.РРРР' }]`; пустой массив — курса на дату
// нет, это не ошибка. Ошибка HTTP, таймаут и непонятный ответ — ошибка (задача повторится).
// В тексте ошибки — валюта, дата и код ответа, без тела ответа.

/** Валюты, чей курс загружается всегда. Остальные — из списков проектов (load.ts); UAH — всегда 1. */
export const RATE_CURRENCIES = ['EUR', 'USD'] as const
export type RateCurrency = (typeof RATE_CURRENCIES)[number]

export const NBU_EXCHANGE_URL = 'https://bank.gov.ua/NBUStatService/v1/statdirectory/exchange'

/** Сколько ждать ответа НБУ на один запрос, мс. */
export const NBU_TIMEOUT_MS = 10_000

/** Курс одной валюты на дату: гривен за единицу, как публикует НБУ. */
export interface NbuRate {
  currency: CurrencyCode
  /** Дата курса из ответа (`exchangedate`). */
  rateDate: IsoDate
  rate: number
}

export interface FetchNbuRatesOptions {
  /** Подменяется в тестах; сеть в тестах не ходит. */
  fetch: typeof fetch
  /** Таймаут запроса, мс; по умолчанию NBU_TIMEOUT_MS. */
  timeoutMs?: number
  /** Сигнал задачи pg-boss: обрывает запрос при остановке. */
  signal?: AbortSignal
}

/**
 * Курсы валют `currencies` на дату `date`. Валюта, на которую НБУ ответил пустым массивом, в результат
 * не попадает. Ошибка HTTP, таймаут или непонятный ответ — исключение.
 */
export async function fetchNbuRates(
  date: IsoDate,
  options: FetchNbuRatesOptions,
  currencies: readonly CurrencyCode[],
): Promise<NbuRate[]> {
  const rates: NbuRate[] = []
  for (const currency of currencies) {
    const rate = await fetchRate(currency, date, options)
    if (rate !== null) rates.push(rate)
  }
  return rates
}

/** За сколько дней до названного искать последний курс: выходные и праздники с запасом. */
export const LATEST_RATE_DAYS = 10

/**
 * Последний курс `currency` на `day` или раньше, не старше LATEST_RATE_DAYS дней и позже `after` —
 * курса, который уже есть; null — такого нет. На сам `day` курса нет (выходной) — прежние дни
 * спрашиваются разом. Любая ошибка НБУ — исключение: «курса нет» можно сказать, только когда НБУ
 * ответил по каждому дню.
 */
export async function fetchLatestRate(
  currency: CurrencyCode,
  day: IsoDate,
  options: FetchNbuRatesOptions,
  after: IsoDate = '',
): Promise<NbuRate | null> {
  const current = await fetchRate(currency, day, options)
  if (current !== null) return current
  const days = Array.from({ length: LATEST_RATE_DAYS }, (_, index) => addDays(day, -index - 1))
  const earlier = await Promise.all(
    days.filter((date) => date > after).map((date) => fetchRate(currency, date, options)),
  )
  return earlier.find((rate) => rate !== null) ?? null
}

/** Курс одной валюты на дату; null — НБУ ответил пустым массивом. */
async function fetchRate(
  currency: CurrencyCode,
  date: IsoDate,
  options: FetchNbuRatesOptions,
): Promise<NbuRate | null> {
  const what = `курс ${currency} на ${date}`
  const timeoutMs = options.timeoutMs ?? NBU_TIMEOUT_MS
  // Таймер setTimeout, а не AbortSignal.timeout: его подменяют поддельные часы теста.
  const timeout = new AbortController()
  const timer = setTimeout(() => timeout.abort(), timeoutMs)
  const signal = options.signal ? AbortSignal.any([options.signal, timeout.signal]) : timeout.signal
  const url = `${NBU_EXCHANGE_URL}?valcode=${currency}&date=${date.replaceAll('-', '')}&json`
  let body: unknown
  try {
    const res = await options.fetch(url, { signal, headers: { accept: 'application/json' } })
    if (!res.ok) {
      await res.body?.cancel()
      throw new NbuError(`НБУ ответил ${res.status} на запрос: ${what}`)
    }
    body = await res.json()
  } catch (error) {
    if (error instanceof NbuError) throw error
    if (timeout.signal.aborted) {
      const seconds = timeoutMs / 1000
      throw new NbuUnreachableError(`НБУ не ответил за ${seconds} с: ${what}`, { cause: error })
    }
    if (error instanceof SyntaxError) throw new NbuError(`НБУ прислал не JSON: ${what}`)
    // Сбой сети или остановка задачи: текст ошибки fetch данных ответа не несёт.
    throw new NbuUnreachableError(`НБУ недоступен: ${what}`, { cause: error })
  } finally {
    clearTimeout(timer)
  }
  return parseRate(body, currency, what)
}

/** Ошибка загрузки курса: валюта, дата и код ответа, без тела ответа. */
export class NbuError extends Error {
  override name = 'NbuError'
}

/** НБУ не ответил вовсе: таймаут, сбой сети, остановка задачи. Следующий запрос ждал бы так же. */
export class NbuUnreachableError extends NbuError {}

const NBU_DATE = /^(\d{2})\.(\d{2})\.(\d{4})$/

/** Разбор `[{ rate, cc, exchangedate }]`; пустой массив — null. */
function parseRate(body: unknown, currency: CurrencyCode, what: string): NbuRate | null {
  if (!Array.isArray(body) || body.length > 1) {
    throw new NbuError(`НБУ прислал непонятный ответ: ${what}`)
  }
  const [row] = body as unknown[]
  if (row === undefined) return null
  const { rate, cc, exchangedate } = (row ?? {}) as Record<string, unknown>
  const day = typeof exchangedate === 'string' ? NBU_DATE.exec(exchangedate) : null
  if (typeof rate !== 'number' || !Number.isFinite(rate) || rate <= 0 || cc !== currency || !day) {
    throw new NbuError(`НБУ прислал непонятный курс: ${what}`)
  }
  return { currency, rateDate: `${day[3]}-${day[2]}-${day[1]}`, rate }
}
