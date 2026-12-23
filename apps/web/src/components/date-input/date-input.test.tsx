import { DATE_YEAR_MAX, DATE_YEAR_MIN } from '@alpi/shared'
import { cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react'
import { useState } from 'react'
import { I18nextProvider } from 'react-i18next'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createI18n, type Language } from '../../i18n/index.ts'
import { DateInput, UNFINISHED, useDateProblem } from './date-input.tsx'
import { typePart, typeWhole } from './type-date.ts'

// Поле даты и времени (тикет crm-pipedrive-look/87): недописанное — не пустое.

afterEach(cleanup)

function Harness({
  initial,
  type,
  onValue,
}: {
  initial: string
  type: 'date' | 'time'
  onValue: (value: string) => void
}) {
  const [value, setValue] = useState(initial)
  return (
    <DateInput
      type={type}
      aria-label="Дата"
      value={value}
      onValue={(next) => {
        onValue(next)
        setValue(next)
      }}
    />
  )
}

function renderInput(initial: string, type: 'date' | 'time' = 'date') {
  const onValue = vi.fn<(value: string) => void>()
  render(<Harness initial={initial} type={type} onValue={onValue} />)
  return { onValue, input: screen.getByLabelText<HTMLInputElement>('Дата') }
}

describe('поле даты и времени', () => {
  it('стёрта часть даты — UNFINISHED, а не пустое; дописана — значение', () => {
    const { onValue, input } = renderInput('2026-11-25')
    typePart(input)
    expect(onValue.mock.calls).toEqual([[UNFINISHED]])
    expect(input.value).toBe('')
    typeWhole(input, '2026-11-26')
    expect(onValue).toHaveBeenLastCalledWith('2026-11-26')
  })

  it('часть даты в пустом поле видна по клавишам: событий ввода браузер не даёт', () => {
    const { onValue, input } = renderInput('')
    typePart(input)
    expect(onValue.mock.calls).toEqual([[UNFINISHED]])
    // Стёрли и эту часть: поле снова пустое.
    typeWhole(input, '')
    expect(onValue).toHaveBeenLastCalledWith('')
  })

  it('очищено целиком — пустое; время — так же', () => {
    const { onValue, input } = renderInput('09:30', 'time')
    typeWhole(input, '')
    expect(onValue.mock.calls).toEqual([['']])
    typePart(input)
    expect(onValue).toHaveBeenLastCalledWith(UNFINISHED)
  })

  it('проход фокуса без ввода значение не меняет', () => {
    const { onValue, input } = renderInput('2026-11-25')
    fireEvent.keyDown(input, { key: 'Tab' })
    fireEvent.keyUp(input, { key: 'Tab' })
    fireEvent.blur(input)
    expect(onValue).not.toHaveBeenCalled()
  })
})

describe('текст ошибки', () => {
  function problemsOf(language: Language) {
    const i18n = createI18n(language)
    return renderHook(useDateProblem, {
      wrapper: ({ children }) => <I18nextProvider i18n={i18n}>{children}</I18nextProvider>,
    }).result.current
  }

  it.each([
    ['uk', 'Введіть дату повністю або очистьте поле.', 'Рік має бути від'],
    ['ru', 'Введите дату полностью или очистите поле.', 'Год должен быть от'],
  ] as const)(
    '%s: недописанная дата, год 0026 и 20265 — с границами из shared',
    (language, unfinished, year) => {
      const problem = problemsOf(language)
      expect(problem('date', UNFINISHED)).toBe(unfinished)
      for (const day of ['0026-12-23', '20265-12-23']) {
        expect(problem('date', day)).toContain(year)
        expect(problem('date', day)).toContain(String(DATE_YEAR_MIN))
        expect(problem('date', day)).toContain(String(DATE_YEAR_MAX))
      }
    },
  )

  it.each([
    ['uk', 'Введіть дату й час повністю.', 'Рік має бути від'],
    ['ru', 'Введите дату и время полностью.', 'Год должен быть от'],
  ] as const)('%s: дата и время — недописано, год 0026 и 20265', (language, unfinished, year) => {
    const problem = problemsOf(language)
    expect(problem('datetime-local', UNFINISHED)).toBe(unfinished)
    expect(problem('datetime-local', '0026-12-23T09:30')).toContain(year)
    expect(problem('datetime-local', '20265-12-23T09:30')).toContain(year)
    expect(problem('datetime-local', '2026-12-23T09:30')).toBeNull()
    expect(problem('datetime-local', '')).toBeNull()
  })

  it('пустое, годное и прежнее значение записи — не ошибка', () => {
    const problem = problemsOf('uk')
    expect(problem('date', '')).toBeNull()
    expect(problem('date', '1931-05-05')).toBeNull()
    expect(problem('time', '09:30')).toBeNull()
    expect(problem('date', '0026-12-23', '0026-12-23')).toBeNull()
  })
})
