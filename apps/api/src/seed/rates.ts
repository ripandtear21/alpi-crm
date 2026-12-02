import type { Database } from '@alpi/db'
import type { Kysely } from 'kysely'
import type { IsoDate } from '../rates/dates.ts'
import type { RateCurrency } from '../rates/nbu.ts'

// Выдуманные курсы EUR и USD для pnpm seed (тикет crm-rates/03; .scratch/crm-rates/spec.md,
// «Модель»): итоги канбана и списка в гривнах работают на стенде без загрузки из НБУ. В сеть
// seed не ходит.
//
// - Даты — последние SEED_RATE_DAYS календарных дней по «сегодня» Киева, без субботы и
//   воскресенья: на стенде выходные получают курс пятницы по правилу «последний курс не позже
//   даты» (rates/store.ts, rateOn).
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

/**
 * Курсы seed на будние дни последних SEED_RATE_DAYS дней до `today` включительно — для EUR и
 * USD. Детерминированы: та же дата — тот же курс; соседние будни — разные курсы.
 */
export function planSeedRates(_today: IsoDate): SeedRate[] {
  throw new Error('not implemented')
}

/**
 * Записывает курсы `rates` с `source = 'seed'` там, где строки на ту же дату и валюту ещё нет.
 * Возвращает число новых строк.
 */
export async function writeSeedRates(
  _db: Kysely<Database>,
  _rates: readonly SeedRate[],
): Promise<number> {
  throw new Error('not implemented')
}

/** Удаляет все строки `source = 'seed'`; строки 'nbu' остаются. Возвращает число удалённых. */
export async function resetSeedRates(_db: Kysely<Database>): Promise<number> {
  throw new Error('not implemented')
}
