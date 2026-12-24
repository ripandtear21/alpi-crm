import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { I18nextProvider } from 'react-i18next'
import { afterEach, describe, expect, it } from 'vitest'
import { fakeFilter, fakeFilterMenuApi } from '../../components/filter-menu/fake-filter-menu-api.ts'
import { fakeProjectsApi } from '../../components/project-switcher/fake-projects-api.ts'
import {
  fakeTask,
  fakeTasksApi,
  FAKE_TASK_IDS as ids,
} from '../../components/task-form/fake-tasks-api.ts'
import { TasksApiProvider } from '../../components/task-form/tasks-api-context.tsx'
import { createI18n } from '../../i18n/index.ts'
import { createAppRouter } from '../../router.tsx'
import { fakeAuthApi } from '../auth/fake-auth-api.ts'
import { fakeHistoryApi } from '../settings/history/fake-history-api.ts'
import { HistoryApiProvider } from '../settings/history/history-api.tsx'
import { fakeTasksScreenApi } from './fake-tasks-screen-api.ts'

// Выбор меню «Фільтр» экрана «Задачі» в адресе (тикет crm-filters/18): настоящее дерево
// маршрутов, подставные API. Выбор пишется в адрес без новой записи истории, открытие и закрытие
// окна задачи его не трогают, «назад» с другого экрана и адрес без параметров возвращают его же.
// Имена вымышленные.

const TODAY = '2026-12-04'
const CALLBACK = '00000000-0000-4000-9400-000000000004'

type AppRouter = ReturnType<typeof createAppRouter>

function setup() {
  const tasks = fakeTasksApi()
  tasks.tasks.push(
    fakeTask({ subject: 'Передзвонити клієнту', typeId: CALLBACK, startDate: TODAY }),
    fakeTask({ subject: 'Звичайний дзвінок', startDate: TODAY }),
  )
  const callback = fakeFilter({
    type: 'tasks',
    name: 'Передзвонити',
    conditions: { and: [{ field: 'type', op: 'eq', value: CALLBACK }] },
  })
  const menu = fakeFilterMenuApi([callback], { users: tasks.taskOwners, teams: [] })
  const screenApi = fakeTasksScreenApi(tasks, TODAY, { me: ids.me, menu })
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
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
  return { router, callback }
}

async function subjects(): Promise<string[]> {
  const table = await screen.findByRole('table', { name: 'Задачі' })
  await waitFor(() => expect(within(table).queryByText('Завантаження…')).toBeNull())
  return within(table)
    .getAllByRole('row')
    .slice(1)
    .map((row) => row.getAttribute('data-subject') ?? '')
    .filter(Boolean)
}

const search = (router: AppRouter) => router.state.location.search

afterEach(() => {
  window.localStorage.clear()
})

describe('экран «Задачі»: выбор меню «Фільтр» в адресе', () => {
  it('фильтр задач — в адресе; окно задачи, «назад» и адрес без параметров — выбор на месте', async () => {
    const { router, callback } = setup()
    await screen.findByRole('heading', { level: 1, name: 'Задачі' })
    // По умолчанию — «Я», и он сразу в адресе.
    await waitFor(() => expect(search(router)).toEqual({ owner: 'me' }))

    await userEvent.click(await screen.findByRole('button', { name: 'Фільтр: Я' }))
    const popup = await screen.findByRole('dialog', { name: 'Фільтр' })
    await userEvent.click(within(popup).getByRole('tab', { name: 'Фільтри' }))
    await userEvent.click(await within(popup).findByRole('menuitemradio', { name: 'Передзвонити' }))
    await waitFor(() => expect(search(router)).toEqual({ filter_id: callback.id }))
    await waitFor(async () => expect(await subjects()).toEqual(['Передзвонити клієнту']))
    const entries = router.history.length

    // Окно задачи открылось и закрылось — выбор и адрес те же.
    await userEvent.click(screen.getByRole('button', { name: 'Передзвонити клієнту' }))
    const dialog = await screen.findByRole('dialog', { name: 'Змінити задачу' })
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(dialog.isConnected).toBe(false))
    expect(search(router)).toEqual({ filter_id: callback.id })
    expect(screen.getByRole('button', { name: 'Фільтр: Передзвонити' })).toBeTruthy()
    // Выбор меню заменяет запись истории, а не добавляет новую.
    expect(router.history.length).toBe(entries)

    // Ушли на другой экран и вернулись «назад» — тот же выбор.
    await router.navigate({ href: '/p/alpi/reports' })
    await waitFor(() => expect(screen.queryByRole('table', { name: 'Задачі' })).toBeNull())
    router.history.back()
    expect(await screen.findByRole('button', { name: 'Фільтр: Передзвонити' })).toBeTruthy()
    expect(await subjects()).toEqual(['Передзвонити клієнту'])

    // Пункт «Задачі» без параметров — выбор из памяти браузера, и он снова в адресе.
    await router.navigate({ href: '/p/alpi/reports' })
    await router.navigate({ href: '/p/alpi/tasks' })
    expect(await screen.findByRole('button', { name: 'Фільтр: Передзвонити' })).toBeTruthy()
    await waitFor(() => expect(search(router)).toEqual({ filter_id: callback.id }))
  }, 20_000)

  it('ссылка утреннего напоминания: «Період» на этот день, «Я» вместо прежнего выбора; день из адреса уходит; повторный переход — снова (тикет crm-tasks/18)', async () => {
    const { router } = setup()
    await screen.findByRole('heading', { level: 1, name: 'Задачі' })
    await router.navigate({ href: '/p/alpi/tasks?owner=all' })
    await screen.findByRole('button', { name: 'Фільтр: Усі задачі' })
    const pressed = (name: string) =>
      screen.getByRole('button', { name }).getAttribute('aria-pressed')

    for (const [day, shown] of [
      ['2026-12-03', []],
      [TODAY, ['Передзвонити клієнту', 'Звичайний дзвінок']],
    ] as const) {
      await userEvent.click(screen.getByRole('button', { name: 'Завтра' }))
      expect(pressed('Період')).toBe('false')
      await router.navigate({ href: `/p/alpi/tasks?owner=me&day=${day}` })
      await waitFor(() => expect(pressed('Період')).toBe('true'))
      await waitFor(() => expect(search(router)).toEqual({ owner: 'me' }))
      await screen.findByRole('button', { name: 'Фільтр: Я' })
      await waitFor(async () => expect((await subjects()).sort()).toEqual([...shown].sort()))
    }

    // Новый экран — тот же день; не дата — обычный список.
    await router.navigate({ href: '/p/alpi/reports' })
    await router.navigate({ href: `/p/alpi/tasks?owner=me&day=${TODAY}` })
    await waitFor(() => expect(pressed('Період')).toBe('true'))
    await waitFor(() => expect(search(router)).toEqual({ owner: 'me' }))
    await router.navigate({ href: '/p/alpi/reports' })
    await router.navigate({ href: '/p/alpi/tasks?owner=me&day=tomorrow' })
    await waitFor(() => expect(pressed('Список справ')).toBe('true'))
  }, 20_000)

  it('ссылка утреннего напоминания снимает запомненные чипы типов и условия: видны все задачи дня (тикет crm-tasks/18)', async () => {
    const { router } = setup()
    await screen.findByRole('heading', { level: 1, name: 'Задачі' })
    const chip = async (name: string) =>
      within(screen.getByRole('group', { name: 'Типи задач' })).findByRole('button', { name })
    const all = ['Звичайний дзвінок', 'Передзвонити клієнту']
    const link = `/p/alpi/tasks?owner=me&day=${TODAY}`
    const onlyCallback = `/p/alpi/tasks?q=${encodeURIComponent(
      JSON.stringify([{ field: 'type', op: 'eq', value: CALLBACK }]),
    )}`
    // Экран открыт — и экран открывается заново, с выбором из памяти браузера.
    for (const leave of [false, true]) {
      await router.navigate({ href: onlyCallback })
      await userEvent.click(await chip('Дзвінок'))
      await waitFor(async () => expect(await subjects()).toEqual([]))
      if (leave) await router.navigate({ href: '/p/alpi/reports' })
      await router.navigate({ href: link })
      await waitFor(async () => expect((await subjects()).sort()).toEqual(all))
      expect((await chip('Усі')).getAttribute('aria-pressed')).toBe('true')
    }
  }, 20_000)

  it('ссылка с `owner=all` открывает «Усі задачі»', async () => {
    const { router } = setup()
    await screen.findByRole('heading', { level: 1, name: 'Задачі' })
    await router.navigate({ href: '/p/alpi/tasks?owner=all' })
    expect(await screen.findByRole('button', { name: 'Фільтр: Усі задачі' })).toBeTruthy()
    expect(search(router)).toEqual({ owner: 'all' })
  })
})
