// Только для тестов: даты и время задач в часовом поясе проекта для сценария приёмки эпика
// crm-tasks (тикет crm-tasks/13; .scratch/crm-tasks/spec.md, «Приёмка владельцем»).
//
// Задача хранит «наивные» дату и время в часовом поясе проекта (seed — Europe/Kyiv), а «сейчас»
// метки, фильтров и напоминаний — момент времени. Помощники переводят одно в другое без
// библиотек, через Intl. Ими пользуются сценарий
// apps/api/src/acceptance/crm-tasks.acceptance.test.ts и экраны e2e/crm-tasks-acceptance.spec.ts.

/** Часовой пояс проекта seed (project.timezone по умолчанию). */
export const PROJECT_TIMEZONE = 'Europe/Kyiv'

/** Части даты и времени момента `at` в поясе `timeZone`. */
function partsOf(at: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(at)
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((p) => p.type === type)?.value)
  return {
    year: part('year'),
    month: part('month'),
    day: part('day'),
    hour: part('hour'),
    minute: part('minute'),
  }
}

const two = (n: number) => String(n).padStart(2, '0')

/** Дата полуночи UTC `at` в виде `YYYY-MM-DD`. */
function formatDay(at: Date): string {
  return `${at.getUTCFullYear()}-${two(at.getUTCMonth() + 1)}-${two(at.getUTCDate())}`
}

/** `YYYY-MM-DD` как полночь UTC; кривая дата — ошибка теста. */
function parseDay(date: string): Date {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date)
  if (!match) throw new Error(`не дата YYYY-MM-DD: ${date}`)
  return new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])))
}

/** Дата `YYYY-MM-DD` момента `at` в поясе `timeZone`. */
export function localDate(at: Date, timeZone: string = PROJECT_TIMEZONE): string {
  const p = partsOf(at, timeZone)
  return `${p.year}-${two(p.month)}-${two(p.day)}`
}

/** Время `HH:MM` момента `at` в поясе `timeZone`. */
export function localTime(at: Date, timeZone: string = PROJECT_TIMEZONE): string {
  const p = partsOf(at, timeZone)
  return `${two(p.hour)}:${two(p.minute)}`
}

/** Дата `date` (`YYYY-MM-DD`) через `days` дней (отрицательное — раньше). */
export function addDays(date: string, days: number): string {
  const at = parseDay(date)
  at.setUTCDate(at.getUTCDate() + days)
  return formatDay(at)
}

/**
 * Та же дата через `months` месяцев; дня нет в том месяце (31-е, 29 февраля) — последний день
 * (как подсказка после выигрыша в клиенте, apps/web/src/components/task-form/task-draft.ts).
 */
export function addMonths(date: string, months: number): string {
  const at = parseDay(date)
  const day = at.getUTCDate()
  at.setUTCDate(1)
  at.setUTCMonth(at.getUTCMonth() + months)
  const last = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 0)).getUTCDate()
  at.setUTCDate(Math.min(day, last))
  return formatDay(at)
}

/** Понедельник недели даты `date` (неделя — с понедельника, spec «Общие правила»). */
export function mondayOf(date: string): string {
  const weekday = (parseDay(date).getUTCDay() + 6) % 7
  return addDays(date, -weekday)
}

/** Момент времени, когда в поясе `timeZone` наступают дата `date` и время `time` (`HH:MM`). */
export function zonedInstant(
  date: string,
  time: string,
  timeZone: string = PROJECT_TIMEZONE,
): Date {
  const clock = /^(\d{2}):(\d{2})$/.exec(time)
  if (!clock) throw new Error(`не время HH:MM: ${time}`)
  const naive = parseDay(date).getTime() + (Number(clock[1]) * 60 + Number(clock[2])) * 60_000
  // Смещение пояса в момент `at`: местные «наивные» часы минус UTC.
  const offset = (at: number) => {
    const p = partsOf(new Date(at), timeZone)
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute) - at
  }
  // Второй шаг берёт смещение в момент первого приближения: так учтён переход на летнее время.
  return new Date(naive - offset(naive - offset(naive)))
}

/** Минуты между «наивными» началом и концом задачи (длительность в форме). */
export function minutesBetween(
  start: { date: string; time: string },
  end: { date: string; time: string },
): number {
  const at = ({ date, time }: { date: string; time: string }) =>
    zonedInstant(date, time, 'UTC').getTime()
  return (at(end) - at(start)) / 60_000
}
