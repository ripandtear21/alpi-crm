import type { Database } from '@alpi/db'
import type { AddedCurrency, CurrencyCode, CurrencyRateState } from '@alpi/shared'
import { createMiddleware } from 'hono/factory'
import type { Kysely } from 'kysely'
import { NBU_TIMEZONE, todayIn } from '../rates/dates.ts'
import { saveLatestRate } from '../rates/load.ts'
import { fetchLatestRate, RATE_CURRENCIES } from '../rates/nbu.ts'

// Есть ли у НБУ курс добавленной валюты (тикет crm-build/40): ответ `POST /v1/currencies` получает поле
// `rate`, экран по нему предупреждает.
//
// - НБУ спрашивают после фиксации: слой стоит перед projectContext, и его транзакция — вместе с
//   подключением и блокировкой списка валют — уже закрыта. Валюта добавлена, что бы НБУ ни ответил.
// - На всю проверку — RATE_CHECK_TIMEOUT_MS: человек ждёт ответа. Не успели — «НБУ не ответил».
// - НБУ спрашивают всегда, даже если курс в базе есть: курсы общие для проектов, и по скорости или
//   ответу было бы видно, что валютой пользуется кто-то ещё.
// - Найденный курс сохраняется, чтобы итоги посчитались сразу, а не после ближайшей загрузки
//   (rates/load.ts), — вместе с предыдущим (saveLatestRate). EUR и USD загружает только она.

/** Сколько ждать НБУ при добавлении валюты, на все запросы вместе, мс. */
export const RATE_CHECK_TIMEOUT_MS = 5_000

export interface RateCheckDeps {
  /** Подменяется в тестах; сеть в тестах не ходит. */
  fetch: typeof fetch
  /** По умолчанию RATE_CHECK_TIMEOUT_MS; меньше — только в тестах. */
  timeoutMs?: number
}

/** Без НБУ (приложение без фоновых задач и сети): курс каждой валюты неизвестен. */
export const NO_RATES: RateCheckDeps = {
  fetch: () => Promise.reject(new Error('НБУ не подключён')),
}

/** Спрашивает НБУ о курсе `currency` и сохраняет найденный. Ошибок не бросает. */
async function checkRate(
  db: Kysely<Database>,
  currency: CurrencyCode,
  { fetch, timeoutMs = RATE_CHECK_TIMEOUT_MS }: RateCheckDeps,
): Promise<CurrencyRateState> {
  if (currency === 'UAH') return 'published'
  const stop = new AbortController()
  const timer = setTimeout(() => stop.abort(), timeoutMs)
  try {
    const request = { fetch, signal: stop.signal }
    const rate = await fetchLatestRate(currency, todayIn(NBU_TIMEZONE), request)
    if (rate === null) return 'not_published'
    if (!RATE_CURRENCIES.some((known) => known === currency)) {
      // Не сохранился — курс загрузит ближайшая задача rates-nbu.
      await saveLatestRate(db, rate, request).catch((error: unknown) => {
        console.warn(`Курс ${currency} не сохранён при добавлении валюты`, error)
      })
    }
    return 'published'
  } catch (error) {
    // NbuError: валюта, дата и код ответа — данных проекта в ней нет.
    console.warn(error instanceof Error ? error.message : 'НБУ недоступен')
    return 'unavailable'
  } finally {
    clearTimeout(timer)
    // Одна дата не ответила — остальные запросы больше не нужны.
    stop.abort()
  }
}

/** Слой `/v1/currencies`: удачному добавлению дописывает `rate`; остальные ответы не трогает. */
export function currencyRateCheck(db: Kysely<Database>, deps: RateCheckDeps) {
  return createMiddleware(async (c, next) => {
    await next()
    if (c.req.method !== 'POST' || !c.res.ok) return
    const { status, headers } = c.res
    const added = (await c.res.json()) as Omit<AddedCurrency, 'rate'>
    const rate = await checkRate(db, added.currency.code, deps)
    // Без сброса Hono сложил бы заголовки прежнего ответа с новыми.
    c.res = undefined
    c.res = new Response(JSON.stringify({ ...added, rate } satisfies AddedCurrency), {
      status,
      headers,
    })
  })
}
