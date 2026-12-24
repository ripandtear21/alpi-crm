import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createEvent, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { isPhone, PhoneLink, PhoneList, PhoneNumber } from './phone-number.tsx'

// Номер телефона целиком на одной строке (тикет crm-build/19). Раскладку happy-dom не считает:
// класс проверяется на элементе, а само правило — по тексту styles/base.css, как в dialog.test.tsx.

afterEach(() => vi.restoreAllMocks())

const numbers = (root: HTMLElement) =>
  [...root.querySelectorAll('.whitespace-nowrap')].map((node) => node.textContent)

describe('PhoneNumber', () => {
  it('номер — в международном виде, в элементе без переноса', () => {
    const { container } = render(<PhoneNumber value="+380706000010" />)
    expect(numbers(container)).toEqual(['+380 70 600 0010'])
  })

  it('не номер — как есть, тоже без переноса', () => {
    const { container } = render(<PhoneNumber value="дод. 12 34" />)
    expect(numbers(container)).toEqual(['дод. 12 34'])
  })

  it('raw — номер так, как он хранится', () => {
    const { container } = render(<PhoneNumber value="+380706000010" raw />)
    expect(numbers(container)).toEqual(['+380706000010'])
  })

  it('список: запятая — вне элементов номеров, перенос только после неё', () => {
    const { container } = render(<PhoneList values={['+380706000010', '+380501112233']} />)
    expect(numbers(container)).toEqual(['+380 70 600 0010', '+380 50 111 2233'])
    expect(container.textContent).toBe('+380 70 600 0010, +380 50 111 2233')
  })

  // Тикет crm-pipedrive-look/73: в списках пробелы — только вид, номер копируется как хранится.
  it('ссылка: tel: с номером из базы, вид по группам; выделенный целиком номер копируется без пробелов', () => {
    render(<PhoneLink value="+380706000010" />)
    const link = screen.getByRole('link', { name: '+380 70 600 0010' })
    expect(link.getAttribute('href')).toBe('tel:+380706000010')

    const copy = (selected: string) => {
      vi.spyOn(window, 'getSelection').mockReturnValue({
        toString: () => selected,
      } as unknown as Selection)
      const setData = vi.fn<(type: string, value: string) => void>()
      const event = createEvent.copy(link, { clipboardData: { setData } })
      fireEvent(link, event)
      return { prevented: event.defaultPrevented, copied: setData.mock.calls }
    }
    expect(copy('+380 70 600 0010')).toEqual({
      prevented: true,
      copied: [['text/plain', '+380706000010']],
    })
    // Часть номера или номер вместе с соседними ячейками копирует браузер.
    expect(copy('600 0010')).toEqual({ prevented: false, copied: [] })
    expect(copy('+380 70 600 0010\tОстап')).toEqual({ prevented: false, copied: [] })
  })

  // Тикет crm-pipedrive-look/76: в своих полях встречаются старые данные.
  it.each([
    ['+380671234567', true],
    ['067 123 45 67', true],
    ['(067) 123-45-67', true],
    ['', false],
    ['112', false],
    ['2024-12-01', false],
    ['0671234567 доб. 12', false],
    ['0671234567, 0501234567', false],
    ['javascript:0671234567', false],
    ['0671234567;ext=1', false],
  ])('«%s» — номер целиком: %s', (value, expected) => {
    expect(isPhone(value)).toBe(expected)
  })

  it('номер без «+» показывается как введён (тикет crm-deals/18); в ссылке — без пробелов', () => {
    render(<PhoneLink value="067 123 45 67" />)
    const link = screen.getByRole('link', { name: '067 123 45 67' })
    expect(link.getAttribute('href')).toBe('tel:+380671234567')
  })

  it('класс whitespace-nowrap запрещает перенос (styles/base.css)', () => {
    const css = readFileSync(
      fileURLToPath(import.meta.url).replace(/ui[\\/]phone-number\.test\.tsx$/, 'styles/base.css'),
      'utf8',
    )
    expect(css).toMatch(/\.whitespace-nowrap\s*\{\s*white-space:\s*nowrap;\s*\}/)
  })
})
