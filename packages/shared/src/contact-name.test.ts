import { describe, expect, it } from 'vitest'
import { hasPhoneOrEmail } from './contact-name.ts'

// Правило «в имени есть телефон или email» (тикеты crm-integrations-api/18 и 21). Имена, телефоны
// и email — выдуманные.

describe('hasPhoneOrEmail', () => {
  it.each([
    '+380 67 765 4321',
    '0677654321',
    '+38 (067) 765-43-21',
    '48 601 234 567',
    '+290 12345',
    'olena@example.com',
    '<Olena.Vyhadana@Example.com>',
    'Олена 067 765 43 21',
    'Олена olena@example.com Вигадана',
    'Група 22.12.2026 10:30, 067 765 43 21',
  ])('«%s» — есть', (name) => {
    expect(hasPhoneOrEmail(name)).toBe(true)
  })

  it.each([
    '',
    'Олена Вигадана',
    'Олена 1985',
    'ТОВ 12345678',
    'Група 5 22.12.2026 10.30-12.30',
    'Іван 2026-12-22 18:00',
    'M@ria',
    "О'Коннор-Мар’яненко (мол.)  +1",
  ])('«%s» — нет', (name) => {
    expect(hasPhoneOrEmail(name)).toBe(false)
  })

  it('ответ не зависит от прошлых вызовов', () => {
    const name = 'Група 22.12.2026 10:30'
    expect([hasPhoneOrEmail(name), hasPhoneOrEmail(name), hasPhoneOrEmail(name)]).toEqual([
      false,
      false,
      false,
    ])
  })

  it('время проверки растёт линейно: строка в 200 000 знаков — доли секунды', () => {
    // Квадратичный перебор занял бы здесь десятки секунд; порог щедрый, для занятой машины.
    for (const part of ['@', '.', '0', ' ', '+', '(', 'a', 'a@', 'a.', '@.', '0 ', '+0', '+ ']) {
      const name = `z${part.repeat(200_000)}`.slice(0, 200_000)
      const started = Date.now()
      hasPhoneOrEmail(name)
      expect(Date.now() - started, part).toBeLessThan(1000)
    }
  }, 60_000)
})
