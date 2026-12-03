// Только для тестов: даты и время задач в часовом поясе проекта для сценария приёмки эпика
// crm-tasks (тикет crm-tasks/13; .scratch/crm-tasks/spec.md, «Приёмка владельцем»).
//
// Задача хранит «наивные» дату и время в часовом поясе проекта (seed — Europe/Kyiv), а «сейчас»
// метки, фильтров и напоминаний — момент времени. Помощники переводят одно в другое без
// библиотек, через Intl. Ими пользуются сценарий
// apps/api/src/acceptance/crm-tasks.acceptance.test.ts и экраны e2e/crm-tasks-acceptance.spec.ts.

/** Часовой пояс проекта seed (project.timezone по умолчанию). */
export const PROJECT_TIMEZONE = 'Europe/Kyiv'

/** Дата `YYYY-MM-DD` момента `at` в поясе `timeZone`. */
export function localDate(at: Date, timeZone: string = PROJECT_TIMEZONE): string {
  void at
  void timeZone
  throw new Error('not implemented')
}

/** Время `HH:MM` момента `at` в поясе `timeZone`. */
export function localTime(at: Date, timeZone: string = PROJECT_TIMEZONE): string {
  void at
  void timeZone
  throw new Error('not implemented')
}

/** Дата `date` (`YYYY-MM-DD`) через `days` дней (отрицательное — раньше). */
export function addDays(date: string, days: number): string {
  void date
  void days
  throw new Error('not implemented')
}

/**
 * Та же дата через `months` месяцев; дня нет в том месяце (31-е, 29 февраля) — последний день
 * (как подсказка после выигрыша в клиенте, apps/web/src/components/task-form/task-draft.ts).
 */
export function addMonths(date: string, months: number): string {
  void date
  void months
  throw new Error('not implemented')
}

/** Понедельник недели даты `date` (неделя — с понедельника, spec «Общие правила»). */
export function mondayOf(date: string): string {
  void date
  throw new Error('not implemented')
}

/** Момент времени, когда в поясе `timeZone` наступают дата `date` и время `time` (`HH:MM`). */
export function zonedInstant(
  date: string,
  time: string,
  timeZone: string = PROJECT_TIMEZONE,
): Date {
  void date
  void time
  void timeZone
  throw new Error('not implemented')
}

/** Минуты между «наивными» началом и концом задачи (длительность в форме). */
export function minutesBetween(
  start: { date: string; time: string },
  end: { date: string; time: string },
): number {
  void start
  void end
  throw new Error('not implemented')
}
