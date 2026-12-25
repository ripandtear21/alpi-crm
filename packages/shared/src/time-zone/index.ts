// Часовой пояс (тикеты crm-build/34 и 35): «сегодня» и перевод времени — один модуль для сервера и
// экрана. Время задачи хранится часами проекта без пояса; человек с личным поясом видит и вводит
// его своими часами. Правила перевода — как у PostgreSQL (`at time zone`), сверка с ним —
// apps/api/src/time-zone/postgres.test.ts: иначе экран и база разошлись бы в ночь перевода часов.

/** Часы на стене, без пояса: день ГГГГ-ММ-ДД и время ЧЧ:ММ или ЧЧ:ММ:СС. */
export interface WallClock {
  date: string
  time: string
}

/**
 * Прежние имена поясов, которые браузер ещё отдаёт (`Europe/Kiev`), → нынешние. В базе поясов
 * сервера прежних имён может не быть (Debian держит их в отдельном пакете), поэтому сохраняется
 * нынешнее.
 */
const RENAMED: Readonly<Record<string, string>> = {
  'Africa/Asmera': 'Africa/Asmara',
  'America/Buenos_Aires': 'America/Argentina/Buenos_Aires',
  'America/Catamarca': 'America/Argentina/Catamarca',
  'America/Coral_Harbour': 'America/Atikokan',
  'America/Cordoba': 'America/Argentina/Cordoba',
  'America/Godthab': 'America/Nuuk',
  'America/Indianapolis': 'America/Indiana/Indianapolis',
  'America/Jujuy': 'America/Argentina/Jujuy',
  'America/Louisville': 'America/Kentucky/Louisville',
  'America/Mendoza': 'America/Argentina/Mendoza',
  'Asia/Calcutta': 'Asia/Kolkata',
  'Asia/Katmandu': 'Asia/Kathmandu',
  'Asia/Rangoon': 'Asia/Yangon',
  'Asia/Saigon': 'Asia/Ho_Chi_Minh',
  'Atlantic/Faeroe': 'Atlantic/Faroe',
  'Europe/Kiev': 'Europe/Kyiv',
  'Pacific/Enderbury': 'Pacific/Kanton',
  'Pacific/Ponape': 'Pacific/Pohnpei',
  'Pacific/Truk': 'Pacific/Chuuk',
}

/** Нынешнее имя пояса: `Europe/Kiev` → `Europe/Kyiv`; остальные — как есть. */
export function modernTimeZone(zone: string): string {
  return RENAMED[zone] ?? zone
}

/** Один ли это пояс: `Europe/Kiev` и `Europe/Kyiv` — один. */
export function sameTimeZone(a: string, b: string): boolean {
  return modernTimeZone(a) === modernTimeZone(b)
}

/** «Область/Город» или UTC. */
const ZONE_NAME = /^(?:UTC|[A-Z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)+)$/
export const MAX_TIME_ZONE_LENGTH = 64

/**
 * Имя пояса IANA вида «Область/Город» или UTC. Сокращения (`EET`, `EST`) и сдвиги (`+03:00`) не
 * принимаются: PostgreSQL понимает их иначе, чем JavaScript.
 */
export function isTimeZone(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > MAX_TIME_ZONE_LENGTH || !ZONE_NAME.test(value)) {
    return false
  }
  try {
    clockOf(value)
    return true
  } catch {
    return false
  }
}

/** Часы — по имени строчными: имя в любом регистре — один пояс, и чужие имена не множат записи. */
const clocks = new Map<string, Intl.DateTimeFormat>()

function clockOf(zone: string): Intl.DateTimeFormat {
  const key = zone.toLowerCase()
  let clock = clocks.get(key)
  if (!clock) {
    clock = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      era: 'short',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    })
    clocks.set(key, clock)
  }
  return clock
}

/** Часы пояса `zone` в момент `at`, записанные как миллисекунды UTC. */
function localMs(zone: string, at: number): number {
  const part: Record<string, string> = {}
  for (const { type, value } of clockOf(zone).formatToParts(at)) part[type] = value
  const number = (type: string) => Number(part[type])
  const local = new Date(0)
  // Не Date.UTC: годы 0–99 она считает годами 19xx.
  local.setUTCFullYear(
    part.era === 'BC' ? 1 - number('year') : number('year'),
    number('month') - 1,
    number('day'),
  )
  return local.setUTCHours(number('hour'), number('minute'), number('second'), 0)
}

/** Сдвиг пояса `zone` от UTC в момент `at`, мс. */
function offsetAt(zone: string, at: number): number {
  const second = Math.floor(at / 1000) * 1000
  return localMs(zone, second) - second
}

/** Края дат, которые пишутся ГГГГ-ММ-ДД и которые принимает PostgreSQL. */
const FIRST = Date.parse('0001-01-01T00:00:00Z')
const LAST = Date.parse('9999-12-31T23:59:59Z')

/** Часы пояса `zone` в момент `at` (время — ЧЧ:ММ:СС); за краями годов 0001–9999 — край. */
export function wallClockIn(zone: string, at: Date): WallClock {
  const local = Math.min(Math.max(localMs(zone, at.getTime()), FIRST), LAST)
  const text = new Date(local).toISOString()
  return { date: text.slice(0, 10), time: text.slice(11, 19) }
}

/** День ГГГГ-ММ-ДД в поясе `zone` на момент `now`. */
export function todayIn(zone: string, now: Date = new Date()): string {
  return wallClockIn(zone, now).date
}

const DAY = 86_400_000

/**
 * Момент, когда часы пояса `zone` показывают `wall`. Час повторяется (осенью) — второй раз, после
 * перевода; часа нет (весной) — время по часам до перевода. Так же считает PostgreSQL.
 */
export function instantOf(wall: WallClock, zone: string): Date {
  const time = wall.time.length === 5 ? `${wall.time}:00` : wall.time
  const local = Date.parse(`${wall.date}T${time}Z`)
  const after = local - offsetAt(zone, local + DAY)
  return new Date(
    after + offsetAt(zone, after) === local ? after : local - offsetAt(zone, local - DAY),
  )
}

/** Начало дня `day` в поясе `zone`; полуночи нет из-за перевода часов — первый момент дня. */
export function dayStart(day: string, zone: string): Date {
  return instantOf({ date: day, time: '00:00:00' }, zone)
}
