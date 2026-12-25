import {
  dayStart,
  type FilterCondition,
  type SavedFilterResponse,
  type SavedFilterVisibility,
} from '@alpi/shared'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { I18nextProvider } from 'react-i18next'
import { describe, expect, it, vi } from 'vitest'
import { browserZone } from '../../format/zones.ts'
import { createI18n } from '../../i18n/index.ts'
import { typePart, typeWhole } from '../date-input/type-date.ts'
import type { FilterOptions } from './condition-row.tsx'
import { fakeFilter, fakeFilterMenuApi, MENU_TEAM } from './fake-filter-menu-api.ts'
import type { FilterMenuApi } from './filter-menu-api.ts'
import { QuickConditions } from './quick-conditions.tsx'
import { type FilterMenuValue, type FilterSelection, selectionQuery } from './selection.ts'

// Строка «Додати умову» (тикет crm-filters/07, пункт 5): быстрые условия поверх выбора меню
// через «І»; «Зберегти як фільтр» отправляет весь выбор одним деревом.

const HOT = fakeFilter({
  name: 'Гарячі ліди',
  conditions: { or: [{ field: 'status', op: 'eq', value: 'open' }] },
})
const AMOUNT: FilterCondition = { field: 'amount', op: 'gt', value: 500 }

function setup(
  selection: FilterSelection,
  visibilities: readonly SavedFilterVisibility[] = ['personal', 'team'],
  { quick = [], options = {} }: { quick?: FilterCondition[]; options?: FilterOptions } = {},
) {
  const api = fakeFilterMenuApi([HOT])
  const values: FilterMenuValue[] = []
  const onSaved = vi.fn<(filter: SavedFilterResponse) => void>()
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <I18nextProvider i18n={createI18n('uk')}>
      <QueryClientProvider client={queryClient}>
        <Harness
          api={api}
          selection={selection}
          visibilities={visibilities}
          values={values}
          onSaved={onSaved}
          quick={quick}
          options={options}
        />
      </QueryClientProvider>
    </I18nextProvider>,
  )
  return { api, values, onSaved }
}

/** Строка с выбором и быстрыми условиями в состоянии; каждое изменение пишется в `values`. */
function Harness({
  api,
  selection,
  visibilities,
  values,
  onSaved,
  quick: initial,
  options,
}: {
  api: FilterMenuApi
  selection: FilterSelection
  visibilities: readonly SavedFilterVisibility[]
  values: FilterMenuValue[]
  onSaved: (filter: SavedFilterResponse) => void
  quick: FilterCondition[]
  options: FilterOptions
}) {
  const [value, setValue] = useState<FilterMenuValue>({ selection, quick: initial })
  return (
    <QuickConditions
      api={api}
      projectId="project-1"
      entity="deals"
      value={value}
      onChange={(quick) => {
        const next = { ...value, quick }
        values.push(next)
        setValue(next)
      }}
      options={options}
      visibilities={visibilities}
      ownTeams={[]}
      onSaved={onSaved}
    />
  )
}

const bar = () => screen.getByRole('group', { name: 'Швидкі умови' })

function addAmountCondition() {
  fireEvent.click(within(bar()).getByRole('button', { name: 'Додати умову' }))
  const row = bar().querySelector('fieldset.filter-condition') as HTMLElement
  fireEvent.change(within(row).getByLabelText('Поле'), { target: { value: 'amount' } })
  fireEvent.change(within(row).getByLabelText('Умова'), { target: { value: 'gt' } })
  fireEvent.change(within(row).getByLabelText('Значення'), { target: { value: '500' } })
}

describe('строка «Додати умову»', () => {
  it('быстрое условие складывается с выбранным фильтром через «І»', async () => {
    const { values } = setup({ kind: 'filter', id: HOT.id })
    expect(within(bar()).queryByRole('button', { name: 'Зберегти як фільтр' })).toBeNull()
    addAmountCondition()
    const last = values.at(-1)
    expect(last?.quick).toEqual([AMOUNT])
    expect(last && selectionQuery(last)).toEqual({ filterId: HOT.id, filter: { and: [AMOUNT] } })

    // Незаполненное условие наружу не уходит.
    fireEvent.click(within(bar()).getByRole('button', { name: 'Додати умову' }))
    expect(values.at(-1)?.quick).toEqual([AMOUNT])
  })

  // Тикет crm-pipedrive-look/87.
  it('дату переписывают: прежнее условие действует, ошибка у поля; дописанная — новое, пустая — снято', () => {
    const { values } = setup({ kind: 'all' })
    fireEvent.click(within(bar()).getByRole('button', { name: 'Додати умову' }))
    const row = bar().querySelector('fieldset.filter-condition') as HTMLElement
    fireEvent.change(within(row).getByLabelText('Поле'), { target: { value: 'createdAt' } })
    fireEvent.change(within(row).getByLabelText('Умова'), { target: { value: 'gt' } })
    const date = within(row).getByLabelText('Значення')
    const at = (day: string) => dayStart(day, browserZone()).toISOString()
    const quick = (day: string) => [{ field: 'createdAt', op: 'gt', value: at(day) }]
    typeWhole(date, '2026-03-10')
    expect(values.at(-1)?.quick).toEqual(quick('2026-03-10'))
    const before = values.length

    typePart(date)
    // Пока печатают — без ошибки; ушли из поля — ошибка.
    expect(within(row).queryByText('Введіть дату повністю або очистьте поле.')).toBeNull()
    fireEvent.blur(date)
    expect(within(row).getByText('Введіть дату повністю або очистьте поле.')).toBeTruthy()
    expect(values).toHaveLength(before)
    expect(within(bar()).queryByRole('button', { name: 'Зберегти як фільтр' })).toBeNull()

    typeWhole(date, '0026-03-11')
    fireEvent.blur(date)
    expect(within(row).getByText('Рік має бути від 1800 до 2999.')).toBeTruthy()
    expect(values).toHaveLength(before)

    typeWhole(date, '2026-03-11')
    expect(values.at(-1)?.quick).toEqual(quick('2026-03-11'))
    expect(within(bar()).getByRole('button', { name: 'Зберегти як фільтр' })).toBeTruthy()
    typeWhole(date, '')
    expect(values.at(-1)?.quick).toEqual([])
  })

  // Тикет crm-deals/19: 201-я метка молча снимала условие, и список показывал все сделки.
  it('телефон без цифр: прежнее условие действует, ошибка у поля; цифры — новое, пустое — снято (тикет crm-filters/43)', () => {
    const phone: FilterCondition = { field: 'contact.phone', op: 'contains', value: '067' }
    const { values } = setup({ kind: 'all' }, undefined, { quick: [phone] })
    const input = screen.getByLabelText('Значення')
    for (const text of ['олена', '+']) {
      fireEvent.change(input, { target: { value: text } })
      // Номер начинают и с «+»: пока поле не покинули, ошибки нет.
      expect(screen.queryByText('Введіть хоча б одну цифру номера.')).toBeNull()
      fireEvent.blur(input)
      expect(screen.getByText('Введіть хоча б одну цифру номера.')).toBeTruthy()
      // Условие не снято: иначе список и «вибрати всі за фільтром» взяли бы все сделки.
      expect(values).toEqual([])
      expect(screen.queryByRole('button', { name: 'Зберегти як фільтр' })).toBeNull()
    }
    fireEvent.change(input, { target: { value: '+38' } })
    fireEvent.blur(input)
    expect(screen.queryByText('Введіть хоча б одну цифру номера.')).toBeNull()
    expect(values.at(-1)?.quick).toEqual([{ ...phone, value: '+38' }])
    fireEvent.change(input, { target: { value: '' } })
    expect(values.at(-1)?.quick).toEqual([])
  })

  it('201-е значение: прежнее условие действует, причина видна; лишнее сняли — условие новое', () => {
    const ids = Array.from(
      { length: 201 },
      (_, n) => `00000000-0000-4000-9900-${String(n).padStart(12, '0')}`,
    )
    const condition: FilterCondition = { field: 'labels', op: 'in', value: ids.slice(0, 200) }
    const { values } = setup({ kind: 'all' }, undefined, {
      quick: [condition],
      options: {
        labels: ids.map((value, n) => ({ value, label: `Мітка ${n + 1}`, color: 'red' })),
      },
    })
    const check = (n: number) =>
      fireEvent.click(within(bar()).getByRole('checkbox', { name: `Мітка ${n}` }))
    check(201)
    expect(values).toEqual([])
    expect(within(bar()).getByRole('alert').textContent).toBe(
      'Забагато значень в одній умові: можна вибрати не більше 200.',
    )
    // Сохранилось бы прежнее условие, а не то, что на экране.
    expect(within(bar()).queryByRole('button', { name: 'Зберегти як фільтр' })).toBeNull()

    check(1)
    expect(within(bar()).queryByRole('alert')).toBeNull()
    expect(values.at(-1)?.quick).toEqual([{ ...condition, value: ids.slice(1) }])
  })

  it('«Зберегти як фільтр» отправляет одно дерево: фильтр и быстрое условие', async () => {
    const { api, onSaved } = setup({ kind: 'filter', id: HOT.id })
    addAmountCondition()
    fireEvent.click(await within(bar()).findByRole('button', { name: 'Зберегти як фільтр' }))
    const form = await screen.findByRole('form', { name: 'Зберегти фільтр' })
    const visibility = within(form).getByLabelText('Хто бачить') as HTMLSelectElement
    expect(Array.from(visibility.options, (o) => o.textContent)).toEqual([
      'Тільки я',
      'Моя команда',
    ])
    fireEvent.change(within(form).getByLabelText('Назва'), { target: { value: 'Великі гарячі' } })
    fireEvent.change(visibility, { target: { value: 'team' } })
    fireEvent.click(within(form).getByRole('button', { name: 'Зберегти' }))

    await waitFor(() => expect(onSaved).toHaveBeenCalledOnce())
    expect(api.calls).toEqual([
      {
        method: 'POST',
        path: '/filters',
        body: {
          type: 'deals',
          name: 'Великі гарячі',
          visibility: 'team',
          conditions: { and: [HOT.conditions, AMOUNT] },
        },
      },
    ])
    expect(onSaved.mock.calls[0]?.[0]).toMatchObject({ name: 'Великі гарячі' })
  })

  it('команда и быстрое условие — одно дерево с owner in_team', async () => {
    const { api, onSaved } = setup({ kind: 'team', teamId: MENU_TEAM.id }, ['personal'])
    addAmountCondition()
    fireEvent.click(await within(bar()).findByRole('button', { name: 'Зберегти як фільтр' }))
    const form = await screen.findByRole('form', { name: 'Зберегти фільтр' })
    fireEvent.change(within(form).getByLabelText('Назва'), { target: { value: 'Франч' } })
    fireEvent.click(within(form).getByRole('button', { name: 'Зберегти' }))
    await waitFor(() => expect(onSaved).toHaveBeenCalledOnce())
    expect(api.calls[0]?.body).toEqual({
      type: 'deals',
      name: 'Франч',
      visibility: 'personal',
      conditions: { and: [{ field: 'owner', op: 'in_team', value: MENU_TEAM.id }, AMOUNT] },
    })
  })

  it('без названия не сохраняет', async () => {
    const { api } = setup({ kind: 'all' })
    addAmountCondition()
    fireEvent.click(await within(bar()).findByRole('button', { name: 'Зберегти як фільтр' }))
    const form = await screen.findByRole('form', { name: 'Зберегти фільтр' })
    fireEvent.click(within(form).getByRole('button', { name: 'Зберегти' }))
    expect(await within(form).findByText('Вкажіть назву фільтра.')).toBeTruthy()
    expect(api.calls).toEqual([])
  })
})
