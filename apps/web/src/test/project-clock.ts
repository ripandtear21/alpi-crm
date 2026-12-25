import { todayIn } from '@alpi/shared'
import { createFormat, DEFAULT_FORMAT_SETTINGS } from '../format/format.ts'
import { browserZone } from '../format/zones.ts'

// Часы тестов экрана (тикет crm-build/35). Проекты в подставных API — в Europe/Kyiv, компьютер CI —
// в UTC: ожидания берут пояс проекта отсюда, а не из часов компьютера.

/** Часы проектов подставного API. */
export const projectClock = createFormat({ ...DEFAULT_FORMAT_SETTINGS, timeZone: 'Europe/Kyiv' })

export const projectToday = (at: Date = new Date()) => todayIn(projectClock.settings.timeZone, at)

/** День через `days` дней от сегодня; экран без проекта и настроек — часы компьютера. */
export function computerDay(days = 0): string {
  const today = Date.parse(`${todayIn(browserZone())}T00:00:00Z`)
  return todayIn('UTC', new Date(today + days * 86_400_000))
}
