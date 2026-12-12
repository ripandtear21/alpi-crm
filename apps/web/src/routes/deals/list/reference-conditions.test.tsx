import type { ConditionEntity, FilterCondition } from '@alpi/shared'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { afterEach, describe, expect, it } from 'vitest'
import { objectOf } from '../../../components/filter-menu/condition-row.tsx'
import {
  fakeFilter,
  MENU_ORGANIZATION,
  MENU_PRODUCT,
  MENU_TASK_TYPE,
} from '../../../components/filter-menu/fake-filter-menu-api.ts'
import { fakeProjectsApi } from '../../../components/project-switcher/fake-projects-api.ts'
import { createI18n } from '../../../i18n/index.ts'
import { createAppRouter } from '../../../router.tsx'
import { fakeAuthApi } from '../../auth/fake-auth-api.ts'
import { fakeHistoryApi } from '../../settings/history/fake-history-api.ts'
import { HistoryApiProvider } from '../../settings/history/history-api.tsx'
import { fakeDealsApi } from '../fake-deals-api.ts'
import { type FakeListsApi, fakeListsApi } from './fake-lists-api.ts'

// Условия-ссылки в редакторах фильтров сделок (список и канбан), контактов и организаций (тикет
// crm-filters/32; приёмка владельцем, шаги 7 и 13): экраны передают товары и типы задач,
// «Організація» — поиск по названию; сохранённый фильтр показан названиями, удалённое —
// «запис недоступний». Настоящее дерево маршрутов, подставные API. Имена вымышленные.

const GONE = '00000000-0000-4000-9700-0000000000ff'

afterEach(() => {
  cleanup()
  window.localStorage.clear()
})

/** Сущность открытого экрана: по ней addCondition находит объект поля. */
let entity: ConditionEntity = 'deals'

async function renderAt(path: string, lists: FakeListsApi, deals = fakeDealsApi()) {
  entity = path.startsWith('/contacts')
    ? 'contacts'
    : path.startsWith('/organizations')
      ? 'organizations'
      : 'deals'
  const queryClient = new QueryClient()
  const router = createAppRouter({
    history: createMemoryHistory({ initialEntries: [path] }),
    auth: fakeAuthApi(),
    projects: fakeProjectsApi(),
    lists,
    deals,
    queryClient,
  })
  render(
    <I18nextProvider i18n={createI18n('uk')}>
      <QueryClientProvider client={queryClient}>
        <HistoryApiProvider api={fakeHistoryApi()}>
          <RouterProvider router={router} />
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

/** Выбор записи поиском: ввести начало названия, нажать подсказку. */
async function findRecord(row: HTMLElement, text: string, name: string) {
  fireEvent.change(within(row).getByRole('combobox', { name: 'Значення' }), {
    target: { value: text },
  })
  fireEvent.mouseDown(await within(row).findByRole('option', { name }))
}

/** Варианты списка «Значення» строки. */
async function choices(row: HTMLElement, expected: string): Promise<HTMLSelectElement> {
  const select = within(row).getByLabelText('Значення') as HTMLSelectElement
  await waitFor(() => expect(Array.from(select.options, (o) => o.textContent)).toContain(expected))
  return select
}

/** Условия последней выдачи списка после «Застосувати». */
async function appliedConditions(api: FakeListsApi, panel: HTMLElement) {
  fireEvent.click(within(panel).getByRole('button', { name: 'Застосувати' }))
  expect(screen.queryByText('Заповніть значення в усіх умовах.')).toBeNull()
  let found: FilterCondition[] = []
  await waitFor(() => {
    const call = api.calls.filter((c) => c.method === 'page').at(-1)
    const filter = (call?.value as { filter?: { and?: FilterCondition[] } } | undefined)?.filter
    found = filter?.and ?? []
    expect(found.length).toBeGreaterThan(0)
  })
  return found
}

describe('условия-ссылки в редакторах фильтров (crm-filters/32)', { timeout: 60_000 }, () => {
  it('сделки: «Задача: Тип задачі» и «Товар» — списки, «Контакт: Організація» — поиск', async () => {
    const api = fakeListsApi()
    await renderAt('/deals/list', api)
    const panel = await openNew()

    const type = addCondition(panel, 'task.type', 'eq')
    const types = await choices(type, 'Передзвонити')
    fireEvent.change(types, { target: { value: MENU_TASK_TYPE.id } })
    const product = addCondition(panel, 'product', 'eq')
    fireEvent.change(await choices(product, 'Курс англійської'), {
      target: { value: MENU_PRODUCT.id },
    })
    await findRecord(addCondition(panel, 'contact.organization', 'eq'), 'Виг', 'ТОВ Вигадка')
    // Значение-ссылка — не ввод текстом: единственное текстовое поле окна — название фильтра.
    expect(within(panel).getAllByRole('textbox')).toEqual([
      within(panel).getByLabelText('Назва фільтра'),
    ])

    expect(await appliedConditions(api, panel)).toEqual(
      expect.arrayContaining([
        { field: 'task.type', op: 'eq', value: MENU_TASK_TYPE.id },
        { field: 'product', op: 'eq', value: MENU_PRODUCT.id },
        { field: 'contact.organization', op: 'eq', value: MENU_ORGANIZATION.id },
      ]),
    )
  })

  it('контакты: «Організація» — поиск, «Задача: Тип задачі» — список', async () => {
    const api = fakeListsApi()
    await renderAt('/contacts', api)
    const panel = await openNew()
    await findRecord(addCondition(panel, 'organization', 'in'), 'Виг', 'ТОВ Вигадка')
    const type = addCondition(panel, 'task.type', 'eq')
    fireEvent.change(await choices(type, 'Передзвонити'), { target: { value: MENU_TASK_TYPE.id } })
    expect(await appliedConditions(api, panel)).toEqual(
      expect.arrayContaining([
        { field: 'organization', op: 'in', value: [MENU_ORGANIZATION.id] },
        { field: 'task.type', op: 'eq', value: MENU_TASK_TYPE.id },
      ]),
    )
  })

  it('организации: «Задача: Тип задачі» и «Товар» — списки', async () => {
    const api = fakeListsApi()
    await renderAt('/organizations', api)
    const panel = await openNew()
    await choices(addCondition(panel, 'task.type', 'eq'), 'Передзвонити')
    await choices(addCondition(panel, 'product', 'in'), 'Курс англійської')
    await findRecord(addCondition(panel, 'deal.contact', 'eq'), 'Ір', 'Ірина Тестова')
    // Значение-ссылка — не ввод текстом: единственное текстовое поле окна — название фильтра.
    expect(within(panel).getAllByRole('textbox')).toEqual([
      within(panel).getByLabelText('Назва фільтра'),
    ])
  })

  it('канбан: тип задачи, товар и причина проигрыша — списки', async () => {
    await renderAt('/deals', fakeListsApi())
    const panel = await openNew()
    await choices(addCondition(panel, 'task.type', 'eq'), 'Передзвонити')
    await choices(addCondition(panel, 'product', 'eq'), 'Курс англійської')
    await choices(addCondition(panel, 'lostReason', 'eq'), 'Дорого')
    await findRecord(addCondition(panel, 'organization', 'eq'), 'Виг', 'ТОВ Вигадка')
  })

  it('сохранённый фильтр — названия, удалённые товар, тип и организация — «запис недоступний»', async () => {
    const api = fakeListsApi()
    api.menu.saved.push(
      fakeFilter({
        name: 'Передзвонити Вигадці',
        conditions: {
          and: [
            { field: 'task.type', op: 'eq', value: MENU_TASK_TYPE.id },
            { field: 'contact.organization', op: 'eq', value: MENU_ORGANIZATION.id },
            { field: 'product', op: 'in', value: [MENU_PRODUCT.id, GONE] },
            { field: 'task.type', op: 'neq', value: GONE },
            { field: 'organization', op: 'in', value: [GONE] },
          ],
        },
      }),
    )
    await renderAt('/deals/list', api)
    fireEvent.click(await screen.findByRole('button', { name: /^Фільтр: / }))
    fireEvent.click(await screen.findByRole('tab', { name: 'Фільтри' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Змінити «Передзвонити Вигадці»' }))
    const panel = await screen.findByRole('dialog', {
      name: 'Редагувати фільтр «Передзвонити Вигадці»',
    })
    const rows = Array.from(panel.querySelectorAll<HTMLElement>('fieldset.filter-condition'))
    const selected = (row: HTMLElement | undefined) =>
      Array.from(
        (within(row as HTMLElement).getByLabelText('Значення') as HTMLSelectElement)
          .selectedOptions,
        (o) => o.textContent,
      )
    // Несколько значений — чипы группы «Вибрані значення» (тикет crm-pipedrive-look/65).
    const chips = (row: HTMLElement | undefined) =>
      Array.from(
        within(row as HTMLElement).getByRole('group', { name: 'Вибрані значення' }).children,
        (chip) => chip.firstChild?.textContent,
      )
    await waitFor(() => expect(selected(rows[0])).toEqual(['Передзвонити']))
    expect(
      await within(rows[1] as HTMLElement).findByText('ТОВ Вигадка', {}, { timeout: 5_000 }),
    ).toBeTruthy()
    await waitFor(() => expect(chips(rows[2])).toEqual(['Курс англійської', 'запис недоступний']))
    expect(selected(rows[3])).toEqual(['запис недоступний'])
    expect(await within(rows[4] as HTMLElement).findByText('запис недоступний')).toBeTruthy()
    expect(within(panel).queryByText(GONE)).toBeNull()
    expect(within(panel).queryByText(MENU_ORGANIZATION.id)).toBeNull()
  })
})
