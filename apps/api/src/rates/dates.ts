// Календарные даты курсов — строки YYYY-MM-DD, без времени и часового пояса: так их хранит
// столбец date (exchange_rate.rate_date) и так их передают вызывающие (тикет crm-rates/01).

/** Календарная дата YYYY-MM-DD. */
export type IsoDate = string

/**
 * Дата «сегодня» в часовом поясе — общий модуль сервера и экрана (packages/shared/src/time-zone).
 * Часы подставляются в тестах; `ratesOn` сегодняшнюю дату не вычисляет — её передаёт вызывающий.
 */
export { todayIn } from '@alpi/shared'

/** Пояс НБУ: «сегодня» загрузки и проверки курса. Итоги считаются на «сегодня» проекта. */
export const NBU_TIMEZONE = 'Europe/Kyiv'

/** Дата на `days` дней позже (отрицательное — раньше). */
export function addDays(date: IsoDate, days: number): IsoDate {
  // Полночь UTC: в UTC нет перехода на летнее время, сутки всегда 24 часа.
  const next = new Date(`${date}T00:00:00Z`)
  next.setUTCDate(next.getUTCDate() + days)
  return next.toISOString().slice(0, 10)
}
