// Календарные даты курсов — строки YYYY-MM-DD, без времени и часового пояса: так их хранит
// столбец date (exchange_rate.rate_date) и так их передают вызывающие (тикет crm-rates/01).

/** Календарная дата YYYY-MM-DD. */
export type IsoDate = string

/**
 * Дата «сегодня» в часовом поясе `timezone` (IANA, например `Europe/Kyiv`) на момент `now`.
 * Часы подставляются в тестах; `rateOn` сегодняшнюю дату не вычисляет — её передаёт вызывающий.
 */
export function todayIn(timezone: string, now: Date = new Date()): IsoDate {
  // Локаль en-CA форматирует дату как ГГГГ-ММ-ДД.
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now)
}

/** Дата на `days` дней позже (отрицательное — раньше). */
export function addDays(date: IsoDate, days: number): IsoDate {
  // Полночь UTC: в UTC нет перехода на летнее время, сутки всегда 24 часа.
  const next = new Date(`${date}T00:00:00Z`)
  next.setUTCDate(next.getUTCDate() + days)
  return next.toISOString().slice(0, 10)
}
