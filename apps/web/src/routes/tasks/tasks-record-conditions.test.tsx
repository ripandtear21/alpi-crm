import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { afterEach, describe, expect, it } from 'vitest'
import { objectOf } from '../../components/filter-menu/condition-row.tsx'
import {
  fakeFilterMenuApi,
  MENU_LOST_REASON,
  MENU_PRODUCT,
} from '../../components/filter-menu/fake-filter-menu-api.ts'
import { fakeProjectsApi } from '../../components/project-switcher/fake-projects-api.ts'
import { fakeTasksApi, FAKE_TASK_IDS as ids } from '../../components/task-form/fake-tasks-api.ts'
import { TasksApiProvider } from '../../components/task-form/tasks-api-context.tsx'
import { createI18n } from '../../i18n/index.ts'
import { createAppRouter } from '../../router.tsx'
import { fakeAuthApi } from '../auth/fake-auth-api.ts'
import { fakeHistoryApi } from '../settings/history/fake-history-api.ts'
import { HistoryApiProvider } from '../settings/history/history-api.tsx'
import { fakeTasksScreenApi } from './fake-tasks-screen-api.ts'

// Условия «Угода», «Організація», «Контакт» фильтра задач (тикет crm-filters/32) — поиск записи
// по названию, а не ввод id: экран задач даёт строке условия поиск записей. Настоящее дерево
// маршрутов, подставные API. «Угода: Товар» и «Угода: Причина програшу» — списки справочников.
// Имена вымышленные.

afterEach(() => {
  window.localStorage.clear()
})

function setup() {
  const tasks = fakeTasksApi()
  const menu = fakeFilterMenuApi([], { users: tasks.taskOwners, teams: [] })
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const screenApi = fakeTasksScreenApi(tasks, '2026-12-04', { me: ids.me, menu })
  const router = createAppRouter({
    history: createMemoryHistory({ initialEntries: ['/p/alpi/tasks'] }),
    auth: fakeAuthApi(),
    projects: fakeProjectsApi(),
    tasksScreen: screenApi,
    queryClient,
  })
  render(
    <I18nextProvider i18n={createI18n('uk')}>
      <QueryClientProvider client={queryClient}>
        <HistoryApiProvider api={fakeHistoryApi()}>
          <TasksApiProvider api={tasks}>
            <RouterProvider router={router} />
          </TasksApiProvider>
        </HistoryApiProvider>
      </QueryClientProvider>
    </I18nextProvider>,
  )
  return screenApi
}

/** «+ Новий фільтр» меню «Фільтр» экрана задач. */
async function openNew(): Promise<HTMLElement> {
  await screen.findByRole('heading', { level: 1, name: 'Задачі' })
  fireEvent.click(await screen.findByRole('button', { name: /^Фільтр: / }))
  fireEvent.click(await screen.findByRole('button', { name: '+ Новий фільтр' }))
  return screen.findByRole('dialog', { name: 'Новий фільтр' })
}

/**
 * Новая строка условия в блоке «ВСЕ» с полем `field`: сначала объект поля — в выборе поля только
 * поля объекта (тикет crm-pipedrive-look/65).
 */
function addRow(panel: HTMLElement, field: string): HTMLElement {
  fireEvent.click(within(panel).getAllByRole('button', { name: 'Додати умову' })[0] as HTMLElement)
  const rows = panel.querySelectorAll<HTMLElement>('fieldset.filter-condition')
  const row = rows[rows.length - 1] as HTMLElement
  fireEvent.change(within(row).getByLabelText("Об'єкт"), {
    target: { value: objectOf('tasks', field) },
  })
  fireEvent.change(within(row).getByLabelText('Поле'), { target: { value: field } })
  return row
}

describe('экран «Задачі»: условия-ссылки на записи (crm-filters/32)', { timeout: 60_000 }, () => {
  it('«Угода», «Організація», «Контакт» — поиск по названию, выбор показан названием', async () => {
    setup()
    const panel = await openNew()

    const steps: [string, string, string][] = [
      ['deal', 'веб', 'Ірина — вебінар'],
      ['organization', 'Виг', 'ТОВ Вигадка'],
      ['contact', 'Тес', 'Ірина Тестова'],
    ]
    for (const [field, text, name] of steps) {
      const row = addRow(panel, field)
      fireEvent.change(within(row).getByRole('combobox', { name: 'Значення' }), {
        target: { value: text },
      })
      fireEvent.mouseDown(await within(row).findByRole('option', { name }))
      expect(
        within(within(row).getByRole('group', { name: 'Вибрані записи' })).getByText(name),
      ).toBeTruthy()
    }
    // Значение-ссылка — не ввод текстом: единственное текстовое поле окна — название фильтра.
    expect(within(panel).getAllByRole('textbox')).toEqual([
      within(panel).getByLabelText('Назва фільтра'),
    ])
    fireEvent.click(within(panel).getByRole('button', { name: 'Застосувати' }))
    expect(screen.queryByText('Заповніть значення в усіх умовах.')).toBeNull()
  })
  it('«Угода: Товар» и «Угода: Причина програшу» — списки; выбранный товар уходит его id', async () => {
    const screenApi = setup()
    const panel = await openNew()
    const options = async (row: HTMLElement, label: string) => {
      const select = within(row).getByLabelText('Значення') as HTMLSelectElement
      await waitFor(() => expect(Array.from(select.options, (o) => o.textContent)).toContain(label))
      return select
    }
    const reason = addRow(panel, 'deal.lostReason')
    await options(reason, MENU_LOST_REASON.name)
    fireEvent.change(within(reason).getByLabelText('Значення'), {
      target: { value: MENU_LOST_REASON.id },
    })
    const product = addRow(panel, 'deal.product')
    fireEvent.change(await options(product, MENU_PRODUCT.name), {
      target: { value: MENU_PRODUCT.id },
    })
    fireEvent.click(within(panel).getByRole('button', { name: 'Застосувати' }))
    expect(screen.queryByText('Заповніть значення в усіх умовах.')).toBeNull()
    await waitFor(() =>
      expect(screenApi.calls.list.at(-1)?.filter).toMatchObject({
        and: expect.arrayContaining([
          { field: 'deal.lostReason', op: 'eq', value: MENU_LOST_REASON.id },
          { field: 'deal.product', op: 'eq', value: MENU_PRODUCT.id },
        ]),
      }),
    )
  })
})
