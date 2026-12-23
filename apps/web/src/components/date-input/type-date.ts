import { fireEvent } from '@testing-library/react'

// Только для тестов: ввод даты и времени, как его видит страница в браузере. happy-dom не
// выставляет validity.badInput и не принимает год из пяти цифр, а Chromium отдаёт «20265-12-23»
// как есть. У недописанного поля value — '', а badInput — true; ввод части в пустое поле
// значение не меняет, и событие input ничего не сообщает — остаются клавиши.

function setInput(input: HTMLElement, value: string, badInput: boolean) {
  let current = value
  Object.defineProperty(input, 'validity', { value: { badInput }, configurable: true })
  Object.defineProperty(input, 'value', {
    get: () => current,
    set: (next: string) => {
      current = next
    },
    configurable: true,
  })
  fireEvent.input(input)
  fireEvent.keyUp(input, { key: '1' })
}

/** Стереть или ввести только часть даты или времени. */
export const typePart = (input: HTMLElement) => setInput(input, '', true)

/** Дописать значение целиком; '' — очистить поле. */
export const typeWhole = (input: HTMLElement, value: string) => setInput(input, value, false)
