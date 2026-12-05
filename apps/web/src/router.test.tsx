import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { afterEach, describe, expect, it } from 'vitest'
import { fakeProjectsApi, PROJECT_ALPI } from './components/project-switcher/fake-projects-api.ts'
import { fakeTasksApi } from './components/task-form/fake-tasks-api.ts'
import { TasksApiProvider } from './components/task-form/tasks-api-context.tsx'
import { fakePreferencesApi } from './format/fake-preferences-api.ts'
import type { PreferencesApi } from './format/preferences-api.ts'
import { createI18n } from './i18n/index.ts'
import { createAppRouter, parseSearch, stringifySearch } from './router.tsx'
import { fakeAuthApi } from './routes/auth/fake-auth-api.ts'
import { fakeDeal, fakeDealsApi, PIPELINE_ID } from './routes/deals/fake-deals-api.ts'

// Адрес без JSON-кавычек (тикет crm-filters/38; spec.md: `?closed=1`): роутер пишет строки как
// есть — `q=[…]`, `closed=1`, а не `q="[…]"`, `closed="1"`; старые ссылки с кавычками
// открывают тот же выбор. Канбан «Угоди» в настоящем дереве маршрутов, подставные API.

type AppRouter = ReturnType<typeof createAppRouter>

const LOST = [{ field: 'status', op: 'eq', value: 'lost' }]

async function renderAt(path: string, preferences?: PreferencesApi): Promise<AppRouter> {
  const queryClient = new QueryClient()
  const router = createAppRouter({
    ...(preferences ? { preferences } : {}),
    history: createMemoryHistory({ initialEntries: [path] }),
    auth: fakeAuthApi(),
    projects: fakeProjectsApi(),
    deals: fakeDealsApi([
      fakeDeal({ title: 'Відкрита' }),
      fakeDeal({ title: 'Програна', status: 'lost', nextTask: null }),
    ]),
    queryClient,
  })
  render(
    <I18nextProvider i18n={createI18n('uk')}>
      <QueryClientProvider client={queryClient}>
        <TasksApiProvider api={fakeTasksApi()}>
          <RouterProvider router={router} />
        </TasksApiProvider>
      </QueryClientProvider>
    </I18nextProvider>,
  )
  await screen.findByRole('heading', { level: 1 })
  return router
}

const titlesIn = (name: string) =>
  within(screen.getByRole('region', { name: `Етап ${name}` }))
    .queryAllByRole('article')
    .map((article) => article.getAttribute('aria-label'))

afterEach(() => {
  cleanup()
  window.localStorage.clear()
})

describe('адрес без JSON-кавычек', () => {
  it('строки — как есть, объекты — JSON; чтение возвращает строки', () => {
    const search = stringifySearch({
      q: JSON.stringify(LOST),
      closed: '1',
      pipeline: PIPELINE_ID,
      filter: { and: LOST },
      gone: undefined,
    })
    const params = new URLSearchParams(search)
    expect([...params.keys()]).toEqual(['q', 'closed', 'pipeline', 'filter'])
    expect(params.get('q')).toBe(JSON.stringify(LOST))
    expect(params.get('closed')).toBe('1')
    expect(params.get('filter')).toBe(JSON.stringify({ and: LOST }))
    expect(search).not.toContain('%22%5B')
    expect(parseSearch(search)).toEqual({
      q: JSON.stringify(LOST),
      closed: '1',
      pipeline: PIPELINE_ID,
      filter: JSON.stringify({ and: LOST }),
    })
    expect(stringifySearch({})).toBe('')
  })

  it('старый адрес с кавычками читается так же; строка, похожая на кавычки, но не JSON, — как есть', () => {
    const old = `?closed=${encodeURIComponent('"1"')}&q=${encodeURIComponent(JSON.stringify(JSON.stringify(LOST)))}&name=${encodeURIComponent('"Іра')}`
    expect(parseSearch(old)).toEqual({ closed: '1', q: JSON.stringify(LOST), name: '"Іра' })
  })

  it('быстрое условие и «Показати закриті угоди» пишут `q=[…]` и `closed=1`', async () => {
    const router = await renderAt('/p/alpi/deals')
    await waitFor(() => expect(titlesIn('Новий лід')).toEqual(['Відкрита']))
    const bar = screen.getByRole('group', { name: 'Швидкі умови' })
    fireEvent.click(within(bar).getByRole('button', { name: 'Додати умову' }))
    const row = bar.querySelector('fieldset.filter-condition') as HTMLElement
    fireEvent.change(within(row).getByLabelText('Поле'), { target: { value: 'status' } })
    fireEvent.change(within(row).getByLabelText('Значення'), { target: { value: 'lost' } })
    fireEvent.click(screen.getByRole('button', { name: 'Показати закриті угоди' }))
    await waitFor(() => expect(titlesIn('Новий лід')).toEqual(['Програна']))

    await waitFor(() => {
      const address = new URLSearchParams(router.history.location.search)
      expect(address.get('closed')).toBe('1')
      expect(JSON.parse(address.get('q') ?? 'null')).toEqual(LOST)
    })
    // Ни одного значения в JSON-кавычках: `%22` — кавычка в начале значения.
    expect(router.history.location.search).not.toMatch(/=%22/)
  })

  it('старая ссылка `closed="1"&q="[…]"` открывает тот же выбор', async () => {
    const quoted = (value: string) => encodeURIComponent(JSON.stringify(value))
    const router = await renderAt(
      `/p/alpi/deals?pipeline=${PIPELINE_ID}&closed=${quoted('1')}&q=${quoted(JSON.stringify(LOST))}`,
    )
    await waitFor(() => expect(titlesIn('Новий лід')).toEqual(['Програна']))
    expect(screen.getByRole('button', { name: 'Сховати закриті угоди' })).toBeTruthy()
    expect(router.state.location.search).toEqual({
      pipeline: PIPELINE_ID,
      closed: '1',
      q: JSON.stringify(LOST),
    })
  })
})

// Личные настройки в каркасе (тикет crm-pipedrive-look/04): AppShell спрашивает их с проектом из
// адреса, язык и формат приходят без перезагрузки.
describe('личные настройки в каркасе', () => {
  it('GET с проектом из адреса; язык сервера меняет интерфейс', async () => {
    const preferences = fakePreferencesApi({ language: 'ru', dateFormat: 'us', timeFormat: '12h' })
    await renderAt('/p/alpi/deals', preferences)
    expect(preferences.reads).toContain(PROJECT_ALPI.id)
    expect(await screen.findByRole('link', { name: 'Сделки' })).toBeTruthy()
  })
})
