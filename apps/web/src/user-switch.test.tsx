import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { describe, expect, it, vi } from 'vitest'
import { CustomFieldsApiProvider } from './components/custom-fields/custom-fields-api.tsx'
import { fakeCustomFieldsApi } from './components/custom-fields/fake-custom-fields-api.ts'
import { fakeProjectsApi } from './components/project-switcher/fake-projects-api.ts'
import { fakeTasksApi } from './components/task-form/fake-tasks-api.ts'
import { TasksApiProvider } from './components/task-form/tasks-api-context.tsx'
import { fakeTimelineApi } from './components/timeline/fake-timeline-api.ts'
import { createI18n } from './i18n/index.ts'
import { createAppRouter } from './router.tsx'
import { type Session, SessionReadError } from './routes/auth/auth-api.ts'
import { fakeAuthApi } from './routes/auth/fake-auth-api.ts'
import { fakeDealCardApi, sampleDeal } from './routes/deals/$dealId/fake-deal-card-api.ts'
import { fakeDeal, fakeDealsApi } from './routes/deals/fake-deals-api.ts'
import { createSessionCache } from './session-cache.ts'

// Вошёл другой человек (тикет crm-pipedrive-look/77): данные прежнего уходят с экрана, как только
// вкладка узнала о смене, — до ответов о сессии и проектах и при их отказе. Настоящее дерево
// маршрутов: канбан, боковая панель сделки с начатой правкой, окно и меню поверх.

const sessionOf = (id: string, name: string): Session => ({
  session: { twoFactorVerified: true },
  user: { id, name, email: `${id}@example.com`, twoFactorEnabled: true },
})
const FIRST = sessionOf('user-1', 'Перша Вигадана')
const SECOND = sessionOf('user-2', 'Другий Вигаданий')
const DEAL = 'Угода першої'
const DRAFT = 'Чернетка першої'

const never = <T,>() => new Promise<T>(() => {})
const refused = async (): Promise<never> => {
  throw new TypeError('Failed to fetch')
}
/** Ограничитель просит подождать: пауза длиннее теста, повтор — кнопкой. */
const tooMany = async (): Promise<never> => {
  throw new SessionReadError(new Response(null, { status: 429, headers: { 'Retry-After': '30' } }))
}
const BUSY = /Сервер просить трохи зачекати/
const OFFLINE = /Немає зв’язку із сервером/
const settle = () =>
  act(async () => {
    await new Promise((done) => setTimeout(done, 30))
  })

/** Всё, что видно на странице: текст, подписи и введённое в поля. */
function visible(): string {
  const parts = [document.body.textContent ?? '']
  for (const node of document.body.querySelectorAll('*')) {
    parts.push(node.getAttribute('aria-label') ?? '')
    if (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement)
      parts.push(node.value)
  }
  return parts.join('\n')
}

function expectNothingOfFirst() {
  const text = visible()
  for (const trace of [FIRST.user.name, FIRST.user.email, DEAL, DRAFT])
    expect(text).not.toContain(trace)
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(screen.queryByRole('menu')).toBeNull()
  expect(screen.queryByRole('banner')).toBeNull()
}

/** Канбан первой: панель сделки открыта, название начали менять. */
async function renderApp() {
  const board = fakeDealsApi([fakeDeal({ title: DEAL })])
  const dealCard = fakeDealCardApi({
    deals: board.deals.map((deal) =>
      sampleDeal({
        id: deal.id,
        title: deal.title,
        pipelineId: deal.pipelineId,
        stageId: deal.stageId,
      }),
    ),
  })
  dealCard.pipelineList = await board.pipelines('')
  const auth = fakeAuthApi({ getSession: async () => FIRST })
  const projects = fakeProjectsApi()
  const list = projects.list
  const queryClient = new QueryClient()
  const router = createAppRouter({
    history: createMemoryHistory({ initialEntries: ['/p/alpi/deals'] }),
    auth,
    projects,
    deals: board,
    dealCard,
    timeline: fakeTimelineApi(),
    queryClient,
  })
  render(
    <I18nextProvider i18n={createI18n('uk')}>
      <QueryClientProvider client={queryClient}>
        <CustomFieldsApiProvider api={fakeCustomFieldsApi()}>
          <TasksApiProvider api={fakeTasksApi()}>
            <RouterProvider router={router} />
          </TasksApiProvider>
        </CustomFieldsApiProvider>
      </QueryClientProvider>
    </I18nextProvider>,
  )
  fireEvent.click(await screen.findByRole('link', { name: DEAL }))
  const panel = await screen.findByRole('dialog', { name: 'Панель угоди' })
  fireEvent.click(await within(panel).findByRole('button', { name: 'Змінити назву' }))
  const input = within(await within(panel).findByRole('form', { name: 'Змінити назву' })).getByRole(
    'textbox',
  ) as HTMLInputElement
  fireEvent.change(input, { target: { value: DRAFT } })
  expect(visible()).toContain(DRAFT)
  return { router, auth, projects, list, panel, input }
}

type App = Awaited<ReturnType<typeof renderApp>>

/** Запись другой вкладки: событие приходит только в эту. */
const otherTabStores = (userId: string) =>
  act(async () => {
    window.localStorage.setItem('alpi.session.user', userId)
    window.dispatchEvent(
      new StorageEvent('storage', { key: 'alpi.session.user', newValue: userId }),
    )
  })

const SWITCHES: [string, (app: App) => Promise<unknown>][] = [
  ['запись другой вкладки', () => otherTabStores(SECOND.user.id)],
  [
    'переход на другой экран',
    (app) =>
      act(async () => {
        void app.router.navigate({ to: '/p/$code/contacts', params: { code: 'alpi' } })
      }),
  ],
]

const ANSWERS: [string, () => Promise<never>][] = [
  ['не пришёл', never],
  ['отказан', refused],
]

describe('вошёл другой человек: экранов прежнего нет', () => {
  it.each(ANSWERS)('запись другой вкладки, ответ о сессии %s', async (_name, answer) => {
    const app = await renderApp()
    app.auth.getSession = answer
    await otherTabStores(SECOND.user.id)
    expectNothingOfFirst()
    await settle()
    expectNothingOfFirst()
  })

  describe.each(SWITCHES)('%s', (_switch, change) => {
    it.each(ANSWERS)('ответ о проектах %s', async (_name, answer) => {
      const app = await renderApp()
      app.auth.getSession = async () => SECOND
      app.projects.list = answer
      await change(app)
      await waitFor(expectNothingOfFirst)
      await settle()
      expectNothingOfFirst()
    })
  })

  it('экран снят до запросов: ни сессию, ни проекты с ним на странице не спрашивают', async () => {
    const app = await renderApp()
    const seen: [string, boolean][] = []
    app.auth.getSession = async () => {
      seen.push(['сессия', visible().includes(DEAL)])
      return SECOND
    }
    app.projects.list = async () => {
      seen.push(['проекты', visible().includes(DEAL)])
      return app.list()
    }
    await act(async () => {
      window.localStorage.setItem('alpi.session.user', SECOND.user.id)
      window.dispatchEvent(new StorageEvent('storage'))
      // Обработчик события только что закончил: экран уже снят, а не ждёт очереди React.
      seen.push(['событие', visible().includes(DEAL)])
    })
    await waitFor(() => expect(seen).toHaveLength(3))
    expect(seen.sort()).toEqual([
      ['проекты', false],
      ['сессия', false],
      ['событие', false],
    ])
  })

  it('открытые окно, меню и боковая панель уходят вместе с экраном', async () => {
    const app = await renderApp()
    fireEvent.click(within(app.panel).getByRole('button', { name: 'Програно' }))
    expect(await screen.findByRole('dialog', { name: /програн/i })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Профіль' }))
    expect(await screen.findByRole('menu')).toBeTruthy()
    expect(visible()).toContain(FIRST.user.name)

    app.auth.getSession = never
    await otherTabStores(SECOND.user.id)
    expectNothingOfFirst()
  })

  it('экран нового человека открывается без введённого прежним', async () => {
    const app = await renderApp()
    app.auth.getSession = async () => SECOND
    await otherTabStores(SECOND.user.id)
    // Адрес тот же, и сделка новому доступна: её название он видит, черновик — нет.
    await waitFor(() => expect(visible()).toContain(DEAL))
    expect(visible()).not.toContain(DRAFT)
    fireEvent.click(screen.getByRole('button', { name: 'Профіль' }))
    expect(await screen.findByRole('menu')).toBeTruthy()
    expect(visible()).toContain(SECOND.user.name)
    expect(visible()).not.toContain(FIRST.user.name)
  })

  it('ответ о прежней сессии, спрошенный до записи другой вкладки, экран не возвращает', async () => {
    const app = await renderApp()
    let answer: (session: Session) => void = () => {}
    app.auth.getSession = () =>
      new Promise((resolve) => {
        answer = resolve
      })
    await act(async () => void app.router.invalidate())
    app.auth.getSession = never
    await otherTabStores(SECOND.user.id)
    await act(async () => answer(FIRST))
    await settle()
    expectNothingOfFirst()
  })

  it('другой вышел, и снова вошёл прежний: его экран возвращается', async () => {
    const app = await renderApp()
    app.auth.getSession = never
    await otherTabStores(SECOND.user.id)
    expectNothingOfFirst()
    app.auth.getSession = async () => FIRST
    await act(async () => void app.router.invalidate())
    await waitFor(() => expect(visible()).toContain(DEAL))
    expect(screen.getByRole('button', { name: 'Профіль' })).toBeTruthy()
  })
})

describe('createSessionCache', () => {
  it('после записи другой вкладки ответ о сессии, спрошенный раньше, `viewer` не меняет', async () => {
    const answers: ((session: Session) => void)[] = []
    const cache = createSessionCache(
      fakeAuthApi({ getSession: () => new Promise((resolve) => answers.push(resolve)) }),
      new QueryClient(),
    )
    expect(cache.viewer()).toBeUndefined()
    const older = cache.open()
    cache.leave()
    answers[0]?.(FIRST)
    await older
    expect(cache.viewer()).toBeNull()
    const newer = cache.open()
    answers[1]?.(SECOND)
    await newer
    expect(cache.viewer()).toBe(SECOND.user.id)
  })
})

describe('тот же человек', () => {
  it('своя запись другой вкладки и повторное чтение сессии: экран не снимался, введённое на месте', async () => {
    const app = await renderApp()
    const removed = vi.fn()
    const observer = new MutationObserver(() => {
      if (!app.input.isConnected) removed()
    })
    observer.observe(document.body, { childList: true, subtree: true })
    await otherTabStores(FIRST.user.id)
    let answer: (session: Session) => void = () => {}
    app.auth.getSession = () =>
      new Promise((resolve) => {
        answer = resolve
      })
    await act(async () => void app.router.invalidate())
    expect(app.input.isConnected).toBe(true)
    // Новый ответ — новый объект с тем же id.
    await act(async () => answer(sessionOf(FIRST.user.id, FIRST.user.name)))
    await settle()
    observer.disconnect()
    expect(removed).not.toHaveBeenCalled()
    expect(app.input.isConnected).toBe(true)
    expect(app.input.value).toBe(DRAFT)
  })
})

// Сессия не прочиталась (тикет crm-build/22) — не то же, что «вышел»: экран с введённым ждёт.
describe('сессия не читается', () => {
  const FAILURES: [string, () => Promise<never>, RegExp][] = [
    ['429', tooMany, BUSY],
    ['обрыв сети', refused, OFFLINE],
  ]
  const retry = () => fireEvent.click(screen.getByRole('button', { name: 'Спробувати ще раз' }))
  const goToContacts = (app: App) =>
    act(async () => {
      void app.router.navigate({ to: '/p/$code/contacts', params: { code: 'alpi' } })
    })
  const expectScreenKept = (app: App) => {
    expect(app.input.isConnected).toBe(true)
    expect(app.input.value).toBe(DRAFT)
    expect(visible()).not.toContain('Something went wrong')
    expect(screen.queryByRole('heading', { name: 'Вхід' })).toBeNull()
  }

  it.each(FAILURES)(
    '%s на открытой странице: введённое на месте, есть сообщение, повтор проходит',
    async (_name, failure, text) => {
      const app = await renderApp()
      app.auth.getSession = failure
      await act(async () => void app.router.invalidate())
      expect(await screen.findByText(text)).toBeTruthy()
      await settle()
      expectScreenKept(app)

      app.auth.getSession = async () => FIRST
      retry()
      await waitFor(() => expect(screen.queryByText(text)).toBeNull())
      await settle()
      expectScreenKept(app)
    },
  )

  it.each(FAILURES)(
    '%s при переходе: прежний экран стоит, после ответа переход завершается',
    async (_name, failure, text) => {
      const app = await renderApp()
      app.auth.getSession = failure
      await goToContacts(app)
      expect(await screen.findByText(text)).toBeTruthy()
      expectScreenKept(app)

      app.auth.getSession = async () => FIRST
      retry()
      await waitFor(() => expect(app.input.isConnected).toBe(false))
      expect(app.router.state.location.pathname).toBe('/p/alpi/contacts')
      expect(screen.queryByText(text)).toBeNull()
    },
  )

  it('в модальном окне: сообщение внутри него, повтор проходит, окно и введённое на месте', async () => {
    const app = await renderApp()
    await goToContacts(app)
    await waitFor(() => expect(app.input.isConnected).toBe(false))
    fireEvent.keyDown(document.body, { key: 'p', code: 'KeyP' })
    const dialog = await screen.findByRole('dialog', { name: 'Новий контакт' })
    const name = within(dialog).getByLabelText<HTMLInputElement>("Ім'я")
    fireEvent.change(name, { target: { value: DRAFT } })

    app.auth.getSession = refused
    await act(async () => void app.router.invalidate())
    expect(await within(dialog).findByText(OFFLINE)).toBeTruthy()
    app.auth.getSession = async () => FIRST
    retry()
    await waitFor(() => expect(screen.queryByText(OFFLINE)).toBeNull())
    await settle()
    expect(dialog.isConnected).toBe(true)
    expect(name.value).toBe(DRAFT)
  })

  it('после 429 выяснилось, что сессия отозвана: экран входа, данных прежнего нет', async () => {
    const app = await renderApp()
    app.auth.getSession = tooMany
    await act(async () => void app.router.invalidate())
    await screen.findByText(BUSY)
    app.auth.getSession = async () => null
    retry()
    expect(await screen.findByRole('heading', { name: 'Вхід' })).toBeTruthy()
    expectNothingOfFirst()
    expect(screen.queryByText(BUSY)).toBeNull()
  })

  it.each(FAILURES)(
    'вошёл другой человек, ответ о сессии — %s: экран прежнего не возвращается',
    async (_name, failure, text) => {
      const app = await renderApp()
      app.auth.getSession = failure
      await otherTabStores(SECOND.user.id)
      expect(await screen.findByText(text)).toBeTruthy()
      expectNothingOfFirst()
      app.auth.getSession = async () => SECOND
      retry()
      await waitFor(() => expect(visible()).toContain(DEAL))
      expect(visible()).not.toContain(DRAFT)
      expect(visible()).not.toContain(FIRST.user.name)
    },
  )

  it.each(['/p/alpi/deals', '/change-password', '/two-factor-setup'])(
    'первая загрузка %s: сообщение вместо пустого экрана и вместо экрана входа',
    async (path) => {
      const router = createAppRouter({
        history: createMemoryHistory({ initialEntries: [path] }),
        auth: fakeAuthApi({ getSession: tooMany }),
      })
      render(
        <I18nextProvider i18n={createI18n('ru')}>
          <RouterProvider router={router} />
        </I18nextProvider>,
      )
      expect(await screen.findByText(/Сервер просит немного подождать/)).toBeTruthy()
      await settle()
      expect(screen.queryByRole('heading', { name: 'Вход' })).toBeNull()
      expect(router.state.location.pathname).toBe(path)
    },
  )
})

describe('экран не открылся', () => {
  it.each([
    ['uk', 'Сторінку не вдалося відкрити', 'Спробувати ще раз'],
    ['ru', 'Страницу не удалось открыть', 'Попробовать ещё раз'],
  ] as const)(
    '%s: понятный текст и повтор вместо «Something went wrong!»',
    async (language, title, button) => {
      const projects = fakeProjectsApi()
      const list = projects.list
      projects.list = refused
      const board = fakeDealsApi([fakeDeal({ title: DEAL })])
      const router = createAppRouter({
        history: createMemoryHistory({ initialEntries: ['/p/alpi/deals'] }),
        auth: fakeAuthApi({ getSession: async () => FIRST }),
        projects,
        deals: board,
      })
      render(
        <I18nextProvider i18n={createI18n(language)}>
          <CustomFieldsApiProvider api={fakeCustomFieldsApi()}>
            <TasksApiProvider api={fakeTasksApi()}>
              <RouterProvider router={router} />
            </TasksApiProvider>
          </CustomFieldsApiProvider>
        </I18nextProvider>,
      )
      expect((await screen.findByRole('alert')).textContent).toContain(title)
      expect(visible()).not.toContain('Something went wrong')
      projects.list = list
      fireEvent.click(screen.getByRole('button', { name: button }))
      expect(await screen.findByRole('link', { name: DEAL })).toBeTruthy()
      expect(screen.queryByText(title)).toBeNull()
    },
  )
})
