import { fireEvent, render, screen, within } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { describe, expect, it } from 'vitest'
import { createI18n } from '../../i18n/index.ts'
import { axeViolations } from '../filter-menu/axe.ts'
import { dealLabel } from './fake-deal-labels-api.ts'
import { LabelChip } from './label-chip.tsx'
import { LabelChips } from './label-chips.tsx'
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

describe('много меток (тикет crm-fields/10)', () => {
  const many = Array.from({ length: 100 }, (_, i) =>
    dealLabel({ name: `Мітка ${i + 1}`, position: i + 1 }),
  )
  const ids = many.map((label) => label.id)

  it('полоска — цвета первых десяти и «ще 90»; в имени и подсказке — все сто; ровно десять — без «ще»', async () => {
    const tree = (count: number) => (
      <I18nextProvider i18n={createI18n('uk')}>
        <LabelStripe labelIds={ids.slice(0, count)} labels={many} />
      </I18nextProvider>
    )
    const view = render(tree(100))
    const names = many.map((label) => label.name).join(', ')
    const stripe = screen.getByRole('img', { name: names })
    expect(parts(stripe)).toHaveLength(10)
    expect(stripe.getAttribute('title')).toBe(names)
    expect(view.container.textContent).toBe('ще 90')
    expect(await axeViolations(view.container)).toEqual([])

    view.rerender(tree(10))
    expect(parts(screen.getByRole('img'))).toHaveLength(10)
    expect(view.container.textContent).toBe('')
  })

  it('чипы — первые десять и «ще 90», которая раскрывает все и сворачивает обратно', async () => {
    const view = render(
      <I18nextProvider i18n={createI18n('uk')}>
        <LabelChips labels={many} label="Мітки" />
      </I18nextProvider>,
    )
    const list = screen.getByRole('list', { name: 'Мітки' })
    const chips = () => list.querySelectorAll('.deal-label-chip').length
    expect(chips()).toBe(10)
    const more = within(list).getByRole('button', { name: 'ще 90' })
    expect(more.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(more)
    expect(chips()).toBe(100)
    expect(await axeViolations(view.container)).toEqual([])
    fireEvent.click(within(list).getByRole('button', { name: 'Згорнути', expanded: true }))
    expect(chips()).toBe(10)
  })

  it('десять меток — чипы без кнопки', () => {
    render(<LabelChips labels={many.slice(0, 10)} />)
    expect(screen.getAllByRole('listitem')).toHaveLength(10)
    expect(screen.queryByRole('button')).toBeNull()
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
