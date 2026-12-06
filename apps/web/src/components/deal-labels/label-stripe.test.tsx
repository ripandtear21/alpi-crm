import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { axeViolations } from '../filter-menu/axe.ts'
import { dealLabel } from './fake-deal-labels-api.ts'
import { LabelChip } from './label-chip.tsx'
import { LabelStripe } from './label-stripe.tsx'

// Полоска меток на карточке и чип метки (тикет crm-pipedrive-look/01): две метки — два цвета,
// названия в доступном имени и подсказке; метки, которой нет в справочнике, не видно.

const HOT = dealLabel({ name: 'Гарячий клієнт', color: 'red', position: 1 })
const AFTER = dealLabel({ name: 'Після зустрічі', color: 'blue', position: 2 })
const LABELS = [HOT, AFTER]
const GONE = '00000000-0000-4000-9500-00000000dead'

const parts = (stripe: HTMLElement) =>
  [...stripe.querySelectorAll<HTMLElement>('.deal-label-stripe__part')].map(
    (part) => part.dataset.color,
  )

describe('полоска меток', () => {
  it('две метки — два цвета в порядке справочника, названия в доступном имени и подсказке', async () => {
    const view = render(<LabelStripe labelIds={[AFTER.id, HOT.id]} labels={LABELS} />)
    const stripe = screen.getByRole('img', { name: 'Гарячий клієнт, Після зустрічі' })
    expect(parts(stripe)).toEqual(['red', 'blue'])
    expect(stripe.getAttribute('title')).toBe('Гарячий клієнт, Після зустрічі')
    expect(stripe.querySelector('.deal-label--red')).not.toBeNull()
    expect(stripe.querySelector('.deal-label--blue')).not.toBeNull()
    expect(await axeViolations(view.container)).toEqual([])
  })

  it('удалённая из справочника метка не показывается', () => {
    render(<LabelStripe labelIds={[GONE, AFTER.id]} labels={LABELS} />)
    const stripe = screen.getByRole('img', { name: 'Після зустрічі' })
    expect(parts(stripe)).toEqual(['blue'])
  })

  it('нет меток или остались только удалённые — полоски нет', () => {
    const view = render(<LabelStripe labelIds={[GONE]} labels={LABELS} />)
    expect(view.container.innerHTML).toBe('')
    view.rerender(<LabelStripe labelIds={[]} labels={LABELS} />)
    expect(view.container.innerHTML).toBe('')
  })
})

describe('чип метки', () => {
  it('плашка: название и класс цвета', async () => {
    const view = render(<LabelChip label={HOT} />)
    const chip = screen.getByText('Гарячий клієнт').parentElement
    expect(chip?.className).toContain('deal-label-chip--pill')
    expect(chip?.className).toContain('deal-label--red')
    expect(await axeViolations(view.container)).toEqual([])
  })

  it('точка: цветная точка скрыта от чтения с экрана, название — текстом', () => {
    const view = render(<LabelChip label={AFTER} variant="dot" />)
    const dot = view.container.querySelector('.deal-label-chip__dot')
    expect(dot?.getAttribute('aria-hidden')).toBe('true')
    expect(view.container.textContent).toBe('Після зустрічі')
    expect(view.container.querySelector('.deal-label--blue')).not.toBeNull()
  })
})
