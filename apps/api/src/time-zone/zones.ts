import type { Database } from '@alpi/db'
import {
  dayStart,
  instantOf,
  isTimeZone,
  sameTimeZone,
  todayIn,
  type WallClock,
  wallClockIn,
} from '@alpi/shared'
import { type Kysely, type RawBuilder, sql } from 'kysely'
import type { Ctx } from '../contacts/http.ts'

// Пояс проекта и пояс того, кто смотрит (тикет crm-build/34, ADR 0007).
//
// - Время задачи в базе и в ответах API — часы проекта. «Сегодня», «прострочена», «цей тиждень»
//   считаются по дню смотрящего: его личный пояс (`user_preference.time_zone`), а без него — пояс
//   проекта. У ключа API личного пояса нет.
// - Личный пояс читает projectContext тем же запросом, что и участие (`c.var.timeZone`).
// - Сохранённое имя пояса база может и не знать (сменили её образ или перенесли её), поэтому каждое
//   место читает его через `storedZoneSql`: незнакомое — как невыбранное, действует пояс проекта.
// - Пояса одинаковы — SQL прежний, до символа: у каждого места ветка `ownDay(zones)`.
// - Границы дня смотрящего переводятся в часы проекта здесь, а не в базе: столбец с датой остаётся
//   без функций, и условие идёт по прежнему индексу.

/** Пояса запроса. Оба обязательны: место, которое пояс не передаёт, не собирается. */
export interface TimeZones {
  /** `project.timezone`: часы, которыми записано время задачи. */
  project: string
  /** Пояс, по которому считается «сегодня»; без личного — равен `project`. */
  viewer: string
}

/** Пояса проекта и человека; личного нет, он тот же или Node его не знает — везде пояс проекта. */
export function zonesOf(project: string, personal: string | null | undefined): TimeZones {
  const own = isTimeZone(personal) && !sameTimeZone(personal, project)
  return { project, viewer: own ? personal : project }
}

/** День смотрящего — не день проекта. */
export const ownDay = (zones: TimeZones) => zones.viewer !== zones.project

/** Часовой пояс проекта `projectId`. */
export async function projectTimezone(db: Kysely<Database>, projectId: string): Promise<string> {
  const project = await db
    .selectFrom('project')
    .select('timezone')
    .where('id', '=', projectId)
    .executeTakeFirstOrThrow()
  return project.timezone
}

/** Пояса запроса `c`: проекта и автора. С личным поясом пояс проекта уже прочитан вместе с участием. */
export async function requestZones(c: Ctx): Promise<TimeZones> {
  const project =
    c.get('projectTimeZone') ?? (await projectTimezone(c.get('db'), c.get('projectId')))
  return zonesOf(project, c.get('timeZone'))
}

// ---- Постраничное чтение ----------------------------------------------------------------------

/**
 * Пояс первой страницы — в курсоре: список дочитывается в нём, даже если настройку сменили между
 * страницами, иначе «сегодня» сдвинулось бы и строки потерялись или повторились. Без личного пояса
 * курсор прежний, и курсор без пояса читается в поясе проекта.
 */
export const cursorZone = (zones: TimeZones): { z?: string } =>
  ownDay(zones) ? { z: zones.viewer } : {}

/**
 * Пояса следующей страницы: пояс из курсора `raw` (base64url JSON, поле `z`) вместо настройки. null
 * — такого пояса нет. Курсор приходит от клиента, поэтому пояс, отличный от настройки, сверяется и
 * с базой: незнакомый ей дал бы ошибку сервера, а не отказ.
 */
export async function pageZones(
  db: Kysely<Database>,
  zones: TimeZones,
  raw: string | undefined,
): Promise<TimeZones | null> {
  if (raw === undefined) return zones
  const zone = zoneInCursor(raw)
  if (zone === undefined) return zonesOf(zones.project, null)
  if (zone === zones.viewer) return zones
  return isTimeZone(zone) && (await knownToDatabase(db, zone)) ? zonesOf(zones.project, zone) : null
}

/** Есть ли в курсоре `raw` пояс первой страницы. */
export const hasOwnZone = (raw: string | undefined) =>
  raw !== undefined && zoneInCursor(raw) !== undefined

/** Поле `z` курсора; нет его или курсор не разобрался (его отвергнет свой разбор) — undefined. */
function zoneInCursor(raw: string): unknown {
  try {
    const value: unknown = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
    return typeof value === 'object' && value !== null && 'z' in value ? value.z : undefined
  } catch {
    return undefined
  }
}

/**
 * Знает ли PostgreSQL пояс `zone`, буква в букву: его база поясов — своя, не та, что у Node. Для имени,
 * которое прислал клиент; читает весь список поясов, поэтому на каждый запрос не годится.
 */
export async function knownToDatabase(db: Kysely<Database>, zone: string): Promise<boolean> {
  const { rows } = await sql<{ known: boolean }>`
    select exists (select from pg_timezone_names where name = ${zone}) as known
  `.execute(db)
  return rows[0]?.known === true
}

/**
 * Сохранённое имя пояса `name` (выражение text), если база его знает, иначе null: `at time zone` с
 * незнакомым именем — ошибка всей команды. Без чтения списка поясов: имя разбирается само по себе.
 * Сначала — вид имени: дата прощает лишнее (`Europe/Kyiv'`, `BC`, `+3/AD`), `at time zone` — нет.
 */
export const storedZoneSql = (name: RawBuilder<unknown>) =>
  sql<string | null>`(case when ${name} ~ '^(UTC|[A-Za-z][A-Za-z0-9_+-]*(/[A-Za-z0-9_+-]+)+)$'
    and pg_input_is_valid('2000-01-01 00:00 ' || ${name}, 'timestamptz') then ${name} end)`

// ---- Дни смотрящего в часах проекта -------------------------------------------------------------

/** Местные дата и время `ГГГГ-ММ-ДДTЧЧ:ММ:СС` параметром. */
export const timestampSql = (value: string): RawBuilder<unknown> => sql`cast(${value} as timestamp)`

/** День `day` (ГГГГ-ММ-ДД) параметром. */
export const dateSql = (day: string): RawBuilder<unknown> => sql`cast(${day} as date)`

const local = (zone: string, at: Date) => {
  const { date, time } = wallClockIn(zone, at)
  return `${date}T${time}`
}

/** Когда у смотрящего начинается день `day` — часами проекта. */
export const viewerDayStart = (day: string, zones: TimeZones): string =>
  local(zones.project, dayStart(day, zones.viewer))

/** Время задачи `wall` (часы проекта) — часами смотрящего, до минут. */
export function viewerClock(wall: WallClock, zones: TimeZones): WallClock {
  const { date, time } = wallClockIn(zones.viewer, instantOf(wall, zones.project))
  return { date, time: time.slice(0, 5) }
}

/** Время `wall` часами смотрящего — часами проекта, до минут: обратно к `viewerClock`. */
export function projectClock(wall: WallClock, zones: TimeZones): WallClock {
  const { date, time } = wallClockIn(zones.project, instantOf(wall, zones.viewer))
  return { date, time: time.slice(0, 5) }
}

/** Пояс выгрузки в журнал: он один на весь файл. Пояс проекта не пишется — запись прежняя. */
export const exportZone = (zones: TimeZones): { timeZone?: string } =>
  ownDay(zones) ? { timeZone: zones.viewer } : {}

/** День смотрящего на момент `now`. */
export const viewerToday = (zones: TimeZones, now: Date): string => todayIn(zones.viewer, now)

/** Имя пояса параметром. */
export const zoneSql = (zone: string): RawBuilder<unknown> => sql`cast(${zone} as text)`

/** Полночь смотрящего в день `date` (выражение date) — часами проекта. */
export const viewerMidnightSql = (date: RawBuilder<unknown>, zones: TimeZones) =>
  sql`((cast(${date} as timestamp) at time zone ${zoneSql(zones.viewer)}) at time zone ${zoneSql(zones.project)})`

/** Местное время проекта `at` (выражение timestamp) — часами смотрящего. */
export const viewerClockSql = (at: RawBuilder<unknown>, zones: TimeZones) =>
  sql`((${at} at time zone ${zoneSql(zones.project)}) at time zone ${zoneSql(zones.viewer)})`
