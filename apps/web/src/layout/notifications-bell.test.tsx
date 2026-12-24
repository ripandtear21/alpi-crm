import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { axeViolations } from '../components/filter-menu/axe.ts'
import { fakeProjectsApi } from '../components/project-switcher/fake-projects-api.ts'
import {
  FAKE_TASK_IDS,
  type FakeTasksApi,
  fakeTask,
  fakeTasksApi,
} from '../components/task-form/fake-tasks-api.ts'
import { TasksApiProvider } from '../components/task-form/tasks-api-context.tsx'
import { fakePreferencesApi } from '../format/fake-preferences-api.ts'
import { FormatProvider } from '../format/format-provider.tsx'
import type { PreferencesApi } from '../format/preferences-api.ts'
import { createI18n, type Language } from '../i18n/index.ts'
import { createAppRouter } from '../router.tsx'
import { fakeAuthApi } from '../routes/auth/fake-auth-api.ts'
import {
  createNotificationsApi,
  type NotificationItem,
  type NotificationsApi,
  NotificationsApiProvider,
  NotificationsBell,
  UNREAD_REFRESH_MS,
} from './notifications-bell.tsx'

// Колокольчик (тикет crm-tasks/11): число непрочитанных, список, «прочитано», окно задачи по
// клику и «Нагадувати за». Настоящий клиент createNotificationsApi поверх подставного fetch —
// «сервера» в памяти, который запоминает запросы и минуты напоминания между отрисовками
// (перезагрузка страницы — новый кэш запросов при том же сервере).

const PROJECT = 'project-1'

interface Request {
  method: string
  path: string
  body: unknown
}

function fakeServer(items: NotificationItem[]) {
  const state = {
    items: [...items],
    settings: { reminderMinutes: 15, morningHour: 9 as number | null },
  }
  const requests: Request[] = []
  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined
    const headers = new Headers(init?.headers)
    expect(headers.get('x-project-id')).toBe(PROJECT)
    requests.push({ method, path: url, body })
    if (method === 'GET' && url === '/api/v1/notifications') {
      return Response.json({ data: state.items, next_cursor: null })
    }
    if (method === 'GET' && url === '/api/v1/notifications/unread-count') {
      return Response.json({ count: state.items.filter((n) => n.readAt === null).length })
    }
    if (method === 'POST' && url === '/api/v1/notifications/read') {
      const ids = (body as { ids?: string[] }).ids
      let updated = 0
      for (const item of state.items) {
        if (item.readAt === null && (ids === undefined || ids.includes(item.id))) {
          item.readAt = '2026-12-03T10:00:00.000Z'
          updated += 1
        }
      }
      return Response.json({ updated })
    }
    if (url === '/api/v1/notifications/settings') {
      if (method === 'PUT') Object.assign(state.settings, body)
      return Response.json(state.settings)
    }
    return new Response(null, { status: 404 })
  })
  return { state, requests, fetchImpl: fetchImpl as unknown as typeof fetch }
}

function item(fields: Partial<NotificationItem> & Pick<NotificationItem, 'id'>): NotificationItem {
  return {
    kind: 'task_assigned',
    count: 1,
    task: null,
    deal: null,
    form: null,
    taskStartAt: null,
    taskDay: null,
    actor: null,
    createdAt: '2026-12-03T09:00:00.000Z',
    readAt: null,
    ...fields,
  }
}

function renderBell(
  server: ReturnType<typeof fakeServer>,
  tasks: FakeTasksApi = fakeTasksApi(),
  preferences?: PreferencesApi,
) {
  return render(
    <I18nextProvider i18n={createI18n('uk')}>
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <FormatProvider api={preferences} userId={FAKE_TASK_IDS.me} projectId={PROJECT}>
          <TasksApiProvider api={tasks}>
            <NotificationsApiProvider api={createNotificationsApi(server.fetchImpl)}>
              <NotificationsBell projectId={PROJECT} currentUserId={FAKE_TASK_IDS.me} />
            </NotificationsApiProvider>
          </TasksApiProvider>
        </FormatProvider>
      </QueryClientProvider>
    </I18nextProvider>,
  )
}

const bell = () => screen.getByRole('button', { name: 'Сповіщення' })

describe('колокольчик', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('сброс входа: кто сбросил; «Задача недоступна» и ссылки нет (тикет crm-build/31)', async () => {
    const server = fakeServer([
      item({
        id: 'n-1',
        kind: 'sign_in_reset',
        actor: { type: 'user', id: FAKE_TASK_IDS.olena, name: 'Олена Вигадана' },
      }),
    ])
    renderBell(server)
    fireEvent.click(bell())
    const panel = await screen.findByRole('dialog', { name: 'Сповіщення' })
    const row = await within(panel).findByRole('listitem')
    expect(row.textContent).toContain('Ваш вхід скинуто')
    expect(row.textContent).toContain('Хто скинув: Олена Вигадана')
    expect(row.textContent).not.toContain('Задача недоступна')
    expect(within(row).queryByRole('button')).toBeNull()
  })

  it('показывает число непрочитанных, список и «Позначити все прочитаним»', async () => {
    const task = fakeTask({ subject: 'Дзвінок клієнту', startTime: '10:00' })
    const server = fakeServer([
      item({
        id: 'n-3',
        kind: 'task_assigned',
        task: { id: task.id, subject: task.subject, startDate: '2026-12-10', startTime: '10:00' },
        actor: { type: 'user', id: FAKE_TASK_IDS.olena, name: 'Олена Вигадана' },
      }),
      item({
        id: 'n-2',
        kind: 'task_reminder',
        task: { id: task.id, subject: task.subject, startDate: '2026-12-10', startTime: '10:00' },
        taskStartAt: '2026-12-10T08:00:00.000Z',
      }),
      item({
        id: 'n-1',
        count: 3,
        actor: { type: 'api_key', id: 'key-1', name: 'Автоматизація' },
        readAt: '2026-12-02T10:00:00.000Z',
      }),
    ])
    renderBell(server)

    // Число — значок над углом кнопки, не часть её имени; читается из описания кнопки.
    const badge = await screen.findByText('2')
    expect(badge.closest('[aria-hidden="true"]')).not.toBeNull()
    expect(bell().contains(badge)).toBe(false)
    expect(bell().textContent).toBe('')
    const description = document.getElementById(bell().getAttribute('aria-describedby') ?? '')
    expect(description?.textContent).toBe('Непрочитаних: 2')
    expect(await axeViolations(bell().parentElement as HTMLElement)).toEqual([])
    fireEvent.click(bell())
    const panel = await screen.findByRole('dialog', { name: 'Сповіщення' })
    expect(await within(panel).findByText('Вам призначили задачу')).toBeTruthy()
    expect(within(panel).getByText('Від: Олена Вигадана')).toBeTruthy()
    expect(within(panel).getByText('Нагадування про задачу')).toBeTruthy()
    expect(within(panel).getByText('Вам передали задачі: 3')).toBeTruthy()
    expect(within(panel).getByText('Від: Автоматизація')).toBeTruthy()
    expect(within(panel).getAllByRole('button', { name: /Дзвінок клієнту/ })).toHaveLength(2)

    fireEvent.click(within(panel).getByRole('button', { name: 'Позначити все прочитаним' }))
    await waitFor(() =>
      expect(server.requests).toContainEqual({
        method: 'POST',
        path: '/api/v1/notifications/read',
        body: {},
      }),
    )
    await waitFor(() => expect(within(bell()).queryByText('2')).toBeNull())
  })

  // Время уведомления — модулем формата по личным настройкам (тикет crm-pipedrive-look/40).
  // 15:13 по часам браузера: момент показывается в поясе браузера.
  it('время уведомления: dmy и 24h — «03.12.2026 15:13», us и 12h — «Dec 3, 2026, 3:13 PM»', async () => {
    const createdAt = new Date(2026, 11, 3, 15, 13).toISOString()
    async function time() {
      const panel = await screen.findByRole('dialog', { name: 'Сповіщення' })
      const text = await within(panel).findByText('Вам призначили задачу')
      return () => text.closest('li')?.querySelector('time')?.textContent
    }

    const plain = renderBell(fakeServer([item({ id: 'n-1', createdAt })]))
    fireEvent.click(bell())
    expect((await time())()).toBe('03.12.2026 15:13')
    plain.unmount()

    const preferences = fakePreferencesApi({ language: 'uk', dateFormat: 'us', timeFormat: '12h' })
    renderBell(fakeServer([item({ id: 'n-1', createdAt })]), fakeTasksApi(), preferences)
    fireEvent.click(bell())
    const shown = await time()
    await waitFor(() => expect(shown()).toBe('Dec 3, 2026, 3:13\u00a0PM'))
  })

  it('пустой список — «Сповіщень немає.», числа нет', async () => {
    const server = fakeServer([])
    renderBell(server)
    fireEvent.click(bell())
    expect(await screen.findByText('Сповіщень немає.')).toBeTruthy()
    expect(within(bell()).queryByText('0')).toBeNull()
  })

  it('дату задачи сняли — «Без дати», и задача открывается (тикет crm-tasks/16)', async () => {
    const tasks = fakeTasksApi()
    const task = fakeTask({ subject: 'Колись подзвонити', startDate: null })
    tasks.tasks.push(task)
    const { id, subject } = task
    const server = fakeServer([
      item({ id: 'n-1', task: { id, subject, startDate: null, startTime: null } }),
    ])
    renderBell(server, tasks)
    fireEvent.click(bell())
    const button = await screen.findByRole('button', { name: /Колись подзвонити/ })
    expect(button.textContent).toBe('Колись подзвонити · Без дати')
    fireEvent.click(button)
    expect(await screen.findByRole('dialog', { name: 'Змінити задачу' })).toBeTruthy()
  })

  it('клик по задаче открывает окно задачи и отмечает уведомление прочитанным', async () => {
    const tasks = fakeTasksApi()
    const task = fakeTask({ subject: 'Зустріч з клієнтом', startTime: '11:00' })
    tasks.tasks.push(task)
    const server = fakeServer([
      item({
        id: 'n-1',
        task: { id: task.id, subject: task.subject, startDate: '2026-12-10', startTime: '11:00' },
        actor: { type: 'user', id: FAKE_TASK_IDS.olena, name: 'Олена Вигадана' },
      }),
    ])
    renderBell(server, tasks)

    fireEvent.click(bell())
    fireEvent.click(await screen.findByRole('button', { name: /Зустріч з клієнтом/ }))
    expect(await screen.findByRole('dialog', { name: 'Змінити задачу' })).toBeTruthy()
    await waitFor(() =>
      expect(server.requests).toContainEqual({
        method: 'POST',
        path: '/api/v1/notifications/read',
        body: { ids: ['n-1'] },
      }),
    )
  })

  it('«Нагадувати за 5 хв» отправляет PUT /v1/notifications/settings и показывается после перезагрузки', async () => {
    const server = fakeServer([])
    const first = renderBell(server)
    fireEvent.click(bell())
    const select = (await screen.findByRole('combobox', {
      name: 'Нагадувати за',
    })) as HTMLSelectElement
    await waitFor(() => expect(select.value).toBe('15'))
    expect([...select.options].map((o) => o.textContent)).toEqual([
      '0 хв',
      '5 хв',
      '10 хв',
      '15 хв',
      '30 хв',
      '60 хв',
    ])

    fireEvent.change(select, { target: { value: '5' } })
    await waitFor(() =>
      expect(server.requests).toContainEqual({
        method: 'PUT',
        path: '/api/v1/notifications/settings',
        body: { reminderMinutes: 5 },
      }),
    )

    first.unmount()
    renderBell(server)
    fireEvent.click(bell())
    const again = (await screen.findByRole('combobox', {
      name: 'Нагадувати за',
    })) as HTMLSelectElement
    await waitFor(() => expect(again.value).toBe('5'))
  })

  it('час утреннего напоминания: по умолчанию 9:00, выбор уходит один, «Не нагадувати» — null (тикет crm-tasks/18)', async () => {
    const server = fakeServer([])
    const first = renderBell(server)
    const hour = async () =>
      (await screen.findByRole('combobox', {
        name: 'Задачі без часу — нагадувати\u00a0о',
      })) as HTMLSelectElement
    fireEvent.click(bell())
    const select = await hour()
    expect(select.value).toBe('9')
    expect(select.selectedOptions[0]?.textContent).toBe('09:00')
    expect([...select.options].map((o) => o.textContent).slice(0, 3)).toEqual([
      'Не нагадувати',
      '00:00',
      '01:00',
    ])
    expect(select.options).toHaveLength(25)
    expect(await axeViolations(screen.getByRole('dialog', { name: 'Сповіщення' }))).toEqual([])

    fireEvent.change(select, { target: { value: '0' } })
    await waitFor(() => expect(server.state.settings.morningHour).toBe(0))
    await waitFor(() => expect(select.disabled).toBe(false))
    fireEvent.change(select, { target: { value: '' } })
    await waitFor(() => expect(server.state.settings.morningHour).toBeNull())
    expect(server.requests.filter((r) => r.method === 'PUT').map((r) => r.body)).toEqual([
      { morningHour: 0 },
      { morningHour: null },
    ])

    first.unmount()
    renderBell(server)
    fireEvent.click(bell())
    expect((await hour()).selectedOptions[0]?.textContent).toBe('Не нагадувати')
  })

  it('утреннее напоминание об одной задаче — «Задача на сьогодні», клик открывает задачу (тикет crm-tasks/18)', async () => {
    const tasks = fakeTasksApi()
    const task = fakeTask({ subject: 'Надіслати договір' })
    tasks.tasks.push(task)
    const server = fakeServer([
      item({
        id: 'n-1',
        kind: 'task_morning',
        taskDay: '2026-12-10',
        task: { id: task.id, subject: task.subject, startDate: '2026-12-10', startTime: null },
      }),
    ])
    renderBell(server, tasks)
    fireEvent.click(bell())
    expect(await screen.findByText('Задача на сьогодні')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Надіслати договір · 10.12.2026' }))
    expect(await screen.findByRole('dialog', { name: 'Змінити задачу' })).toBeTruthy()
  })

  it('отказ «прочитано» и времени напоминания виден строкой; закрыли список — строки нет (тикет crm-pipedrive-look/77)', async () => {
    const task = fakeTask({ subject: 'Зустріч з клієнтом' })
    const tasks = fakeTasksApi()
    tasks.tasks.push(task)
    const server = fakeServer([
      item({
        id: 'n-1',
        task: { id: task.id, subject: task.subject, startDate: '2026-12-10', startTime: null },
      }),
    ])
    const answer = server.fetchImpl
    let refused = true
    // Чтение отвечает, правки обрываются: связь пропала на время отправки.
    server.fetchImpl = async (input, init) => {
      if (refused && (init?.method ?? 'GET') !== 'GET') throw new TypeError('Failed to fetch')
      return answer(input, init)
    }
    renderBell(server, tasks)
    await screen.findByText('1')
    fireEvent.click(bell())
    const panel = await screen.findByRole('dialog', { name: 'Сповіщення' })
    const readAll = within(panel).getByRole('button', { name: 'Позначити все прочитаним' })
    fireEvent.click(readAll)
    const READ_FAILED = 'Не вдалося позначити прочитаним. Спробуйте ще раз.'
    expect((await within(panel).findByRole('alert')).textContent).toBe(READ_FAILED)

    const select = (await within(panel).findByRole('combobox', {
      name: 'Нагадувати за',
    })) as HTMLSelectElement
    fireEvent.change(select, { target: { value: '5' } })
    await waitFor(() =>
      expect(within(panel).getByRole('alert').textContent).toBe(
        'Не вдалося зберегти час нагадування. Спробуйте ще раз.',
      ),
    )
    expect(select.value).toBe('15')

    fireEvent.click(bell())
    fireEvent.click(bell())
    expect(screen.queryByRole('alert')).toBeNull()

    // Задача закрывает список раньше отказа: строка ждёт следующего открытия.
    fireEvent.click(await screen.findByRole('button', { name: /Зустріч з клієнтом/ }))
    await screen.findByRole('dialog', { name: 'Змінити задачу' })
    fireEvent.click(bell())
    expect((await screen.findByRole('alert')).textContent).toBe(READ_FAILED)

    refused = false
    fireEvent.click(screen.getByRole('button', { name: 'Позначити все прочитаним' }))
    await waitFor(() => expect(screen.queryByText('1')).toBeNull())
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('число непрочитанных перечитывается раз в 30 секунд', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const server = fakeServer([item({ id: 'n-1', task: null, count: 2 })])
    renderBell(server)
    // Счётчик — рядом с кнопкой, в блоке колокольчика (тикет crm-pipedrive-look/63).
    const root = () => bell().parentElement as HTMLElement
    expect(await within(root()).findByText('1')).toBeTruthy()

    server.state.items.push(item({ id: 'n-2', count: 2 }))
    await act(async () => {
      await vi.advanceTimersByTimeAsync(UNREAD_REFRESH_MS)
    })
    expect(await within(root()).findByText('2')).toBeTruthy()
  })
})

describe('ссылки колокольчика: повторная регистрация (crm-intake/17) и утро (crm-tasks/18)', () => {
  /** Настоящая шапка на канбане проекта `alpi`: ссылкам нужен маршрутизатор. */
  async function openBell(items: NotificationItem[], language: Language = 'uk') {
    const read: (readonly string[] | undefined)[] = []
    const api: NotificationsApi = {
      list: async () => ({ data: items, next_cursor: null }),
      unreadCount: async () => items.length,
      markRead: async (_projectId, ids) => {
        read.push(ids)
      },
      settings: async () => ({ reminderMinutes: 15, morningHour: 9 }),
      saveSettings: async () => ({ reminderMinutes: 15, morningHour: 9 }),
    }
    const router = createAppRouter({
      history: createMemoryHistory({ initialEntries: ['/p/alpi/deals'] }),
      auth: fakeAuthApi(),
      projects: fakeProjectsApi(),
    })
    render(
      <I18nextProvider i18n={createI18n(language)}>
        <NotificationsApiProvider api={api}>
          <RouterProvider router={router} />
        </NotificationsApiProvider>
      </I18nextProvider>,
    )
    const name = language === 'uk' ? 'Сповіщення' : 'Уведомления'
    fireEvent.click(await screen.findByRole('button', { name }))
    const panel = await screen.findByRole('dialog', { name })
    await within(panel).findAllByRole('listitem')
    return { router, panel, read }
  }

  const DEAL = '00000000-0000-4000-9a00-000000000003'
  const repeat = (fields: Partial<NotificationItem> = {}) =>
    item({
      id: 'n-1',
      kind: 'repeat_registration',
      deal: { id: DEAL, title: 'Олена Вигадана · Вебінар' },
      form: 'Безкоштовний урок',
      ...fields,
    })

  it('форма и ссылка на сделку; нажатие закрывает список, отмечает прочитанным и открывает сделку', async () => {
    const { router, panel, read } = await openBell([repeat()])
    expect(panel.textContent).toContain('Повторна реєстрація клієнта')
    expect(panel.textContent).toContain('Форма: Безкоштовний урок')
    expect(panel.textContent).not.toContain('Задача недоступна')
    expect(await axeViolations(panel)).toEqual([])
    fireEvent.click(within(panel).getByRole('link', { name: 'Олена Вигадана · Вебінар' }))
    await waitFor(() => expect(router.state.location.pathname).toBe(`/p/alpi/deals/${DEAL}`))
    expect(read).toEqual([['n-1']])
    expect(screen.queryByRole('dialog', { name: 'Сповіщення' })).toBeNull()
  })

  it('утром задач больше пяти: одна строка с числом, ссылка — свои задачи того дня', async () => {
    const morning = item({ id: 'n-1', kind: 'task_morning', count: 6, taskDay: '2026-12-10' })
    const { router, panel, read } = await openBell([morning])
    const row = within(panel).getByRole('listitem')
    expect(row.textContent).toContain('На сьогодні 6 задач')
    expect(row.textContent).toContain('Без часу')
    expect(await axeViolations(panel)).toEqual([])
    fireEvent.click(within(row).getByRole('link', { name: 'Відкрити задачі за 10.12.2026' }))
    // День экран задач забирает из адреса: остаётся выбор «Я».
    await waitFor(() => expect(router.state.location.pathname).toBe('/p/alpi/tasks'))
    await waitFor(() => expect(router.state.location.search).toEqual({ owner: 'me' }))
    const from = (await screen.findByLabelText('З')) as HTMLInputElement
    expect([from.value, (screen.getByLabelText('По') as HTMLInputElement).value]).toEqual([
      '2026-12-10',
      '2026-12-10',
    ])
    expect(read).toEqual([['n-1']])
  })

  it('число задач утром — в нужной форме, по-русски тоже', async () => {
    const rows = [6, 21, 22].map((count) =>
      item({ id: `n-${count}`, kind: 'task_morning', count, taskDay: '2026-12-10' }),
    )
    const { panel } = await openBell(rows, 'ru')
    expect(
      within(panel)
        .getAllByRole('listitem')
        .map((row) => row.querySelector('.notifications__text')?.textContent),
    ).toEqual(['На сегодня 6 задач', 'На сегодня 21 задача', 'На сегодня 22 задачи'])
  })

  it('сделка не видна — «Угода недоступна» без ссылки; по-русски — тоже', async () => {
    const { panel } = await openBell([repeat({ deal: null, form: null })], 'ru')
    expect(panel.textContent).toContain('Повторная регистрация клиента')
    expect(panel.textContent).toContain('Сделка недоступна')
    expect(within(panel).queryByRole('link')).toBeNull()
  })
})
