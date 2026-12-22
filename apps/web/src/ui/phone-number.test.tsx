import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { render } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { PhoneList, PhoneNumber } from './phone-number.tsx'

// Номер телефона целиком на одной строке (тикет crm-build/19). Раскладку happy-dom не считает:
// класс проверяется на элементе, а само правило — по тексту styles/base.css, как в dialog.test.tsx.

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

  it('класс whitespace-nowrap запрещает перенос (styles/base.css)', () => {
    const css = readFileSync(
      fileURLToPath(import.meta.url).replace(/ui[\\/]phone-number\.test\.tsx$/, 'styles/base.css'),
      'utf8',
    )
    expect(css).toMatch(/\.whitespace-nowrap\s*\{\s*white-space:\s*nowrap;\s*\}/)
  })
})
