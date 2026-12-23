import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  CONTACT_ID,
  fakeContactsApi,
  sampleContact,
} from './components/contact-form/fake-contacts-api.ts'
import { CustomFieldsApiProvider } from './components/custom-fields/custom-fields-api.tsx'
import { fakeCustomFieldsApi } from './components/custom-fields/fake-custom-fields-api.ts'
import type { ProjectOwner } from './components/custom-fields/project-members.ts'
import { fakeProjectsApi } from './components/project-switcher/fake-projects-api.ts'
import { fakeTasksApi } from './components/task-form/fake-tasks-api.ts'
import { TasksApiProvider } from './components/task-form/tasks-api-context.tsx'
import { fakeTimelineApi } from './components/timeline/fake-timeline-api.ts'
import { createI18n } from './i18n/index.ts'
import { createAppRouter } from './router.tsx'
import {
  type AuthApi,
  createAuthApi,
  SESSION_TIMEOUT_MS,
  type Session,
} from './routes/auth/auth-api.ts'
import { fakeAuthApi } from './routes/auth/fake-auth-api.ts'
import { accessOf } from './routes/deals/$dealId/fake-deal-card-api.ts'
import { fakeDealsApi } from './routes/deals/fake-deals-api.ts'
import { createSessionCache, watchOtherUser } from './session-cache.ts'

// Кэш запросов — за вошедшим пользователем (тикет crm-pipedrive-look/68): ответы сервера одному
// человеку не видны другому в той же вкладке. Настоящее дерево маршрутов и карточка контакта, один
// QueryClient на приложение, два менеджера с разными ответами на одни и те же запросы.

const OWNER_ID = 'user-9'

const sessionOf = (id: string, name: string): Session => ({
  session: { twoFactorVerified: true },
  user: { id, name, email: `${id}@example.com`, twoFactorEnabled: true },
})
const FIRST = sessionOf('user-1', 'Перша Вигадана')
const SECOND = sessionOf('user-2', 'Другий Вигаданий')

/** Ответ, который приходит или отклоняется, когда скажет тест. */
function deferred<T>() {
  let resolve: (value: T) => void = () => {}
  let reject: (error: Error) => void = () => {}
  const promise = new Promise<T>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}

interface Answers {
  ownerName: () => Promise<string | null>
  owners: () => Promise<ProjectOwner[]>
}

async function renderApp(first: Partial<Answers> = {}) {
  let session: Session | null = FIRST
  /** Кого впустит форма входа. */
  let next = SECOND
  const second = { ownerName: deferred<string | null>(), owners: deferred<ProjectOwner[]>() }
  const answers: Record<string, Answers> = {
    [FIRST.user.id]: {
      ownerName: async () => 'Арсен Тестовий',
      owners: async () => [
        { id: FIRST.user.id, name: FIRST.user.name },
        { id: 'user-3', name: 'Богдана Вигадана' },
      ],
      ...first,
    },
    [SECOND.user.id]: {
      ownerName: () => second.ownerName.promise,
      owners: () => second.owners.promise,
    },
  }
  const mine = () => answers[session?.user.id ?? '']
  const contacts = fakeContactsApi({
    access: accessOf('manager', FIRST.user.id),
    contacts: [sampleContact({ ownerId: OWNER_ID })],
  })
  const fields = fakeCustomFieldsApi({ members: null })
  const ownerName = vi.spyOn(fields, 'ownerName').mockImplementation(async () => {
    const answer = mine()
    if (!answer) throw new Error('401')
    return answer.ownerName()
  })
  const owners = vi.spyOn(fields, 'owners').mockImplementation(async () => {
    const answer = mine()
    if (!answer) throw new Error('401')
    return answer.owners()
  })
  const projects = fakeProjectsApi()
  const listProjects = vi.spyOn(projects, 'list')
  const queryClient = new QueryClient()
  const router = createAppRouter({
    history: createMemoryHistory({ initialEntries: [`/p/alpi/contacts/${CONTACT_ID}`] }),
    auth: fakeAuthApi({
      getSession: async () => session,
      signOut: async () => {
        session = null
      },
      verifyTotp: async () => {
        session = next
        contacts.me = accessOf('manager', next.user.id)
        return { ok: true }
      },
    }),
    projects,
    deals: fakeDealsApi(),
    contacts,
    timeline: fakeTimelineApi(),
    queryClient,
  })
  render(
    <I18nextProvider i18n={createI18n('uk')}>
      <QueryClientProvider client={queryClient}>
        <CustomFieldsApiProvider api={fields}>
          <TasksApiProvider api={fakeTasksApi()}>
            <RouterProvider router={router} />
          </TasksApiProvider>
        </CustomFieldsApiProvider>
      </QueryClientProvider>
    </I18nextProvider>,
  )
  await screen.findByRole('heading', { level: 1 })
  return {
    contacts,
    router,
    ownerName,
    owners,
    listProjects,
    second,
    /** Сессия общая у вкладок: она сменилась без ведома этой. */
    replaceSession(value: Session | null) {
      session = value
      if (value) contacts.me = accessOf('manager', value.user.id)
    },
    signInAs(value: Session) {
      next = value
    },
  }
}

type App = Awaited<ReturnType<typeof renderApp>>

const ownerButton = (name: string) =>
  screen.findByRole('button', { name: `Власник: ${name} — змінити` })

const openCard = (router: App['router']) =>
  act(() =>
    router.navigate({
      to: '/p/$code/contacts/$contactId',
      params: { code: 'alpi', contactId: CONTACT_ID },
    }),
  )

/** Вход с экрана входа: пароль, код 2FA — и карточка контакта. */
async function signIn({ router }: App) {
  await screen.findByRole('heading', { level: 1, name: 'Вхід' })
  fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'test@example.com' } })
  fireEvent.change(screen.getByLabelText('Пароль'), { target: { value: 'secret' } })
  fireEvent.click(screen.getByRole('button', { name: 'Увійти' }))
  const code = await screen.findByLabelText('Код')
  fireEvent.change(code, { target: { value: '123456' } })
  fireEvent.click(screen.getByRole('button', { name: 'Підтвердити' }))
  await waitFor(() => expect(router.state.location.pathname).toBe('/p/alpi/deals'))
  await openCard(router)
}

async function signOutByMenu() {
  fireEvent.click(screen.getByRole('button', { name: 'Профіль' }))
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Вийти' }))
}

/** Запись другой вкладки в localStorage: событие приходит только в эту. */
function otherTabStores(userId: string) {
  window.localStorage.setItem('alpi.session.user', userId)
  fireEvent(window, new StorageEvent('storage', { key: 'alpi.session.user', newValue: userId }))
}

const PATHS: [string, (app: App) => Promise<void>][] = [
  [
    'выход из меню аватара',
    async (app) => {
      await signOutByMenu()
      await signIn(app)
    },
  ],
  [
    'выход с экрана настройки 2FA',
    async (app) => {
      app.replaceSession({
        session: { twoFactorVerified: false },
        user: { ...FIRST.user, twoFactorEnabled: false },
      })
      await act(() => app.router.navigate({ to: '/' }))
      fireEvent.click(await screen.findByRole('button', { name: 'Увійти іншим користувачем' }))
      await signIn(app)
    },
  ],
  [
    'сессия истекла',
    async (app) => {
      app.replaceSession(null)
      await act(() => app.router.navigate({ to: '/' }))
      await signIn(app)
    },
  ],
  [
    'сессия сменилась без выхода, переход на другой экран',
    async (app) => {
      app.replaceSession(SECOND)
      await act(() => app.router.navigate({ to: '/p/$code/deals', params: { code: 'alpi' } }))
      await openCard(app.router)
    },
  ],
  [
    'вход в другой вкладке, эта открыта на карточке',
    async (app) => {
      app.replaceSession(SECOND)
      otherTabStores(SECOND.user.id)
      await waitFor(() => expect(app.owners).toHaveBeenCalledTimes(2))
    },
  ],
]

describe('кэш запросов — за вошедшим пользователем', () => {
  it.each(PATHS)('%s: имени и людей прежнего у нового нет', async (_name, change) => {
    const app = await renderApp()
    fireEvent.click(await ownerButton('Арсен Тестовий'))
    expect(await screen.findByRole('menuitem', { name: 'Богдана Вигадана' })).toBeTruthy()
    fireEvent.click(await ownerButton('Арсен Тестовий'))

    await change(app)

    // Ответов новому ещё нет: ни имени, ни людей.
    const hidden = await ownerButton('Інший менеджер')
    expect(document.body.textContent).not.toContain('Арсен Тестовий')
    fireEvent.click(hidden)
    const people = () =>
      within(screen.getByRole('menu'))
        .getAllByRole('menuitem')
        .map((item) => item.textContent)
    const own = [SECOND.user.name, 'Інший менеджер', 'Без власника']
    expect(people()).toEqual(own)

    // Сервер отказал — то же самое.
    await act(async () => {
      app.second.owners.reject(new Error('403'))
    })
    await waitFor(() => expect(app.ownerName).toHaveBeenCalledTimes(2))
    await act(async () => {
      app.second.ownerName.reject(new Error('403'))
    })
    expect(people()).toEqual(own)
    expect(document.body.textContent).not.toContain('Арсен Тестовий')
  })

  it('имя, пришедшее прежнему после смены пользователя, на экран не попадает', async () => {
    const late = deferred<string | null>()
    const app = await renderApp({ ownerName: () => late.promise })
    await waitFor(() => expect(app.ownerName).toHaveBeenCalledTimes(1))
    app.replaceSession(SECOND)
    otherTabStores(SECOND.user.id)
    await waitFor(() => expect(app.owners).toHaveBeenCalledTimes(2))
    await act(async () => {
      app.second.owners.resolve([{ id: SECOND.user.id, name: SECOND.user.name }])
    })
    await waitFor(() => expect(app.ownerName).toHaveBeenCalledTimes(2))

    await act(async () => {
      late.resolve('Арсен Тестовий')
    })
    expect(await ownerButton('Інший менеджер')).toBeTruthy()
    expect(document.body.textContent).not.toContain('Арсен Тестовий')
  })

  it('список людей, пришедший прежнему после смены пользователя, на экран не попадает', async () => {
    const late = deferred<ProjectOwner[]>()
    const app = await renderApp({ owners: () => late.promise })
    await waitFor(() => expect(app.owners).toHaveBeenCalledTimes(1))
    app.replaceSession(SECOND)
    otherTabStores(SECOND.user.id)
    await waitFor(() => expect(app.owners).toHaveBeenCalledTimes(2))

    await act(async () => {
      late.resolve([{ id: 'user-3', name: 'Богдана Вигадана' }])
    })
    fireEvent.click(await ownerButton('Інший менеджер'))
    expect(await screen.findByRole('menu')).toBeTruthy()
    expect(document.body.textContent).not.toContain('Богдана Вигадана')
  })

  it('правка прежнего, законченная после смены пользователя, не пишет в кэш нового', async () => {
    const app = await renderApp()
    fireEvent.click(await ownerButton('Арсен Тестовий'))
    const saved = deferred<void>()
    const contact = app.contacts.contact.bind(app.contacts)
    const update = app.contacts.updateContact.bind(app.contacts)
    app.contacts.updateContact = async (...args) => {
      await saved.promise
      return { ...(await update(...args)), firstName: 'Чужа' }
    }
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Богдана Вигадана' }))
    app.replaceSession(SECOND)
    // Новому пользователю сервер карточку больше не меняет: одна загрузка на вход.
    const load = vi.fn(contact)
    app.contacts.contact = load
    otherTabStores(SECOND.user.id)
    await ownerButton('Інший менеджер')
    expect(load).toHaveBeenCalled()

    await act(async () => {
      saved.resolve()
    })
    await act(async () => {
      await new Promise((done) => setTimeout(done, 20))
    })
    expect(screen.getByRole('heading', { level: 1 }).textContent).not.toContain('Чужа')
  })

  it('тот же пользователь вошёл снова — кэш жив: имя видно до нового ответа', async () => {
    const app = await renderApp()
    await ownerButton('Арсен Тестовий')
    app.ownerName.mockImplementation(() => new Promise(() => {}))
    app.signInAs(FIRST)
    await signOutByMenu()
    await signIn(app)
    expect(await ownerButton('Арсен Тестовий')).toBeTruthy()
    expect(app.listProjects).toHaveBeenCalledTimes(1)
  })

  it('чужая запись в localStorage и своя же сессия — экран и кэш остаются', async () => {
    const app = await renderApp()
    const button = await ownerButton('Арсен Тестовий')
    fireEvent(window, new StorageEvent('storage', { key: 'alpi.theme', newValue: 'dark' }))
    otherTabStores(FIRST.user.id)
    await act(async () => {
      await new Promise((done) => setTimeout(done, 20))
    })
    expect(button.isConnected).toBe(true)
    expect(app.listProjects).toHaveBeenCalledTimes(1)
  })
})

describe('createSessionCache', () => {
  it('другой пользователь — новый кэш, прежний пуст, его запрос отменён; тот же — кэш прежний', async () => {
    let session: Session | null = FIRST
    const initial = new QueryClient({ defaultOptions: { queries: { staleTime: 5 } } })
    const cache = createSessionCache(fakeAuthApi({ getSession: async () => session }), initial)
    const first = await cache.open()
    expect(first.queryClient).toBe(initial)
    initial.setQueryData(['ready'], 'перша')
    let signal: AbortSignal | undefined
    const running = initial.fetchQuery({
      queryKey: ['running'],
      queryFn: (context) => {
        signal = context.signal
        return new Promise<string>(() => {})
      },
    })
    running.catch(() => {})

    session = null
    expect((await cache.open()).queryClient).toBe(initial)
    session = FIRST
    expect((await cache.open()).cacheKey).toBe(first.cacheKey)
    expect(initial.getQueryData(['ready'])).toBe('перша')

    session = SECOND
    const second = await cache.open()
    expect(second.queryClient).not.toBe(initial)
    expect(second.cacheKey).not.toBe(first.cacheKey)
    expect(second.queryClient.getDefaultOptions()).toEqual(initial.getDefaultOptions())
    expect(second.queryClient.getQueryCache().getAll()).toEqual([])
    expect(initial.getQueryCache().getAll()).toEqual([])
    expect(signal?.aborted).toBe(true)
    await expect(running).rejects.toThrow()
  })

  it('кэш, который уже занял другой человек, новому не достаётся', async () => {
    const shared = new QueryClient()
    await createSessionCache(fakeAuthApi({ getSession: async () => FIRST }), shared).open()
    shared.setQueryData(['ready'], 'перша')
    const cache = createSessionCache(fakeAuthApi({ getSession: async () => SECOND }), shared)
    expect((await cache.open()).queryClient.getQueryData(['ready'])).toBeUndefined()
  })

  it('ответ о прежней сессии, обогнанный новым, кэш обратно не меняет', async () => {
    const answers = [deferred<Session | null>(), deferred<Session | null>()]
    let asked = 0
    const cache = createSessionCache(
      fakeAuthApi({ getSession: () => answers[asked++]?.promise ?? Promise.resolve(SECOND) }),
      new QueryClient(),
    )
    const older = cache.open()
    const newer = cache.open()
    answers[1]?.resolve(SECOND)
    const current = await newer
    answers[0]?.resolve(FIRST)
    await older
    expect(window.localStorage.getItem('alpi.session.user')).toBe(SECOND.user.id)
    expect((await cache.open()).queryClient).toBe(current.queryClient)
  })
})

describe('сессия не читается (createSessionCache)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })
  const refusal = (status: number, headers: Record<string, string> = {}) =>
    createAuthApi(async () => new Response(null, { status, headers })).getSession

  /** Ответы по очереди, последний повторяется. */
  function cacheOf(...answers: AuthApi['getSession'][]) {
    const getSession = vi.fn<AuthApi['getSession']>(() =>
      ((answers.length > 1 ? answers.shift() : answers[0]) ?? (async () => null))(),
    )
    return { getSession, cache: createSessionCache(fakeAuthApi({ getSession }), new QueryClient()) }
  }

  it.each(['Retry-After', 'X-Retry-After'])('пауза — из ответа сервера (%s)', async (header) => {
    const { getSession, cache } = cacheOf(refusal(429, { [header]: '7' }), async () => FIRST)
    const open = cache.open()
    await vi.advanceTimersByTimeAsync(6900)
    expect(getSession).toHaveBeenCalledTimes(1)
    expect(cache.trouble()).toBe('busy')
    await vi.advanceTimersByTimeAsync(200)
    expect((await open).session).toBe(FIRST)
    expect(cache.trouble()).toBeNull()
  })

  it('сервер паузу не назвал — паузы растут; названная слишком долгая — не дольше минуты', async () => {
    const { getSession, cache } = cacheOf(refusal(502))
    void cache.open()
    await vi.advanceTimersByTimeAsync(1000 + 2000 + 4000)
    expect(getSession).toHaveBeenCalledTimes(4)
    expect(cache.trouble()).toBe('offline')
    await vi.advanceTimersByTimeAsync(7900)
    expect(getSession).toHaveBeenCalledTimes(4)

    const long = cacheOf(refusal(429, { 'Retry-After': '3600' }), async () => FIRST)
    void long.cache.open()
    await vi.advanceTimersByTimeAsync(60_100)
    expect(long.getSession).toHaveBeenCalledTimes(2)
  })

  it('сервер молчит — через 15 с запрос прерван, показано сообщение, чтение повторяется', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
      const controller = new AbortController()
      setTimeout(() => controller.abort(new DOMException('timeout', 'TimeoutError')), ms)
      return controller.signal
    })
    const aborted = vi.fn()
    const silent = createAuthApi(
      (_, init) =>
        new Promise((_, reject) => {
          const { signal } = init ?? {}
          signal?.addEventListener('abort', () => {
            aborted()
            reject(signal.reason)
          })
        }),
    ).getSession
    const { getSession, cache } = cacheOf(silent, async () => FIRST)
    const open = cache.open()
    await vi.advanceTimersByTimeAsync(SESSION_TIMEOUT_MS - 1)
    expect(cache.trouble()).toBeNull()
    await vi.advanceTimersByTimeAsync(1)
    expect(aborted).toHaveBeenCalledTimes(1)
    expect(cache.trouble()).toBe('offline')
    await vi.advanceTimersByTimeAsync(1000)
    expect((await open).session).toBe(FIRST)
    expect(getSession).toHaveBeenCalledTimes(2)
    expect(cache.trouble()).toBeNull()
    timeout.mockRestore()
  })

  it('новый переход во время паузы спрашивает сам, прежний получает его ответ и не повторяет', async () => {
    const { getSession, cache } = cacheOf(refusal(429, { 'Retry-After': '30' }), async () => FIRST)
    const older = cache.open()
    await vi.advanceTimersByTimeAsync(10)
    expect((await cache.open()).session).toBe(FIRST)
    expect((await older).session).toBe(FIRST)
    await vi.advanceTimersByTimeAsync(120_000)
    expect(getSession).toHaveBeenCalledTimes(2)
    expect(cache.trouble()).toBeNull()
  })

  it('отказ более раннего запроса, когда новый уже ответил, сообщения не показывает', async () => {
    const first = deferred<Session | null>()
    const { cache } = cacheOf(
      () => first.promise,
      async () => FIRST,
    )
    const older = cache.open()
    await cache.open()
    first.reject(new TypeError('Failed to fetch'))
    expect((await older).session).toBe(FIRST)
    expect(cache.trouble()).toBeNull()
  })
})

describe('watchOtherUser', () => {
  it('страница вернулась из кэша браузера («назад») — смена замечена; после отписки — тишина', () => {
    const onChange = vi.fn()
    const stop = watchOtherUser(FIRST.user.id, onChange)
    window.localStorage.setItem('alpi.session.user', FIRST.user.id)
    fireEvent(window, new Event('pageshow'))
    expect(onChange).not.toHaveBeenCalled()
    window.localStorage.setItem('alpi.session.user', SECOND.user.id)
    fireEvent(window, new Event('pageshow'))
    expect(onChange).toHaveBeenCalledTimes(1)
    stop()
    fireEvent(window, new Event('pageshow'))
    fireEvent(window, new Event('storage'))
    expect(onChange).toHaveBeenCalledTimes(1)
  })
})
