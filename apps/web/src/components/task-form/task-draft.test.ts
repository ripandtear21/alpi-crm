import { describe, expect, it } from 'vitest'
import { addMonths, newDraft, nextWorkingDay, withDuration } from './task-draft.ts'

// Тикет crm-pipedrive-look/87: Date.UTC читает год 26 как 1926 — расчёт дней век не подменяет.
describe('дни задачи со старым годом 0026', () => {
  const draft = newDraft({
    today: '2026-12-10',
    typeId: 'type',
    ownerId: 'me',
    links: { deal: null, contacts: [], organization: null },
    startDate: '0026-12-31',
    startTime: '23:30',
  })

  it('конец задачи — в том же веке, год четырьмя цифрами', () => {
    expect(draft).toMatchObject({ endDate: '0027-01-01', endTime: '00:00' })
    expect(withDuration(draft, 15)).toMatchObject({ endDate: '0026-12-31', endTime: '23:45' })
  })

  it('следующий рабочий день и месяцы', () => {
    expect(nextWorkingDay('0026-12-31')).toMatch(/^0027-01-0\d$/)
    expect(addMonths('0026-12-31', 2)).toBe('0027-02-28')
    expect(addMonths('2026-12-31', 2)).toBe('2027-02-28')
  })
})
