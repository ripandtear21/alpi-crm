import { fireEvent } from '@testing-library/react'

/** Быстрый набор: `text` появляется в поле по букве, без пауз. */
export function typeFast(field: HTMLElement, text: string): void {
  for (let end = 1; end <= text.length; end += 1) {
    fireEvent.change(field, { target: { value: text.slice(0, end) } })
  }
}
