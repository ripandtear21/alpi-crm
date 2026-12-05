import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { afterEach, describe, expect, it } from 'vitest'
import { fakeFilterMenuApi } from '../../components/filter-menu/fake-filter-menu-api.ts'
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
// маршрутов, подставные API. Имена вымышленные.

afterEach(() => {
  window.localStorage.clear()
})

function setup() {
  const tasks = fakeTasksApi()
  const menu = fakeFilterMenuApi([], { users: tasks.taskOwners, teams: [] })
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const router = createAppRouter({
    history: createMemoryHistory({ initialEntries: ['/p/alpi/tasks'] }),
    auth: fakeAuthApi(),
    projects: fakeProjectsApi(),
    tasksScreen: fakeTasksScreenApi(tasks, '2026-12-04', { me: ids.me, menu }),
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
}

describe('экран «Задачі»: условия-ссылки на записи (crm-filters/32)', { timeout: 60_000 }, () => {
  it('«Угода», «Організація», «Контакт» — поиск по названию, выбор показан названием', async () => {
    setup()
    await screen.findByRole('heading', { level: 1, name: 'Задачі' })
    fireEvent.click(await screen.findByRole('button', { name: /^Фільтр: / }))
    fireEvent.click(await screen.findByRole('button', { name: '+ Новий фільтр' }))
    const panel = await screen.findByRole('dialog', { name: 'Фільтр' })

    const steps: [string, string, string][] = [
      ['deal', 'веб', 'Ірина — вебінар'],
      ['organization', 'Виг', 'ТОВ Вигадка'],
      ['contact', 'Тес', 'Ірина Тестова'],
    ]
    for (const [field, text, name] of steps) {
      fireEvent.click(
        within(panel).getAllByRole('button', { name: 'Додати умову' })[0] as HTMLElement,
      )
      const rows = panel.querySelectorAll<HTMLElement>('fieldset.filter-condition')
      const row = rows[rows.length - 1] as HTMLElement
      fireEvent.change(within(row).getByLabelText('Поле'), { target: { value: field } })
      fireEvent.change(within(row).getByRole('combobox', { name: 'Значення' }), {
        target: { value: text },
      })
      fireEvent.mouseDown(await within(row).findByRole('option', { name }))
      expect(
        within(within(row).getByRole('group', { name: 'Вибрані записи' })).getByText(name),
      ).toBeTruthy()
    }
    expect(within(panel).queryByRole('textbox')).toBeNull()
    fireEvent.click(within(panel).getByRole('button', { name: 'Застосувати' }))
    expect(screen.queryByText('Заповніть значення в усіх умовах.')).toBeNull()
  })
})
