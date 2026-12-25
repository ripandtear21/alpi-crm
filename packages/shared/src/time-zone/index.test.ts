import { describe, expect, it } from 'vitest'
import {
  dayStart,
  instantOf,
  isTimeZone,
  MAX_TIME_ZONE_LENGTH,
  modernTimeZone,
  sameTimeZone,
  todayIn,
  wallClockIn,
} from './index.ts'

// «Сегодня» и перевод времени (тикет crm-build/34): этим модулем считают и сервер, и экран. Сверка с
// PostgreSQL — apps/api/src/time-zone/postgres.test.ts. Часы в 2026 году: Европа — 29 марта и
// 25 октября, США — 8 марта и 1 ноября; Япония часы не переводит.

const KYIV = 'Europe/Kyiv'
const MADRID = 'Europe/Madrid'
const NEW_YORK = 'America/New_York'
const TOKYO = 'Asia/Tokyo'

const utc = (date: Date) => date.toISOString().replace('.000Z', 'Z')
const at = (date: string, time: string, zone: string) => utc(instantOf({ date, time }, zone))

describe('«сегодня» в поясе', () => {
  it('один момент — разные дни; граница суток — по часам пояса', () => {
    const days = (iso: string) =>
      [KYIV, MADRID, NEW_YORK, TOKYO].map((zone) => todayIn(zone, new Date(iso)))
    expect(days('2026-12-03T22:30:00Z')).toEqual([
      '2026-12-04',
      '2026-12-03',
      '2026-12-03',
      '2026-12-04',
    ])
    for (const [zone, midnight, before, after] of [
      [KYIV, '2026-12-03T22:00:00Z', '2026-12-03', '2026-12-04'],
      [MADRID, '2026-12-03T23:00:00Z', '2026-12-03', '2026-12-04'],
      [NEW_YORK, '2026-12-04T05:00:00Z', '2026-12-03', '2026-12-04'],
      [TOKYO, '2026-12-03T15:00:00Z', '2026-12-03', '2026-12-04'],
    ] as const) {
      const start = Date.parse(midnight)
      expect(todayIn(zone, new Date(start - 1)), zone).toBe(before)
      expect(todayIn(zone, new Date(start)), zone).toBe(after)
      expect(utc(dayStart(after, zone)), zone).toBe(midnight)
    }
  })

  it('день перевода часов — 23 и 25 часов; у Европы и США недели разные', () => {
    const hours = (day: string, next: string, zone: string) =>
      (dayStart(next, zone).getTime() - dayStart(day, zone).getTime()) / 3_600_000
    for (const zone of [KYIV, MADRID]) {
      expect(hours('2026-03-29', '2026-03-30', zone), zone).toBe(23)
      expect(hours('2026-10-25', '2026-10-26', zone), zone).toBe(25)
      expect(hours('2026-03-08', '2026-03-09', zone), zone).toBe(24)
      expect(hours('2026-11-01', '2026-11-02', zone), zone).toBe(24)
    }
    expect(hours('2026-03-08', '2026-03-09', NEW_YORK)).toBe(23)
    expect(hours('2026-11-01', '2026-11-02', NEW_YORK)).toBe(25)
    expect(hours('2026-03-29', '2026-03-30', NEW_YORK)).toBe(24)
    expect(hours('2026-03-29', '2026-03-30', TOKYO)).toBe(24)
  })

  it('полуночи нет из-за перевода часов — день начинается с первого своего момента', () => {
    // Чили переводит часы в полночь 6 сентября 2026: после 23:59 сразу 01:00.
    const zone = 'America/Santiago'
    const start = dayStart('2026-09-06', zone)
    expect(wallClockIn(zone, start)).toEqual({ date: '2026-09-06', time: '01:00:00' })
    expect(todayIn(zone, new Date(start.getTime() - 1))).toBe('2026-09-05')
  })
})

describe('часы пояса и момент', () => {
  it('Нью-Йорк — Киев: 7 часов разницы, а между переводами часов США и Европы — 6', () => {
    const kyiv = (date: string) =>
      wallClockIn(KYIV, instantOf({ date, time: '12:00' }, NEW_YORK)).time
    expect(kyiv('2026-03-01')).toBe('19:00:00')
    expect(kyiv('2026-03-20')).toBe('18:00:00')
    expect(kyiv('2026-04-01')).toBe('19:00:00')
    expect(kyiv('2026-10-28')).toBe('18:00:00')
    expect(kyiv('2026-11-02')).toBe('19:00:00')
  })

  it('пропавший час — по часам до перевода, повторившийся — второй раз', () => {
    expect(at('2026-03-29', '03:30', KYIV)).toBe('2026-03-29T01:30:00Z')
    expect(at('2026-03-29', '02:30', MADRID)).toBe('2026-03-29T01:30:00Z')
    expect(at('2026-03-08', '02:30', NEW_YORK)).toBe('2026-03-08T07:30:00Z')
    expect(at('2026-10-25', '03:30', KYIV)).toBe('2026-10-25T01:30:00Z')
    expect(at('2026-10-25', '02:30', MADRID)).toBe('2026-10-25T01:30:00Z')
    expect(at('2026-11-01', '01:30', NEW_YORK)).toBe('2026-11-01T06:30:00Z')
    expect(at('2026-03-29', '03:30', TOKYO)).toBe('2026-03-28T18:30:00Z')
  })

  it('перевод туда и обратно не сдвигает время; в повторившийся час проекта — один раз, дальше стоит', () => {
    // Часы проекта этот час показывают дважды и записаны без пояса: первый раз читается как второй.
    const pairs = [
      [KYIV, NEW_YORK, '2026-10-25 03'],
      [KYIV, MADRID, '2026-10-25 03'],
      [KYIV, TOKYO, '2026-10-25 03'],
      [NEW_YORK, KYIV, '2026-11-01 01'],
    ] as const
    for (const [project, viewer, repeated] of pairs) {
      for (const day of ['2026-03-08', '2026-03-29', '2026-10-25', '2026-11-01', '2026-12-03']) {
        const start = Date.parse(`${day}T00:00:00Z`) - 86_400_000
        for (let step = 0; step < 3 * 96; step += 1) {
          const shown = wallClockIn(viewer, new Date(start + step * 900_000))
          const saved = wallClockIn(project, instantOf(shown, viewer))
          const again = wallClockIn(viewer, instantOf(saved, project))
          const savedAgain = wallClockIn(project, instantOf(again, viewer))
          const name = `${project} ${viewer} ${shown.date} ${shown.time}`
          expect(savedAgain, name).toEqual(saved)
          if (`${saved.date} ${saved.time}`.startsWith(repeated)) continue
          expect(again, name).toEqual(shown)
        }
      }
    }
  })

  it('за краями дат, которые знает база, — край', () => {
    expect(wallClockIn(TOKYO, new Date('9999-12-31T23:00:00Z'))).toEqual({
      date: '9999-12-31',
      time: '23:59:59',
    })
    expect(wallClockIn(NEW_YORK, new Date('0001-01-01T00:00:00Z'))).toEqual({
      date: '0001-01-01',
      time: '00:00:00',
    })
  })
})

describe('имя пояса', () => {
  it('«Область/Город» и UTC — да; сокращения, сдвиги и незнакомые — нет', () => {
    for (const zone of [KYIV, 'Europe/Kiev', 'America/Argentina/Buenos_Aires', 'UTC']) {
      expect(isTimeZone(zone), zone).toBe(true)
    }
    for (const zone of [
      '',
      'EET',
      'EST5EDT',
      '+03:00',
      'UTC+3',
      'europe/kyiv',
      'Europe/Atlantis',
      `Europe/${'A'.repeat(MAX_TIME_ZONE_LENGTH)}`,
      "Europe/Kyiv'",
      null,
      3,
    ]) {
      expect(isTimeZone(zone), String(zone)).toBe(false)
    }
  })

  it('имя в другом регистре часов не добавляет: такие имена присылает клиент', () => {
    const original = Intl.DateTimeFormat
    let made = 0
    Intl.DateTimeFormat = class extends original {
      constructor(...args: ConstructorParameters<typeof original>) {
        super(...args)
        made += 1
      }
    } as typeof original
    try {
      for (const zone of ['Antarctica/Troll', 'ANTARCTICA/Troll', 'AntarcticA/TROLL']) {
        expect(isTimeZone(zone), zone).toBe(true)
      }
    } finally {
      Intl.DateTimeFormat = original
    }
    expect(made).toBe(1)
  })

  it('прежнее и нынешнее имя — один пояс', () => {
    expect(sameTimeZone('Europe/Kiev', KYIV)).toBe(true)
    expect(modernTimeZone('Europe/Kiev')).toBe(KYIV)
    expect(modernTimeZone(MADRID)).toBe(MADRID)
    // Часы те же, пояс другой: предложение сменить пояс решает экран по разнице часов.
    expect(sameTimeZone('Europe/Helsinki', KYIV)).toBe(false)
  })
})
