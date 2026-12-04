import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { I18nextProvider } from 'react-i18next'
import { describe, expect, it } from 'vitest'
import { createI18n } from '../../i18n/index.ts'
import { axeViolations } from './axe.ts'
import { fakeFilter, fakeFilterMenuApi } from './fake-filter-menu-api.ts'
import type { FilterMenuApi } from './filter-menu-api.ts'
import { PinnedFilters } from './pinned-filters.tsx'
import type { FilterSelection } from './selection.ts'

// Строка закреплённых фильтров (тикет crm-filters/07, пункт 3): порядок пользователя, выбор
// нажатием, перетаскивание и Ctrl + стрелка отправляют новый порядок.

const HOT = fakeFilter({ name: 'Гарячі ліди' })
const BIG = fakeFilter({ name: 'Великі угоди' })
const LOST = fakeFilter({ name: 'Усі програні', canEdit: false })
const LONELY = fakeFilter({ name: 'Не закріплений' })

function setup(initial: FilterSelection = { kind: 'all' }) {
  const api = fakeFilterMenuApi([HOT, BIG, LOST, LONELY])
  // Закреплены в порядке пользователя: «Великі угоди», «Усі програні», «Гарячі ліди».
  api.pinIds.push(BIG.id, LOST.id, HOT.id)
  const selections: FilterSelection[] = []
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <I18nextProvider i18n={createI18n('uk')}>
      <QueryClientProvider client={queryClient}>
        <Harness api={api} initial={initial} selections={selections} />
      </QueryClientProvider>
    </I18nextProvider>,
  )
  return { api, selections, user: userEvent.setup() }
}

/** Строка с выбором в состоянии, как у экрана; каждый выбор пишется в `selections`. */
function Harness({
  api,
  initial,
  selections,
}: {
  api: FilterMenuApi
  initial: FilterSelection
  selections: FilterSelection[]
}) {
  const [selection, setSelection] = useState<FilterSelection>(initial)
  return (
    <PinnedFilters
      api={api}
      projectId="project-1"
      type="deals"
      selection={selection}
      onSelect={(next) => {
        selections.push(next)
        setSelection(next)
      }}
    />
  )
}

const bar = () => screen.findByRole('toolbar', { name: 'Закріплені фільтри' })
async function names() {
  return within(await bar())
    .getAllByRole('button')
    .map((button) => button.textContent)
}

describe('строка закреплённых фильтров', () => {
  it('показывает закреплённые по порядку пользователя, незакреплённых нет', async () => {
    setup()
    await waitFor(async () =>
      expect(await names()).toEqual(['Великі угоди', 'Усі програні', 'Гарячі ліди']),
    )
  })

  it('нажатие выбирает фильтр, выбранный подсвечен', async () => {
    const { user, selections } = setup({ kind: 'filter', id: BIG.id })
    const toolbar = await bar()
    const big = await within(toolbar).findByRole('button', { name: 'Великі угоди' })
    expect(big.getAttribute('aria-pressed')).toBe('true')
    await user.click(within(toolbar).getByRole('button', { name: 'Гарячі ліди' }))
    expect(selections).toEqual([{ kind: 'filter', id: HOT.id }])
    expect(
      within(toolbar).getByRole('button', { name: 'Гарячі ліди' }).getAttribute('aria-pressed'),
    ).toBe('true')
    expect(big.getAttribute('aria-pressed')).toBe('false')
  })

  it('перетаскивание отправляет новый порядок', async () => {
    const { api } = setup()
    const toolbar = await bar()
    const hot = await within(toolbar).findByRole('button', { name: 'Гарячі ліди' })
    const big = within(toolbar).getByRole('button', { name: 'Великі угоди' })
    expect(hot.getAttribute('draggable')).toBe('true')
    // «Гарячі ліди» — на место первого.
    fireEvent.dragStart(hot)
    fireEvent.dragOver(big)
    fireEvent.drop(big)
    fireEvent.dragEnd(hot)
    await waitFor(() =>
      expect(api.calls).toEqual([
        {
          method: 'PUT',
          path: '/filter-pins/order?type=deals',
          body: { filterIds: [HOT.id, BIG.id, LOST.id] },
        },
      ]),
    )
    await waitFor(async () =>
      expect(await names()).toEqual(['Гарячі ліди', 'Великі угоди', 'Усі програні']),
    )
  })

  it('клавиатура: стрелки по фильтрам, Enter выбирает, Ctrl + стрелка переносит', async () => {
    const { api, user, selections } = setup()
    const toolbar = await bar()
    const big = await within(toolbar).findByRole('button', { name: 'Великі угоди' })
    // В порядке Tab — одна кнопка строки.
    expect(big.tabIndex).toBe(0)
    expect(within(toolbar).getByRole('button', { name: 'Гарячі ліди' }).tabIndex).toBe(-1)
    big.focus()
    await user.keyboard('{ArrowRight}')
    expect(document.activeElement).toBe(
      within(toolbar).getByRole('button', { name: 'Усі програні' }),
    )
    await user.keyboard('{Enter}')
    expect(selections).toEqual([{ kind: 'filter', id: LOST.id }])

    await user.keyboard('{Control>}{ArrowLeft}{/Control}')
    await waitFor(() =>
      expect(api.calls.at(-1)).toEqual({
        method: 'PUT',
        path: '/filter-pins/order?type=deals',
        body: { filterIds: [LOST.id, BIG.id, HOT.id] },
      }),
    )
    await waitFor(async () =>
      expect(await names()).toEqual(['Усі програні', 'Великі угоди', 'Гарячі ліди']),
    )
    // Фокус остаётся на перенесённом фильтре.
    expect(document.activeElement).toBe(
      within(toolbar).getByRole('button', { name: 'Усі програні' }),
    )
  })

  it('axe: строка с закреплёнными — без нарушений', async () => {
    setup({ kind: 'filter', id: HOT.id })
    // Сначала строка должна показать фильтры: пустая страница прошла бы axe и так.
    const toolbar = await bar()
    await within(toolbar).findByRole('button', { name: 'Гарячі ліди' })
    expect(await axeViolations(toolbar.parentElement as Element)).toEqual([])
  })

  it('отказ порядка — сообщение и прежний порядок', async () => {
    const { api } = setup()
    const toolbar = await bar()
    const hot = await within(toolbar).findByRole('button', { name: 'Гарячі ліди' })
    api.failNext('PIN_ORDER_MISMATCH')
    fireEvent.dragStart(hot)
    fireEvent.drop(within(toolbar).getByRole('button', { name: 'Великі угоди' }))
    expect(await screen.findByText('Не вдалося змінити порядок закріплених фільтрів.')).toBeTruthy()
    await waitFor(async () =>
      expect(await names()).toEqual(['Великі угоди', 'Усі програні', 'Гарячі ліди']),
    )
  })
})
