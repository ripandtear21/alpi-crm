import type { IsoDate } from './dates.ts'

// Загрузка официального курса НБУ (тикет crm-rates/01; .scratch/crm-rates/spec.md, «Модель»).
// Адрес постоянный и не берётся из запроса или настроек — подменить его нельзя. Ответ НБУ —
// массив `[{ r030, txt, rate, cc, exchangedate: 'ДД.ММ.РРРР' }]`; пустой массив — курса на дату
// нет, это не ошибка. Ошибка HTTP, таймаут и непонятный ответ — ошибка (задача повторится).
// В тексте ошибки — валюта, дата и код ответа, без тела ответа.

/** Валюты, курсы которых загружаются: других у сделок нет, UAH — всегда 1. */
export const RATE_CURRENCIES = ['EUR', 'USD'] as const
export type RateCurrency = (typeof RATE_CURRENCIES)[number]

export const NBU_EXCHANGE_URL = 'https://bank.gov.ua/NBUStatService/v1/statdirectory/exchange'

/** Сколько ждать ответа НБУ на один запрос, мс. */
export const NBU_TIMEOUT_MS = 10_000

/** Курс одной валюты на дату: гривен за единицу, как публикует НБУ. */
export interface NbuRate {
  currency: RateCurrency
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
 * Курсы EUR и USD на дату `date`. Валюта, на которую НБУ ответил пустым массивом, в результат не
 * попадает. Ошибка HTTP, таймаут или непонятный ответ — исключение.
 */
export async function fetchNbuRates(
  date: IsoDate,
  options: FetchNbuRatesOptions,
): Promise<NbuRate[]> {
  void date
  void options
  throw new Error('not implemented')
}
