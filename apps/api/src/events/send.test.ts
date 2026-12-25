import { expect, it } from 'vitest'
import { storedResponseBody } from './send.ts'

// Тело ответа автоматизации, которое хранится в попытке (тикет crm-build/43). Данные выдуманные.

it('символ с кодом 0 в ответе автоматизации убирается, остальной текст остаётся', () => {
  expect(storedResponseBody([Buffer.from('при\u0000нято'), Buffer.from('\u0000')])).toBe('принято')
})
