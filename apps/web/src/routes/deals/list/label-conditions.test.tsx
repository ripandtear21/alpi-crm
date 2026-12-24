import {
  type ConditionEntity,
  type FilterCondition,
  type FilterGroup,
  parseFilter,
} from '@alpi/shared'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { afterEach, describe, expect, it } from 'vitest'
import { DealLabelsApiProvider } from '../../../components/deal-labels/deal-labels-api.tsx'
import {
  dealLabel,
  fakeDealLabelsApi,
} from '../../../components/deal-labels/fake-deal-labels-api.ts'
import { axeViolations } from '../../../components/filter-menu/axe.ts'
import { objectOf } from '../../../components/filter-menu/condition-row.tsx'
import { fakeFilter } from '../../../components/filter-menu/fake-filter-menu-api.ts'
import { fakeProjectsApi } from '../../../components/project-switcher/fake-projects-api.ts'
import { FormatProvider } from '../../../format/format-provider.tsx'
import { createI18n } from '../../../i18n/index.ts'
import { createAppRouter } from '../../../router.tsx'
import { fakeAuthApi } from '../../auth/fake-auth-api.ts'
import { fakeHistoryApi } from '../../settings/history/fake-history-api.ts'
import { HistoryApiProvider } from '../../settings/history/history-api.tsx'
import { fakeDealsApi } from '../fake-deals-api.ts'
import { type FakeListsApi, fakeDealRow, fakeListsApi, LIST_ME } from './fake-lists-api.ts'
import { FilterEditor } from './filter-editor.tsx'

// Поле «Мітки» в редакторе фильтра и колонка «Мітки» в списке сделок (тикет
// crm-pipedrive-look/27): восемь операторов набора меток с подписями uk, выбор меток чипами,
// удалённая после сохранения метка — «видалена мітка»; колонка — чипы меток строки, без
// сортировки. Язык условий и компилятор — тикет 44. Настоящее дерево маршрутов, подставные API.

const HOT = dealLabel({ id: '00000000-0000-4000-9800-000000000001', name: 'Гаряча', color: 'red' })
const VIP = dealLabel({
  id: '00000000-0000-4000-9800-000000000002',
  name: 'VIP',
  color: 'purple',
  position: 2,
})
const GONE = '00000000-0000-4000-9800-0000000000ff'

afterEach(() => {
  cleanup()
  window.localStorage.clear()
})

/** Сущность открытого экрана: по ней addCondition находит объект поля. */
let entity: ConditionEntity = 'deals'

async function renderAt(path: string, lists: FakeListsApi, labels = [HOT, VIP]) {
  entity = path.startsWith('/contacts') ? 'contacts' : 'deals'
  const queryClient = new QueryClient()
  const router = createAppRouter({
    history: createMemoryHistory({ initialEntries: [path] }),
    auth: fakeAuthApi(),
    projects: fakeProjectsApi(),
    lists,
    deals: fakeDealsApi(),
    queryClient,
  })
  render(
    <I18nextProvider i18n={createI18n('uk')}>
      <QueryClientProvider client={queryClient}>
        <HistoryApiProvider api={fakeHistoryApi()}>
          <DealLabelsApiProvider api={fakeDealLabelsApi({ labels })}>
            <RouterProvider router={router} />
          </DealLabelsApiProvider>
        </HistoryApiProvider>
      </QueryClientProvider>
    </I18nextProvider>,
  )
  await screen.findByRole('heading', { level: 1 })
}

/** «+ Новий фільтр» меню «Фільтр». */
async function openNew(): Promise<HTMLElement> {
  fireEvent.click(await screen.findByRole('button', { name: /^Фільтр: / }))
  fireEvent.click(await screen.findByRole('button', { name: '+ Новий фільтр' }))
  return screen.findByRole('dialog', { name: 'Новий фільтр' })
}

/**
 * Новая строка условия в блоке «ВСЕ» (первая «Додати умову» окна) с полем `field` и оператором
 * `op`: сначала объект поля — в выборе поля только поля объекта (тикет crm-pipedrive-look/65).
 */
function addCondition(panel: HTMLElement, field: string, op: string): HTMLElement {
  const add = within(panel).getAllByRole('button', { name: 'Додати умову' })
  fireEvent.click(add[0] as HTMLElement)
  const rows = panel.querySelectorAll<HTMLElement>('fieldset.filter-condition')
  const row = rows[rows.length - 1] as HTMLElement
  fireEvent.change(within(row).getByLabelText("Об'єкт"), {
    target: { value: objectOf(entity, field) },
  })
  fireEvent.change(within(row).getByLabelText('Поле'), { target: { value: field } })
  fireEvent.change(within(row).getByLabelText('Умова'), { target: { value: op } })
  return row
}

/** Дерево последней выдачи списка после «Застосувати». */
async function appliedFilter(api: FakeListsApi, panel: HTMLElement): Promise<FilterGroup> {
  fireEvent.click(within(panel).getByRole('button', { name: 'Застосувати' }))
  expect(screen.queryByText('Заповніть значення в усіх умовах.')).toBeNull()
  let found: FilterGroup = { and: [] }
  await waitFor(() => {
    const call = api.calls.filter((c) => c.method === 'page').at(-1)
    found = (call?.value as { filter?: FilterGroup } | undefined)?.filter ?? { and: [] }
    expect('and' in found && found.and.length).toBeGreaterThan(0)
  })
  return found
}

describe('поле «Мітки» в редакторе фильтра (crm-pipedrive-look/27)', { timeout: 60_000 }, () => {
  it('восемь операторов с подписями uk; выбор меток чипами; дерево принимает parseFilter', async () => {
    const api = fakeListsApi()
    await renderAt('/deals/list', api)
    const panel = await openNew()

    const first = addCondition(panel, 'labels', 'eq')
    const field = within(first).getByLabelText('Поле') as HTMLSelectElement
    expect(field.selectedOptions[0]?.textContent).toBe('Мітки')
    const object = within(first).getByLabelText("Об'єкт") as HTMLSelectElement
    expect(object.selectedOptions[0]?.textContent).toBe('Угода')
    const ops = within(first).getByLabelText('Умова') as HTMLSelectElement
    expect(Array.from(ops.options, (o) => o.textContent)).toEqual([
      'є',
      'не є',
      'є всі',
      'немає всіх',
      'є будь-яка з',
      'немає жодної з',
      'порожньо',
      'не порожньо',
    ])

    // «Мітки = Гаряча» (приёмка spec.md): метка — флажок с чипом метки.
    fireEvent.click(await within(first).findByRole('checkbox', { name: 'Гаряча' }))
    expect(first.querySelector('.deal-label-chip.deal-label--red')).not.toBeNull()
    const pick = (op: string, names: string[]) => {
      const row = addCondition(panel, 'labels', op)
      for (const name of names) fireEvent.click(within(row).getByRole('checkbox', { name }))
      return row
    }
    pick('neq', ['VIP'])
    pick('contains', ['Гаряча', 'VIP'])
    pick('not_contains', ['VIP'])
    pick('in', ['Гаряча', 'VIP'])
    pick('not_in', ['Гаряча'])
    const empty = pick('empty', [])
    expect(within(empty).queryByRole('checkbox')).toBeNull()
    pick('not_empty', [])
    expect(await axeViolations(panel)).toEqual([])

    const filter = await appliedFilter(api, panel)
    expect(parseFilter('deals', filter)).toMatchObject({ ok: true })
    expect((filter as { and: FilterCondition[] }).and).toEqual([
      { field: 'labels', op: 'eq', value: [HOT.id] },
      { field: 'labels', op: 'neq', value: [VIP.id] },
      { field: 'labels', op: 'contains', value: [HOT.id, VIP.id] },
      { field: 'labels', op: 'not_contains', value: [VIP.id] },
      { field: 'labels', op: 'in', value: [HOT.id, VIP.id] },
      { field: 'labels', op: 'not_in', value: [HOT.id] },
      { field: 'labels', op: 'empty' },
      { field: 'labels', op: 'not_empty' },
    ])
  })

  it('смена оператора с выбранными метками сохраняет выбор; снятая последняя — без значения', async () => {
    const api = fakeListsApi()
    await renderAt('/deals/list', api)
    const panel = await openNew()
    const row = addCondition(panel, 'labels', 'in')
    fireEvent.click(await within(row).findByRole('checkbox', { name: 'VIP' }))
    fireEvent.change(within(row).getByLabelText('Умова'), { target: { value: 'eq' } })
    expect((within(row).getByRole('checkbox', { name: 'VIP' }) as HTMLInputElement).checked).toBe(
      true,
    )
    fireEvent.click(within(row).getByRole('checkbox', { name: 'VIP' }))
    fireEvent.click(within(panel).getByRole('button', { name: 'Застосувати' }))
    expect(await screen.findByText('Заповніть значення в усіх умовах.')).toBeTruthy()
  })

  it('справочник длиннее 20 меток — поиск по названию; выбранные до поиска остаются в значении', async () => {
    const many = Array.from({ length: 19 }, (_, i) =>
      dealLabel({ name: `Мітка ${i + 1}`, position: i + 10 }),
    )
    const api = fakeListsApi()
    await renderAt('/deals/list', api, [HOT, VIP, ...many])
    const panel = await openNew()
    const row = addCondition(panel, 'labels', 'in')
    fireEvent.click(await within(row).findByRole('checkbox', { name: 'VIP' }))
    const search = within(row).getByRole('searchbox', { name: 'Пошук мітки' })
    fireEvent.change(search, { target: { value: 'гаряч' } })
    await waitFor(() => expect(within(row).getAllByRole('checkbox')).toHaveLength(1))
    fireEvent.click(within(row).getByRole('checkbox', { name: 'Гаряча' }))
    fireEvent.change(search, { target: { value: 'xyz' } })
    expect(await within(row).findByText('Мітку не знайдено.')).toBeTruthy()
    const filter = await appliedFilter(api, panel)
    expect((filter as { and: FilterCondition[] }).and).toEqual([
      { field: 'labels', op: 'in', value: [HOT.id, VIP.id] },
    ])
  })

  it.each([
    {
      language: 'uk' as const,
      apply: 'Застосувати',
      text: 'Забагато значень в одній умові: можна вибрати не більше 200.',
    },
    {
      language: 'ru' as const,
      apply: 'Применить',
      text: 'Слишком много значений в одном условии: можно выбрать не больше 200.',
    },
  ])(
    '201 метка в условии — сообщение о пределе, а не «заповніть значення» ($language)',
    async ({ language, apply, text }) => {
      const many = Array.from({ length: 201 }, (_, i) =>
        dealLabel({ name: `Мітка ${i + 1}`, position: i + 1 }),
      )
      const filter = { and: [{ field: 'labels', op: 'in', value: many.map((label) => label.id) }] }
      render(
        <I18nextProvider i18n={createI18n(language)}>
          <QueryClientProvider client={new QueryClient()}>
            <FormatProvider>
              <FilterEditor
                entity="deals"
                open
                value={filter as FilterGroup}
                options={{
                  labels: many.map((l) => ({ value: l.id, label: l.name, color: l.color })),
                }}
                onApply={() => {
                  throw new Error('фильтр сверх предела применён')
                }}
                onClose={() => {}}
                onSave={async () => {}}
              />
            </FormatProvider>
          </QueryClientProvider>
        </I18nextProvider>,
      )
      fireEvent.click(screen.getByRole('button', { name: apply }))
      expect((await screen.findByRole('alert')).textContent).toBe(text)
      // Одну сняли — сообщение ушло.
      fireEvent.click(screen.getByRole('checkbox', { name: 'Мітка 201' }))
      expect(screen.queryByRole('alert')).toBeNull()
    },
  )

  it('контакты: «Угода: Мітки» с метками проекта', async () => {
    const api = fakeListsApi()
    await renderAt('/contacts', api)
    const panel = await openNew()
    const row = addCondition(panel, 'deal.labels', 'in')
    // Объект «Угода», поле «Мітки»; полная подпись «Угода: Мітки» — в подписи строки условия.
    const object = within(row).getByLabelText("Об'єкт") as HTMLSelectElement
    expect(object.selectedOptions[0]?.textContent).toBe('Угода')
    const field = within(row).getByLabelText('Поле') as HTMLSelectElement
    expect(field.selectedOptions[0]?.textContent).toBe('Мітки')
    expect(row.querySelector(':scope > legend')?.textContent).toBe('Угода: Мітки')
    fireEvent.click(await within(row).findByRole('checkbox', { name: 'Гаряча' }))
    const filter = await appliedFilter(api, panel)
    expect((filter as { and: FilterCondition[] }).and).toContainEqual({
      field: 'deal.labels',
      op: 'in',
      value: [HOT.id],
    })
  })

  it('метка, удалённая после сохранения фильтра, — «видалена мітка», без id', async () => {
    const api = fakeListsApi()
    api.menu.saved.push(
      fakeFilter({
        name: 'Гарячі',
        conditions: { and: [{ field: 'labels', op: 'in', value: [HOT.id, GONE] }] },
      }),
    )
    await renderAt('/deals/list', api)
    fireEvent.click(await screen.findByRole('button', { name: /^Фільтр: / }))
    fireEvent.click(await screen.findByRole('tab', { name: 'Фільтри' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Змінити «Гарячі»' }))
    const panel = await screen.findByRole('dialog', { name: 'Редагувати фільтр «Гарячі»' })
    const hot = (await within(panel).findByRole('checkbox', { name: 'Гаряча' })) as HTMLInputElement
    const gone = within(panel).getByRole('checkbox', { name: 'видалена мітка' }) as HTMLInputElement
    expect(hot.checked).toBe(true)
    expect(gone.checked).toBe(true)
    expect((within(panel).getByRole('checkbox', { name: 'VIP' }) as HTMLInputElement).checked).toBe(
      false,
    )
    expect(within(panel).queryByText(GONE)).toBeNull()
  })
})

describe('колонка «Мітки» списка сделок (crm-pipedrive-look/27)', { timeout: 60_000 }, () => {
  it('чипы меток строки в порядке справочника; без сортировки; без нарушений axe', async () => {
    window.localStorage.setItem(
      `alpi.list.columns.${LIST_ME.id}.deals`,
      JSON.stringify(['title', 'labels']),
    )
    const api = fakeListsApi({
      deals: [
        fakeDealRow({ title: 'Угода з мітками', labelIds: [VIP.id, HOT.id, GONE] }),
        fakeDealRow({ title: 'Угода без міток' }),
      ],
    })
    await renderAt('/deals/list', api)
    const table = await screen.findByRole('table')
    const header = within(table).getByRole('columnheader', { name: 'Мітки' })
    expect(header.getAttribute('aria-sort')).toBeNull()
    expect(within(header).queryByRole('button')).toBeNull()

    const row = (await within(table).findByText('Угода з мітками')).closest('tr') as HTMLElement
    await waitFor(() =>
      expect(
        Array.from(row.querySelectorAll('.deal-label-chip'), (chip) => chip.textContent),
      ).toEqual(['Гаряча', 'VIP']),
    )
    expect(row.querySelector('.deal-label--purple')).not.toBeNull()
    const bare = within(table).getByText('Угода без міток').closest('tr') as HTMLElement
    expect(bare.querySelector('.deal-label-chip')).toBeNull()
    expect(await axeViolations(table)).toEqual([])
  })
})
