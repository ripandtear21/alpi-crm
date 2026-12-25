import {
  instantOf,
  isCalendarDay,
  isTimeZone,
  modernTimeZone,
  sameTimeZone,
  wallClockIn,
} from '@alpi/shared'

// Пояса экрана (тикет crm-build/35, ADR 0007): `project` — часы, которыми записано время задач в базе и
// в ответах API; `viewer` — часы того, кто смотрит. Личный пояс не выбран или он тот же — `viewer`
// равен `project`, и функции перевода возвращают ту же задачу: экран прежний.
//
// Время задачи лежит в кэше запросов как пришло (часы проекта); переводится при показе
// (`toViewer`) и при отправке (`toProject`). Задача на день и задача без даты не переводятся.

export interface Zones {
  readonly project: string
  readonly viewer: string
}

/** Пояс компьютера; имя не «Область/Город» и не UTC (`EET`, `CET`) — null: какой он, не знаем. */
export function computerZone(): string | null {
  const zone = new Intl.DateTimeFormat().resolvedOptions().timeZone
  return [modernTimeZone(zone), zone].find(isTimeZone) ?? null
}

/** Часы экрана без проекта — пояс компьютера; он неизвестен — UTC. */
export const browserZone = (): string => computerZone() ?? 'UTC'

/** Пояса экрана: проекта (адрес без проекта — пояс компьютера) и личный, если он другой. */
export function zonesOf(project: string | undefined, personal: string | null | undefined): Zones {
  const base = project ?? browserZone()
  // Пояс, которого этот браузер не знает, не действует: иначе экран не открылся бы вовсе.
  const own = personal != null && !sameTimeZone(personal, base) && isTimeZone(personal)
  return { project: base, viewer: own ? personal : base }
}

/** Часы смотрящего — не часы проекта. */
export const ownClock = (zones: Zones) => zones.viewer !== zones.project

/** Период задачи: даты ГГГГ-ММ-ДД, время ЧЧ:ММ; без времени — задача на день. */
export interface TaskTimes {
  startDate: string | null
  startTime: string | null
  endDate: string | null
  endTime: string | null
}

function moveTimes<T extends TaskTimes>(task: T, from: string, to: string): T {
  if (from === to || task.startDate === null || task.startTime === null) return task
  const clock = (date: string, time: string) => {
    const wall = wallClockIn(to, instantOf({ date, time }, from))
    return { date: wall.date, time: wall.time.slice(0, 5) }
  }
  const start = clock(task.startDate, task.startTime)
  // Времени конца нет — день конца идёт за часами начала.
  let end = clock(task.endDate ?? task.startDate, task.endTime ?? task.startTime)
  // Осенью час повторяется, и конец по часам мог бы стать раньше начала.
  if (`${end.date}T${end.time}` < `${start.date}T${start.time}`) end = start
  return {
    ...task,
    startDate: start.date,
    startTime: start.time,
    endDate: end.date,
    endTime: task.endTime === null ? null : end.time,
  }
}

/** Задача из ответа API — часами смотрящего. */
export const toViewer = <T extends TaskTimes>(task: T, zones: Zones): T =>
  moveTimes(task, zones.project, zones.viewer)

/** Период, введённый часами смотрящего, — часами проекта: таким его ждёт API. */
export const toProject = <T extends TaskTimes>(task: T, zones: Zones): T =>
  moveTimes(task, zones.viewer, zones.project)

type TaskStart = Pick<TaskTimes, 'startDate' | 'startTime'>

/** Начало задачи из ответа, где её конца нет (метка сделки, колокольчик), — часами смотрящего. */
export function startForViewer({ startDate, startTime }: TaskStart, zones: Zones): TaskStart {
  const seen = toViewer({ startDate, startTime, endDate: null, endTime: null }, zones)
  return { startDate: seen.startDate, startTime: seen.startTime }
}

const CLOCK = /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/

/**
 * Момент из поля, в котором ещё печатают: `ГГГГ-ММ-ДД` или `ГГГГ-ММ-ДДTЧЧ:ММ` часами `zone`.
 * Даты нет, она недописана или такого дня нет (31 февраля, год из пяти цифр) — null; времени нет —
 * начало дня.
 * Переводить введённое при отрисовке можно только так: `instantOf` на негодной дате бросает ошибку.
 */
export function typedInstant(value: string, zone: string): Date | null {
  const [date = '', time = ''] = value.split('T')
  if (!isCalendarDay(date)) return null
  return instantOf({ date, time: CLOCK.test(time) ? time : '00:00' }, zone)
}

/** Сдвиг пояса в момент `at`: «GMT+1», «GMT-3:30», «GMT». */
export function zoneOffset(zone: string, at: Date): string {
  const wall = wallClockIn(zone, at)
  const shift = Math.round((Date.parse(`${wall.date}T${wall.time}Z`) - at.getTime()) / 60_000)
  if (shift === 0) return 'GMT'
  const hours = Math.floor(Math.abs(shift) / 60)
  const minutes = Math.abs(shift) % 60
  const text = minutes === 0 ? hours : `${hours}:${String(minutes).padStart(2, '0')}`
  return `GMT${shift > 0 ? '+' : '-'}${text}`
}

/** Имя пояса для чтения: «America/New York». */
export const zoneName = (zone: string): string => zone.replaceAll('_', ' ')

/** Имя и сдвиг: «America/New York (GMT-5)». */
export const zoneTitle = (zone: string, at: Date): string =>
  `${zoneName(zone)} (${zoneOffset(zone, at)})`

/** Все пояса этого браузера нынешними именами по алфавиту и пояса `extra`; незнакомые — нет. */
export function allZones(extra: readonly string[]): string[] {
  const names = [...Intl.supportedValuesOf('timeZone').map(modernTimeZone), 'UTC', ...extra]
  return [...new Set(names)].filter(isTimeZone).sort()
}

/** Показывают ли часы проекта и смотрящего в момент `at` разное время. */
export const clocksDiffer = (zones: Zones, at: Date): boolean =>
  ownClock(zones) && zoneOffset(zones.project, at) !== zoneOffset(zones.viewer, at)

const DAY_MS = 86_400_000

/** Разойдутся ли часы двух поясов сейчас или в ближайший год: одно имя вместо другого не в счёт. */
export function differWithinYear(a: string, b: string, now: Date): boolean {
  if (sameTimeZone(a, b)) return false
  for (let day = 0; day <= 366; day += 1) {
    const at = new Date(now.getTime() + day * DAY_MS)
    if (zoneOffset(a, at) !== zoneOffset(b, at)) return true
  }
  return false
}
