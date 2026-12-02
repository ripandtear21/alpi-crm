import { describe, expect, it } from 'vitest'
import { addDays, todayIn } from './dates.ts'

// «Сегодня» в часовом поясе проекта и шаг по датам (тикет crm-rates/01); часы подставлены.

describe('todayIn', () => {
  it('23:30 UTC — уже следующий день по Киеву (зимой UTC+2, летом UTC+3)', () => {
    expect(todayIn('Europe/Kyiv', new Date('2026-12-04T23:30:00Z'))).toBe('2026-12-05')
    expect(todayIn('Europe/Kyiv', new Date('2026-07-10T23:30:00Z'))).toBe('2026-07-11')
    expect(todayIn('UTC', new Date('2026-12-04T23:30:00Z'))).toBe('2026-12-04')
  })

  it('21:59 UTC зимой — ещё тот же день по Киеву, 22:00 — следующий', () => {
    expect(todayIn('Europe/Kyiv', new Date('2026-12-31T21:59:59Z'))).toBe('2026-12-31')
    expect(todayIn('Europe/Kyiv', new Date('2026-12-31T22:00:00Z'))).toBe('2027-01-01')
  })
})

describe('addDays', () => {
  it('через границы месяца, года, високосный февраль и переход на летнее время', () => {
    expect(addDays('2026-11-30', 1)).toBe('2026-12-01')
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01')
    expect(addDays('2026-12-02', -30)).toBe('2026-11-02')
    expect(addDays('2028-02-28', 1)).toBe('2028-02-29')
    expect(addDays('2027-03-28', 1)).toBe('2027-03-29')
    expect(addDays('2026-12-02', 0)).toBe('2026-12-02')
  })
})
