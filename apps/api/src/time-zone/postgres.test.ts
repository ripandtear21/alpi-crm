import { createDb, type Database } from '@alpi/db'
import { startTestDatabase, type TestDatabase } from '@alpi/db/testing'
import { instantOf, isTimeZone, modernTimeZone, todayIn, wallClockIn } from '@alpi/shared'
import { type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  dateSql,
  storedZoneSql,
  timestampSql,
  viewerClock,
  viewerClockSql,
  viewerDayStart,
  viewerMidnightSql,
  zonesOf,
} from './zones.ts'

// Общий модуль часов (packages/shared/src/time-zone) против PostgreSQL (тикет crm-build/34): экран и
// границы запросов считает модуль, метки и порядок строк — база, и разойтись они не должны ни на
// минуту. Каждые четверть часа вокруг каждой смены часов 2026 и 2027 годов, в обе стороны.

const ZONES = [
  'Europe/Kyiv',
  'Europe/Madrid',
  'America/New_York',
  'Asia/Tokyo',
  'UTC',
  // Перевод на полчаса, перевод в полночь, зимой «летнее» время, сдвиг на 45 минут.
  'Australia/Lord_Howe',
  'America/Santiago',
  'Europe/Dublin',
  'Asia/Kathmandu',
  // Край карты: +14 без перевода; +13 летом; осенью повторяется полночь.
  'Pacific/Kiritimati',
  'Pacific/Auckland',
  'Atlantic/Azores',
]

/** Дни смены часов Европы, США, Австралии, Новой Зеландии и Чили — и обычный день. */
const DAYS = [
  '2026-03-08',
  '2026-03-29',
  '2026-04-05',
  '2026-09-06',
  '2026-09-27',
  '2026-10-04',
  '2026-10-25',
  '2026-11-01',
  '2026-12-31',
  '2027-03-14',
  '2027-03-28',
  '2027-10-31',
  '2027-11-07',
]

describe('часы пояса: модуль и PostgreSQL — одно и то же', () => {
  let testDb: TestDatabase
  let db: Kysely<Database>

  beforeAll(async () => {
    testDb = await startTestDatabase()
    db = createDb(testDb.connectionString)
  })

  afterAll(async () => {
    await db?.destroy()
    await testDb?.stop()
  })

  it('момент → часы пояса', async () => {
    const { rows } = await sql<{ zone: string; at: string; wall: string }>`
      select z.zone, to_char(g.at, 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as at,
        to_char((g.at at time zone 'UTC') at time zone z.zone, 'YYYY-MM-DD HH24:MI:SS') as wall
      from unnest(${ZONES}::text[]) z (zone), unnest(${DAYS}::timestamp[]) d (day),
        generate_series(d.day - interval '1 day', d.day + interval '2 days', '15 minutes') g (at)
    `.execute(db)
    expect(rows.length).toBe(ZONES.length * DAYS.length * (3 * 96 + 1))
    const wrong = rows.filter(({ zone, at, wall }) => {
      const { date, time } = wallClockIn(zone, new Date(at))
      return `${date} ${time}` !== wall
    })
    expect(wrong).toEqual([])
  })

  it('часы пояса → момент: пропавший и повторившийся час — тоже', async () => {
    const { rows } = await sql<{ zone: string; date: string; time: string; at: string }>`
      select z.zone, to_char(g.wall, 'YYYY-MM-DD') as date, to_char(g.wall, 'HH24:MI') as time,
        to_char((g.wall at time zone z.zone) at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS".000Z"') as at
      from unnest(${ZONES}::text[]) z (zone), unnest(${DAYS}::timestamp[]) d (day),
        generate_series(d.day - interval '1 day', d.day + interval '2 days', '15 minutes') g (wall)
    `.execute(db)
    const wrong = rows.filter(
      ({ zone, date, time, at }) => instantOf({ date, time }, zone).toISOString() !== at,
    )
    expect(wrong).toEqual([])
  })

  it('день смотрящего и его часы: выражение SQL и параметр — одно и то же', async () => {
    for (const project of ['Europe/Kyiv', 'America/New_York']) {
      for (const personal of ZONES) {
        const zones = zonesOf(project, personal)
        for (const day of DAYS) {
          const wall = { date: day, time: '03:30' }
          const { rows } = await sql<{ midnight: string; clock: string }>`
            select to_char(${viewerMidnightSql(dateSql(day), zones)}, 'YYYY-MM-DD"T"HH24:MI:SS')
                as midnight,
              to_char(${viewerClockSql(timestampSql(`${day}T03:30:00`), zones)},
                'YYYY-MM-DD HH24:MI') as clock
          `.execute(db)
          const { date, time } = viewerClock(wall, zones)
          expect(rows[0], `${project} ${personal} ${day}`).toEqual({
            midnight: viewerDayStart(day, zones),
            clock: `${date} ${time}`,
          })
        }
      }
    }
  })

  it('каждый пояс, который называет браузер, понимает и база', async () => {
    const zones = Intl.supportedValuesOf('timeZone').filter(isTimeZone).map(modernTimeZone)
    expect(zones.length).toBeGreaterThan(350)
    const { rows } = await sql<{ zone: string }>`
      select z.zone from unnest(${zones}::text[]) z (zone)
      where not exists (select from pg_timezone_names n where n.name = z.zone)
    `.execute(db)
    expect(rows).toEqual([])
  })

  it('сохранённое имя: известное базе — как есть, незнакомое и невыбранное — null, без ошибки', async () => {
    const stored = async (names: (string | null)[]) =>
      (
        await sql<{ zone: string | null; stored: string | null }>`
          select z.zone, ${storedZoneSql(sql.ref('z.zone'))} as stored
          from unnest(${names}::text[]) z (zone)
        `.execute(db)
      ).rows
    // Все имена базы вида «Область/Город», с цифрами, плюсом и дефисом — тоже.
    const { rows: known } = await sql<{ name: string }>`
      select name from pg_timezone_names where name = 'UTC' or name ~ '^[A-Z][A-Za-z_]+/'
    `.execute(db)
    expect(known.length).toBeGreaterThan(400)
    const wrong = (await stored(known.map(({ name }) => name))).filter(
      (row) => row.stored !== row.zone,
    )
    expect(wrong).toEqual([])
    // Последние четыре разбор даты принял бы, а `at time zone` — нет.
    for (const name of [null, 'Mars/Olympus', '', "Europe/Kyiv'", 'BC', '10:00', '+3/AD']) {
      expect(await stored([name]), String(name)).toEqual([{ zone: name, stored: null }])
    }
  })

  it('пояс процесса сервера дня не решает', () => {
    const before = process.env.TZ
    const now = new Date('2026-12-03T22:30:00Z')
    try {
      for (const [zone, hour] of [
        ['Asia/Tokyo', 7],
        ['America/New_York', 17],
      ] as const) {
        process.env.TZ = zone
        // Часы процесса действительно переключились.
        expect(now.getHours()).toBe(hour)
        expect(todayIn('Europe/Kyiv', now)).toBe('2026-12-04')
        expect(todayIn('Europe/Madrid', now)).toBe('2026-12-03')
        expect(instantOf({ date: '2026-12-04', time: '00:30' }, 'Europe/Kyiv')).toEqual(now)
      }
    } finally {
      if (before === undefined) delete process.env.TZ
      else process.env.TZ = before
    }
  })
})
