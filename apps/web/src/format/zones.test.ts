import { instantOf } from '@alpi/shared'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fakeComputerZone } from './fake-computer-zone.ts'
import {
  browserZone,
  clocksDiffer,
  computerZone,
  differWithinYear,
  startForViewer,
  type TaskTimes,
  toProject,
  toViewer,
  typedInstant,
  zoneOffset,
  zonesOf,
} from './zones.ts'

// Время задач на экране (тикет crm-build/35). Проект — в Киеве. Часы в 2026 году: Европа — 29 марта и
// 25 октября, США — 8 марта и 1 ноября; Япония часы не переводит.

const KYIV = 'Europe/Kyiv'
const MADRID = 'Europe/Madrid'
const NEW_YORK = 'America/New_York'
const TOKYO = 'Asia/Tokyo'
const PEOPLE = [KYIV, MADRID, NEW_YORK, TOKYO] as const

const timed = (
  startDate: string,
  startTime: string,
  endDate: string,
  endTime: string | null,
): TaskTimes => ({ startDate, startTime, endDate, endTime })
const text = (task: TaskTimes) =>
  `${task.startDate} ${task.startTime} – ${task.endDate} ${task.endTime}`

afterEach(() => vi.unstubAllEnvs())

describe('время задачи у людей в разных поясах', () => {
  it('одна задача — один момент, у каждого своими часами; граница суток', () => {
    const task = timed('2026-12-10', '01:30', '2026-12-10', '02:15')
    const seen = PEOPLE.map((viewer) => text(toViewer(task, zonesOf(KYIV, viewer))))
    expect(seen).toEqual([
      '2026-12-10 01:30 – 2026-12-10 02:15',
      '2026-12-10 00:30 – 2026-12-10 01:15',
      '2026-12-09 18:30 – 2026-12-09 19:15',
      '2026-12-10 08:30 – 2026-12-10 09:15',
    ])
  })

  it('ввод: 09:00 своими часами — момент этого человека в часах проекта', () => {
    const typed = timed('2026-12-10', '09:00', '2026-12-10', '09:30')
    const sent = PEOPLE.map((viewer) => text(toProject(typed, zonesOf(KYIV, viewer))))
    expect(sent).toEqual([
      '2026-12-10 09:00 – 2026-12-10 09:30',
      '2026-12-10 10:00 – 2026-12-10 10:30',
      '2026-12-10 16:00 – 2026-12-10 16:30',
      '2026-12-10 02:00 – 2026-12-10 02:30',
    ])
  })

  // Между 8 и 29 марта и между 25 октября и 1 ноября Нью-Йорк ближе к Киеву на час.
  it.each([
    ['2026-03-07', '08:00'],
    ['2026-03-10', '09:00'],
    ['2026-03-30', '08:00'],
    ['2026-10-24', '08:00'],
    ['2026-10-27', '09:00'],
    ['2026-11-02', '08:00'],
  ])('недели перевода часов: %s 15:00 в Киеве — %s в Нью-Йорке, и обратно', (day, newYork) => {
    const task = timed(day, '15:00', day, '15:45')
    const zones = zonesOf(KYIV, NEW_YORK)
    const seen = toViewer(task, zones)
    expect(`${seen.startDate} ${seen.startTime}`).toBe(`${day} ${newYork}`)
    expect(toProject(seen, zones)).toEqual(task)
    // Европа переводит часы вместе, Япония — нет.
    expect(toViewer(task, zonesOf(KYIV, MADRID)).startTime).toBe('14:00')
    const winter = day < '2026-03-29' || day > '2026-10-25'
    expect(toViewer(task, zonesOf(KYIV, TOKYO)).startTime).toBe(winter ? '22:00' : '21:00')
  })

  it('ночь перевода часов: показ и ввод дают тот же момент, кроме повторного часа', () => {
    for (const viewer of [MADRID, NEW_YORK, TOKYO]) {
      const zones = zonesOf(KYIV, viewer)
      for (const day of ['2026-03-08', '2026-03-29', '2026-10-25', '2026-11-01']) {
        for (let hour = 0; hour < 24; hour += 1) {
          const time = `${String(hour).padStart(2, '0')}:20`
          // Часа 03:20 в Киеве 29 марта нет: у него нет и обратного перевода.
          if (day === '2026-03-29' && hour === 3) continue
          // 1 ноября 07:20 и 08:20 в Киеве — оба 01:20 в Нью-Йорке: обратно — второй.
          if (viewer === NEW_YORK && day === '2026-11-01' && hour === 7) continue
          const task = timed(day, time, day, null)
          const back = toProject(toViewer(task, zones), zones)
          expect(back, `${viewer} ${day} ${time}`).toEqual(task)
        }
      }
    }
  })

  it('повторный час не ставит конец раньше начала', () => {
    // 05:45–06:15 UTC: в Нью-Йорке 01:45 по летнему и 01:15 по зимнему времени.
    const task = timed('2026-11-01', '07:45', '2026-11-01', '08:15')
    expect(text(toViewer(task, zonesOf(KYIV, NEW_YORK)))).toBe(
      '2026-11-01 01:45 – 2026-11-01 01:45',
    )
  })

  it('задача на день, задача без даты и человек без настройки — та же задача', () => {
    const day: TaskTimes = {
      startDate: '2026-12-10',
      startTime: null,
      endDate: '2026-12-11',
      endTime: null,
    }
    const undated: TaskTimes = { startDate: null, startTime: null, endDate: null, endTime: null }
    for (const task of [day, undated]) {
      expect(toViewer(task, zonesOf(KYIV, TOKYO))).toBe(task)
      expect(toProject(task, zonesOf(KYIV, TOKYO))).toBe(task)
    }
    const task = timed('2026-12-10', '01:30', '2026-12-10', '02:15')
    for (const personal of [null, undefined, KYIV, 'Europe/Kiev']) {
      expect(toViewer(task, zonesOf(KYIV, personal))).toBe(task)
      expect(toProject(task, zonesOf(KYIV, personal))).toBe(task)
    }
  })

  it('задача без времени конца: день конца идёт за началом', () => {
    const task = timed('2026-12-10', '01:30', '2026-12-12', null)
    expect(text(toViewer(task, zonesOf(KYIV, NEW_YORK)))).toBe('2026-12-09 18:30 – 2026-12-11 null')
    expect(startForViewer(task, zonesOf(KYIV, NEW_YORK))).toEqual({
      startDate: '2026-12-09',
      startTime: '18:30',
    })
  })
})

describe('какой пояс действует', () => {
  it('личный, а без него — проекта; пояс компьютера — только без проекта', () => {
    vi.stubEnv('TZ', TOKYO)
    expect(browserZone()).toBe(TOKYO)
    expect(zonesOf(KYIV, null)).toEqual({ project: KYIV, viewer: KYIV })
    expect(zonesOf(KYIV, MADRID)).toEqual({ project: KYIV, viewer: MADRID })
    expect(zonesOf(undefined, null)).toEqual({ project: TOKYO, viewer: TOKYO })
    expect(zonesOf(undefined, MADRID)).toEqual({ project: TOKYO, viewer: MADRID })
  })

  it.each(['EET', 'CET', '+03:00'])('пояс компьютера «%s» не распознан', (timeZone) => {
    const asked = fakeComputerZone(timeZone)
    expect(computerZone()).toBeNull()
    // Экран без проекта всё равно открывается.
    expect(browserZone()).toBe('UTC')
    asked.mockRestore()
  })

  it('пояс, которого браузер не знает, не действует', () => {
    expect(zonesOf(KYIV, 'Mars/Base')).toEqual({ project: KYIV, viewer: KYIV })
  })
})

describe('момент из поля, в котором ещё печатают', () => {
  it.each(['', 'T', 'unfinished', 'unfinishedT10:00', '2', '2026-02-31', '2026-02-31T10:00'])(
    'даты нет: «%s»',
    (typed) => {
      expect(typedInstant(typed, NEW_YORK)).toBeNull()
    },
  )

  it.each(['20265-12-23', '20265-12-23T10:00', '0026-12-23'])('год вне границ: «%s»', (typed) => {
    expect(typedInstant(typed, NEW_YORK)).toBeNull()
  })

  it('дата есть: времени нет или оно недописано — начало дня', () => {
    for (const time of ['', 'T', 'Tunfinished', 'T1', 'T25:00']) {
      expect(typedInstant(`2026-12-10${time}`, NEW_YORK)?.toISOString()).toBe(
        '2026-12-10T05:00:00.000Z',
      )
    }
    expect(typedInstant('2026-12-10T10:30', NEW_YORK)?.toISOString()).toBe(
      '2026-12-10T15:30:00.000Z',
    )
  })
})

describe('подпись пояса', () => {
  it('сдвиг на момент, а не на сегодня', () => {
    const at = (iso: string) => PEOPLE.map((zone) => zoneOffset(zone, new Date(iso)))
    expect(at('2026-12-10T10:00:00Z')).toEqual(['GMT+2', 'GMT+1', 'GMT-5', 'GMT+9'])
    expect(at('2026-07-10T10:00:00Z')).toEqual(['GMT+3', 'GMT+2', 'GMT-4', 'GMT+9'])
    expect(zoneOffset('UTC', new Date('2026-07-10T10:00:00Z'))).toBe('GMT')
    expect(zoneOffset('Asia/Kolkata', new Date('2026-07-10T10:00:00.900Z'))).toBe('GMT+5:30')
    expect(zoneOffset('America/St_Johns', new Date('2026-12-10T10:00:00Z'))).toBe('GMT-3:30')
  })

  it('часы одинаковы — подписи нет, хотя пояс выбран другой', () => {
    const at = instantOf({ date: '2026-12-10', time: '10:00' }, KYIV)
    expect(clocksDiffer(zonesOf(KYIV, MADRID), at)).toBe(true)
    expect(clocksDiffer(zonesOf(KYIV, 'Europe/Bucharest'), at)).toBe(false)
    expect(clocksDiffer(zonesOf(KYIV, null), at)).toBe(false)
  })

  it('предлагать пояс: часы расходятся сейчас или в ближайший год', () => {
    const now = new Date('2026-12-10T10:00:00Z')
    expect(differWithinYear(KYIV, MADRID, now)).toBe(true)
    expect(differWithinYear(KYIV, 'Europe/Kiev', now)).toBe(false)
    expect(differWithinYear(KYIV, 'Europe/Helsinki', now)).toBe(false)
    // Зимой часы одинаковы, но в Йоханнесбурге их не переводят.
    expect(differWithinYear(KYIV, 'Africa/Johannesburg', now)).toBe(true)
  })
})
