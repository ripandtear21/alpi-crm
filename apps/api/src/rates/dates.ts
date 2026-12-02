// Календарные даты курсов — строки YYYY-MM-DD, без времени и часового пояса: так их хранит
// столбец date (exchange_rate.rate_date) и так их передают вызывающие (тикет crm-rates/01).

/** Календарная дата YYYY-MM-DD. */
export type IsoDate = string

/**
 * Дата «сегодня» в часовом поясе `timezone` (IANA, например `Europe/Kyiv`) на момент `now`.
 * Часы подставляются в тестах; `rateOn` сегодняшнюю дату не вычисляет — её передаёт вызывающий.
 */
export function todayIn(timezone: string, now: Date = new Date()): IsoDate {
  void timezone
  void now
  throw new Error('not implemented')
}

/** Дата на `days` дней позже (отрицательное — раньше). */
export function addDays(date: IsoDate, days: number): IsoDate {
  void date
  void days
  throw new Error('not implemented')
}
