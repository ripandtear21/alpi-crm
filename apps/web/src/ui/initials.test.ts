import { describe, expect, it } from 'vitest'
import { initials } from './initials.ts'

// Инициалы для круга аватара и ответственного (тикет crm-pipedrive-look/63): одна функция для
// шапки, карточки канбана и шапки сделки. Берутся только буквы: слово, которое начинается не с
// буквы («(тестовий)», «№2»), пропускается.
describe('initials', () => {
  it.each([
    ['Анна (тестовий)', '', 'А'],
    ['Анна Коваль', '', 'АК'],
    ['Власник', 'owner@example.test', 'В'],
    ['Іван Петренко', 'ivan@example.test', 'ІП'],
    ['  олена   марія  коваль ', 'olena@example.test', 'ОМ'],
    ['(тестовий) Анна Коваль', '', 'АК'],
    ['Менеджер №2', '', 'М'],
    ['Ёлка élan', '', 'ЁÉ'],
  ])('«%s» → %s', (name, email, expected) => {
    expect(initials(name, email)).toBe(expected)
  })

  it.each([
    ['', 'manager@example.test', 'M'],
    ['   ', 'zoe@example.test', 'Z'],
    ['(—) 123', 'anna@example.test', 'A'],
    ['', '1sales@example.test', 'S'],
  ])('имя «%s» без букв → первая буква email %s', (name, email, expected) => {
    expect(initials(name, email)).toBe(expected)
  })

  it('ни в имени, ни в email букв нет — пустая строка', () => {
    expect(initials('(—)')).toBe('')
    expect(initials('', '')).toBe('')
  })
})
