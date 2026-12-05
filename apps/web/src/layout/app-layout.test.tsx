import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { describe, expect, it } from 'vitest'
import { axeViolations } from '../components/filter-menu/axe.ts'
import { fakeProjectsApi } from '../components/project-switcher/fake-projects-api.ts'
import { createI18n, LANGUAGE_STORAGE_KEY, type Language } from '../i18n/index.ts'
import { createAppRouter } from '../router.tsx'
import { fakeAuthApi } from '../routes/auth/fake-auth-api.ts'
import type { DuplicatesApi } from '../routes/duplicates/duplicates-api.ts'
import { createFakeDuplicatesApi } from '../routes/duplicates/fake-duplicates-api.ts'
import { setViewportWidth } from '../test/viewport.ts'
import { type NotificationsApi, NotificationsApiProvider } from './notifications-bell.tsx'

/** Колокольчик без сети: пустой список, 15 минут (тикет crm-tasks/11). */
const quietNotifications: NotificationsApi = {
  list: async () => ({ data: [], next_cursor: null }),
  unreadCount: async () => 0,
  markRead: async () => {},
  reminderMinutes: async () => 15,
  saveReminderMinutes: async (_projectId, minutes) => minutes,
}

// Настоящее дерево маршрутов в памяти; стартуем с раздела, а не с главной,
// чтобы не ходить в API за /health. Пользователь уже вошёл с 2FA (подставной клиент входа).
async function renderApp(
  language: Language = 'uk',
  { path = '/p/alpi/deals', duplicates }: { path?: string; duplicates?: DuplicatesApi } = {},
) {
  const router = createAppRouter({
    history: createMemoryHistory({ initialEntries: [path] }),
    auth: fakeAuthApi(),
    projects: fakeProjectsApi(),
    ...(duplicates ? { duplicatesCounter: duplicates } : {}),
  })
  render(
    <I18nextProvider i18n={createI18n(language)}>
      <NotificationsApiProvider api={quietNotifications}>
        <RouterProvider router={router} />
      </NotificationsApiProvider>
    </I18nextProvider>,
  )
  await screen.findByRole('heading', { level: 1 })
  return router
}

/** Пункты левой панели в порядке Pipedrive (тикет crm-pipedrive-look/07), логотип первым. */
const NAV_ORDER = ['Головна', 'Угоди', 'Задачі', 'Контакти', 'Організації', 'Звіти', 'Налаштування']

function navLinkNames(nav: HTMLElement) {
  return within(nav)
    .getAllByRole('link')
    .map((link) => link.textContent)
}

describe('каркас интерфейса', () => {
  it('рендерит шапку с местами под проект, поиск, уведомления, профиль и левое меню', async () => {
    await renderApp()

    const header = screen.getByRole('banner')
    expect(within(header).getByText('Alpi CRM')).toBeTruthy()
    expect(within(header).getByRole('combobox', { name: 'Проєкт' })).toBeTruthy()
    expect(within(header).getByRole('combobox', { name: 'Швидкий пошук' })).toBeTruthy()
    // Колокольчик включён (тикет crm-tasks/11).
    expect(
      within(header).getByRole('button', { name: 'Сповіщення' }).hasAttribute('disabled'),
    ).toBe(false)
    expect(within(header).getByRole('button', { name: 'Профіль' })).toBeTruthy()

    const nav = screen.getByRole('navigation', { name: 'Головне меню' })
    expect(navLinkNames(nav)).toEqual(NAV_ORDER)
    expect(screen.getByRole('main').textContent).toContain('Угоди')
  })

  it('левая панель: иконки в порядке Pipedrive, подпись — имя ссылки, активный пункт отмечен', async () => {
    setViewportWidth(1280)
    await renderApp()

    const nav = screen.getByRole('navigation', { name: 'Головне меню' })
    // Широкий экран — узкая панель иконок, подпись — подсказка при наведении и фокусе.
    expect(nav.classList.contains('app-nav--rail')).toBe(true)
    for (const name of NAV_ORDER) {
      const link = within(nav).getByRole('link', { name })
      // Иконка декоративная, имя ссылки — подпись.
      expect(link.querySelector('svg, .ui-mark')?.getAttribute('aria-hidden')).toBe('true')
    }
    expect(
      within(nav)
        .getAllByRole('link')
        .filter((link) => link.getAttribute('aria-current') === 'page')
        .map((link) => link.textContent),
    ).toEqual(['Угоди'])

    fireEvent.click(within(nav).getByRole('link', { name: 'Задачі' }))
    await screen.findByRole('heading', { level: 1, name: 'Задачі' })
    expect(within(nav).getByRole('link', { name: 'Задачі' }).getAttribute('aria-current')).toBe(
      'page',
    )
    expect(within(nav).getByRole('link', { name: 'Угоди' }).getAttribute('aria-current')).toBeNull()
    expect(await axeViolations(nav)).toEqual([])
  })

  it('логотип ведёт на канбан', async () => {
    setViewportWidth(1280)
    const router = await renderApp('uk', { path: '/p/alpi/contacts' })

    const nav = screen.getByRole('navigation', { name: 'Головне меню' })
    // Логотип не отмечен активным ни на одном экране.
    expect(
      within(nav).getByRole('link', { name: 'Головна' }).getAttribute('aria-current'),
    ).toBeNull()
    fireEvent.click(within(nav).getByRole('link', { name: 'Головна' }))
    expect(await screen.findByRole('heading', { level: 1, name: 'Угоди' })).toBeTruthy()
    expect(router.state.location.pathname).toBe('/p/alpi/deals')
  })

  it('«Дублі» — последним пунктом и только с правом', async () => {
    setViewportWidth(1280)
    await renderApp('uk', { duplicates: createFakeDuplicatesApi([], { contact: 1, deal: 0 }) })

    const nav = screen.getByRole('navigation', { name: 'Головне меню' })
    await within(nav).findByRole('link', { name: 'Дублі' })
    expect(navLinkNames(nav)).toEqual([...NAV_ORDER, 'Дублі'])
  })

  it('без права на дубли пункта «Дублі» нет', async () => {
    setViewportWidth(1280)
    await renderApp('uk', {
      duplicates: createFakeDuplicatesApi([], { contact: null, deal: null }),
    })

    const nav = screen.getByRole('navigation', { name: 'Головне меню' })
    expect(navLinkNames(nav)).toEqual(NAV_ORDER)
    expect(within(nav).queryByRole('link', { name: 'Дублі' })).toBeNull()
  })

  it('адрес /p/<код>/ открывает канбан, а не заглушку', async () => {
    const router = await renderApp('uk', { path: '/p/alpi/' })

    expect(await screen.findByRole('heading', { level: 1, name: 'Угоди' })).toBeTruthy()
    expect(router.state.location.pathname).toBe('/p/alpi/deals')
  })

  it('переключение языка меняет тексты шапки, меню и страницы', async () => {
    await renderApp('uk')

    fireEvent.click(screen.getByRole('button', { name: 'Російська' }))

    const nav = await screen.findByRole('navigation', { name: 'Главное меню' })
    expect(within(nav).getByRole('link', { name: 'Сделки' })).toBeTruthy()
    expect(screen.getByRole('combobox', { name: 'Быстрый поиск' })).toBeTruthy()
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Сделки')
    expect(screen.getByRole('button', { name: 'Русский' }).getAttribute('aria-pressed')).toBe(
      'true',
    )
    expect(window.localStorage.getItem(LANGUAGE_STORAGE_KEY)).toBe('ru')
  })

  it('на ширине 375 px меню свёрнуто и открывается кнопкой', async () => {
    setViewportWidth(375)
    await renderApp()

    const toggle = screen.getByRole('button', { name: 'Відкрити меню' })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(screen.queryByRole('navigation')).toBeNull()

    fireEvent.click(toggle)
    const nav = screen.getByRole('navigation', { name: 'Головне меню' })
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(toggle.getAttribute('aria-label')).toBe('Закрити меню')
    // На телефоне — не узкая панель: подписи стоят рядом с иконками.
    expect(nav.classList.contains('app-nav--rail')).toBe(false)
    expect(
      Array.from(nav.querySelectorAll('.app-nav__label')).map((label) => label.textContent),
    ).toEqual(NAV_ORDER)
    expect(await axeViolations(nav)).toEqual([])

    // Переход в раздел закрывает меню, чтобы оно не загораживало открытый экран.
    fireEvent.click(within(nav).getByRole('link', { name: 'Контакти' }))
    expect(await screen.findByRole('heading', { level: 1, name: 'Контакти' })).toBeTruthy()
    expect(screen.queryByRole('navigation')).toBeNull()
  })

  it('на широком экране меню видно всегда, кнопки меню нет', async () => {
    setViewportWidth(1280)
    await renderApp()

    expect(screen.getByRole('navigation', { name: 'Головне меню' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Відкрити меню' })).toBeNull()
  })

  it('после расширения окна и нового сужения меню снова свёрнуто', async () => {
    // Начинаем с широкого окна: happy-dom 21 не шлёт первое событие change, если подписка
    // сделана, когда запрос уже совпадал (внутренний флаг стартует с false).
    setViewportWidth(1280)
    await renderApp()
    act(() => setViewportWidth(375))
    fireEvent.click(screen.getByRole('button', { name: 'Відкрити меню' }))
    expect(screen.getByRole('navigation')).toBeTruthy()

    act(() => setViewportWidth(1280))
    expect(screen.getByRole('navigation')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Закрити меню' })).toBeNull()

    act(() => setViewportWidth(375))
    expect(screen.queryByRole('navigation')).toBeNull()
    expect(
      screen.getByRole('button', { name: 'Відкрити меню' }).getAttribute('aria-expanded'),
    ).toBe('false')
  })
})
