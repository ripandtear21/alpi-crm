import type { Database } from '@alpi/db'
import type { Kysely } from 'kysely'
import { addDays, type IsoDate } from '../rates/dates.ts'
import { RATE_CURRENCIES, type RateCurrency } from '../rates/nbu.ts'

// Выдуманные курсы EUR и USD для pnpm seed (тикет crm-rates/03; .scratch/crm-rates/spec.md,
// «Модель»): итоги канбана и списка в гривнах работают на стенде без загрузки из НБУ. В сеть
// seed не ходит.
//
// - Даты — последние SEED_RATE_DAYS календарных дней по «сегодня» Киева, без субботы и
//   воскресенья: на стенде выходные получают курс пятницы по правилу «последний курс не позже
//   даты» (rates/store.ts, ratesOn).
// - Строки пишутся с `source = 'seed'` и только на даты и валюты, где курса ещё нет: строки
//   'nbu' (и уже записанные строки seed) не меняются. Настоящая загрузка (rates/load.ts)
//   строки seed перезаписывает.
// - `pnpm seed --reset` удаляет только строки `source = 'seed'`.

/** За сколько календарных дней до «сегодня» включительно seed пишет курсы. */
export const SEED_RATE_DAYS = 30

/** Выдуманный курс одной валюты на дату: гривен за единицу. */
export interface SeedRate {
  rateDate: IsoDate
  currency: RateCurrency
  rate: number
}

/** Базовый курс seed и размах колебаний по дням, гривен за единицу. */
const SEED_BASE: Record<RateCurrency, { base: number; spread: number; step: number }> = {
  EUR: { base: 48, spread: 15_000, step: 7_919 },
  USD: { base: 41, spread: 9_000, step: 4_729 },
}

/**
 * Выдуманный курс `currency` на `date`: base + (номер дня × step mod spread) / 10 000 — четыре
 * знака, как у НБУ. Зависит только от даты: повторный seed через день не меняет старые даты.
 */
function seedRate(currency: RateCurrency, date: IsoDate): number {
  const { base, spread, step } = SEED_BASE[currency]
  const day = Date.parse(`${date}T00:00:00Z`) / 86_400_000
  // Целое в десятитысячных, деление одно: без хвоста двоичной дроби (48.598, не 48.598000…01).
  return (base * 10_000 + ((day * step) % spread)) / 10_000
}

/** Суббота или воскресенье (полночь UTC: день недели календарной даты). */
function isWeekend(date: IsoDate): boolean {
  const day = new Date(`${date}T00:00:00Z`).getUTCDay()
  return day === 0 || day === 6
}

/**
 * Курсы seed на будние дни последних SEED_RATE_DAYS дней до `today` включительно — для EUR и
 * USD. Детерминированы: та же дата — тот же курс; соседние будни — разные курсы.
 */
export function planSeedRates(today: IsoDate): SeedRate[] {
  const rates: SeedRate[] = []
  for (let back = SEED_RATE_DAYS - 1; back >= 0; back--) {
    const rateDate = addDays(today, -back)
    if (isWeekend(rateDate)) continue
    for (const currency of RATE_CURRENCIES) {
      rates.push({ rateDate, currency, rate: seedRate(currency, rateDate) })
    }
  }
  return rates
}

/**
 * Записывает курсы `rates` с `source = 'seed'` там, где строки на ту же дату и валюту ещё нет.
 * Возвращает число новых строк.
 */
export async function writeSeedRates(
  db: Kysely<Database>,
  rates: readonly SeedRate[],
): Promise<number> {
  if (rates.length === 0) return 0
  const inserted = await db
    .insertInto('exchange_rate')
    .values(
      rates.map((r) => ({
        rate_date: r.rateDate,
        currency: r.currency,
        rate: r.rate,
        source: 'seed' as const,
      })),
    )
    .onConflict((oc) => oc.columns(['rate_date', 'currency']).doNothing())
    .returning('currency')
    .execute()
  return inserted.length
}

/** Удаляет все строки `source = 'seed'`; строки 'nbu' остаются. Возвращает число удалённых. */
export async function resetSeedRates(db: Kysely<Database>): Promise<number> {
  const result = await db
    .deleteFrom('exchange_rate')
    .where('source', '=', 'seed')
    .executeTakeFirst()
  return Number(result.numDeletedRows)
}
