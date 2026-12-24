import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { I18nextProvider } from 'react-i18next'
import { describe, expect, it, vi } from 'vitest'
import { axeViolations } from '../components/filter-menu/axe.ts'
import { fakeProjectsApi } from '../components/project-switcher/fake-projects-api.ts'
import { createI18n } from '../i18n/index.ts'
import { createAppRouter } from '../router.tsx'
import { type AuthApi, createAuthApi } from '../routes/auth/auth-api.ts'
import { fakeAuthApi } from '../routes/auth/fake-auth-api.ts'
import { setViewportWidth } from '../test/viewport.ts'
import { sectionTitleKey } from './app-header.tsx'
import { type NotificationsApi, NotificationsApiProvider } from './notifications-bell.tsx'

// Меню аватара в шапке (тикет crm-pipedrive-look/06; Pipedrive — меню пользователя,
// docs/research/pipedrive-screens.md §1.4): круг с инициалами, имя и email сверху, пункты
// «Особисті налаштування» и «Вийти». Переключателей языка и темы в шапке больше нет — они на
// странице личных настроек.

const quietNotifications: NotificationsApi = {
  list: async () => ({ data: [], next_cursor: null }),
  unreadCount: async () => 0,
  markRead: async () => {},
  settings: async () => ({ reminderMinutes: 15, morningHour: 9 }),
  saveSettings: async () => ({ reminderMinutes: 15, morningHour: 9 }),
}

/** Каркас на канбане проекта `alpi`; вошёл «Власник» (owner@example.test) с 2FA. */
async function renderApp(auth: AuthApi = fakeAuthApi()) {
  const router = createAppRouter({
    history: createMemoryHistory({ initialEntries: ['/p/alpi/deals'] }),
    auth,
    projects: fakeProjectsApi(),
  })
  render(
    <I18nextProvider i18n={createI18n('uk')}>
      <NotificationsApiProvider api={quietNotifications}>
        <RouterProvider router={router} />
      </NotificationsApiProvider>
    </I18nextProvider>,
  )
  await screen.findByRole('heading', { level: 1, name: 'Угоди' })
  const avatar = within(screen.getByRole('banner')).getByRole('button', { name: 'Профіль' })
  return { router, avatar }
}

const itemNames = (menu: HTMLElement) =>
  within(menu)
    .getAllByRole('menuitem')
    .map((item) => item.textContent)

describe('меню аватара', () => {
  it('аватар — круг с инициалами; мышью открывается меню: имя, email, два пункта', async () => {
    const user = userEvent.setup()
    const { avatar } = await renderApp()
    expect(avatar.hasAttribute('disabled')).toBe(false)
    expect(avatar.getAttribute('aria-haspopup')).toBe('menu')
    expect(avatar.textContent).toBe('В')

    await user.click(avatar)
    const menu = screen.getByRole('menu', { name: 'Профіль' })
    expect(avatar.getAttribute('aria-expanded')).toBe('true')
    expect(within(menu).getByText('Власник')).toBeTruthy()
    expect(within(menu).getByText('owner@example.test')).toBeTruthy()
    expect(itemNames(menu)).toEqual(['Особисті налаштування', 'Вийти'])
    expect(await axeViolations(screen.getByRole('banner'))).toEqual([])

    // Повторное нажатие закрывает меню.
    await user.click(avatar)
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('с клавиатуры: Enter открывает, стрелки ходят по пунктам, Esc закрывает и возвращает фокус', async () => {
    const user = userEvent.setup()
    const { avatar } = await renderApp()

    avatar.focus()
    await user.keyboard('{Enter}')
    expect(document.activeElement).toBe(
      screen.getByRole('menuitem', { name: 'Особисті налаштування' }),
    )
    await user.keyboard('{ArrowDown}')
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Вийти' }))
    await user.keyboard('{Escape}')
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(avatar)

    // Стрелка вниз на кнопке тоже открывает меню.
    await user.keyboard('{ArrowDown}')
    expect(screen.getByRole('menu', { name: 'Профіль' })).toBeTruthy()
  })

  it('«Особисті налаштування» с клавиатуры открывает страницу /p/<код>/profile', async () => {
    const user = userEvent.setup()
    const { router, avatar } = await renderApp()

    avatar.focus()
    await user.keyboard('{ArrowDown}')
    await user.keyboard('{Enter}')
    expect(
      await screen.findByRole('heading', { level: 1, name: 'Особисті налаштування' }),
    ).toBeTruthy()
    expect(router.state.location.pathname).toBe('/p/alpi/profile')
  })

  it('«Вийти» закрывает сессию и ведёт на /sign-in', async () => {
    const user = userEvent.setup()
    const signOut = vi.fn(async () => {})
    const { router, avatar } = await renderApp(fakeAuthApi({ signOut }))

    await user.click(avatar)
    await user.click(screen.getByRole('menuitem', { name: 'Вийти' }))
    await waitFor(() => expect(router.state.location.pathname).toBe('/sign-in'))
    expect(signOut).toHaveBeenCalledOnce()
    expect(await screen.findByRole('heading', { level: 1, name: 'Вхід' })).toBeTruthy()
  })

  it('выход не удался — сообщение, пользователь остаётся на экране', async () => {
    const user = userEvent.setup()
    const signOut = vi.fn(async () => {
      throw new Error('503')
    })
    const { router, avatar } = await renderApp(fakeAuthApi({ signOut }))

    await user.click(avatar)
    await user.click(screen.getByRole('menuitem', { name: 'Вийти' }))
    expect(await screen.findByText('Не вдалося вийти. Спробуйте ще раз.')).toBeTruthy()
    expect(router.state.location.pathname).toBe('/p/alpi/deals')
  })

  it('настоящий клиент входа: API ответил 503 на выход — сообщение, адрес не меняется', async () => {
    const user = userEvent.setup()
    const calls: string[] = []
    const real = createAuthApi(async (input) => {
      calls.push(String(input))
      return Response.json({}, { status: 503 })
    })
    const { router, avatar } = await renderApp(fakeAuthApi({ signOut: real.signOut }))

    await user.click(avatar)
    await user.click(screen.getByRole('menuitem', { name: 'Вийти' }))
    expect(await screen.findByText('Не вдалося вийти. Спробуйте ще раз.')).toBeTruthy()
    expect(calls).toEqual(['/api/auth/sign-out'])
    expect(router.state.location.pathname).toBe('/p/alpi/deals')
  })

  it('переключателей языка и темы в шапке нет', async () => {
    await renderApp()
    const header = screen.getByRole('banner')
    expect(within(header).queryByRole('button', { name: 'Російська' })).toBeNull()
    expect(within(header).queryByRole('button', { name: 'Темна тема' })).toBeNull()
  })
})

// Каркас по Pipedrive §1.2 (тикет crm-pipedrive-look/63): слева в шапке — название раздела по
// адресу (текст, не заголовок), логотип — только первым пунктом левой панели; знак в шапке —
// только на телефоне, где панель спрятана за кнопкой меню. Видимого <h1> на экранах разделов нет:
// он остаётся для чтения с экрана.

/** Каркас на адресе `path`; ждёт шапку с меню аватара. */
async function renderAt(path: string) {
  const router = createAppRouter({
    history: createMemoryHistory({ initialEntries: [path] }),
    auth: fakeAuthApi(),
    projects: fakeProjectsApi(),
  })
  render(
    <I18nextProvider i18n={createI18n('uk')}>
      <NotificationsApiProvider api={quietNotifications}>
        <RouterProvider router={router} />
      </NotificationsApiProvider>
    </I18nextProvider>,
  )
  const header = await screen.findByRole('banner')
  await within(header).findByRole('button', { name: 'Профіль' })
  return header
}

/** Название раздела в шапке; null — названия нет. */
const sectionTitle = (header: HTMLElement) =>
  header.querySelector('.app-header__section')?.textContent ?? null

describe('название раздела в шапке', () => {
  it.each([
    ['канбан', '/p/alpi/deals', 'Угоди'],
    ['список сделок', '/p/alpi/deals/list', 'Угоди'],
    ['контакты', '/p/alpi/contacts', 'Контакти'],
    ['организации', '/p/alpi/organizations', 'Організації'],
    ['задачи', '/p/alpi/tasks', 'Задачі'],
    ['календарь задач', '/p/alpi/tasks/calendar', 'Задачі'],
  ])('%s (%s): название раздела «%s», <h1> экрана скрыт визуально', async (_name, path, title) => {
    const header = await renderAt(path)

    await waitFor(() => expect(sectionTitle(header)).toBe(title))
    // Название — текст, а не заголовок: заголовков в шапке нет.
    expect(within(header).queryByRole('heading')).toBeNull()

    const main = screen.getByRole('main')
    const heading = await within(main).findByRole('heading', { level: 1 })
    expect(heading.classList.contains('visually-hidden')).toBe(true)
    expect(within(main).getAllByRole('heading', { level: 1 })).toEqual([heading])
    expect(await axeViolations(header)).toEqual([])
  })

  it('страница сделки — название раздела «Угоди»', async () => {
    const header = await renderAt('/p/alpi/deals/00000000-0000-4000-8000-000000000001')
    await waitFor(() => expect(sectionTitle(header)).toBe('Угоди'))
  })

  it.each([
    ['/p/alpi/deals', 'nav.deals'],
    ['/p/alpi/deals/list', 'nav.deals'],
    ['/p/alpi/deals/42', 'nav.deals'],
    ['/p/alpi/contacts/7', 'nav.contacts'],
    ['/p/alpi/organizations/7', 'nav.organizations'],
    ['/p/alpi/tasks/calendar', 'nav.tasks'],
    ['/p/alpi/reports', 'nav.reports'],
    ['/p/alpi/settings/roles', 'nav.settings'],
    ['/p/alpi/duplicates', 'nav.duplicates'],
    ['/p/alpi/profile', 'profileMenu.settings'],
    ['/p/alpi/', null],
    ['/p/alpi/unknown', null],
    ['/', null],
    ['/sign-in', null],
  ])('адрес %s → ключ %s', (path, key) => {
    expect(sectionTitleKey(path)).toBe(key)
  })
})

describe('логотип', () => {
  it('широкий экран: знака в шапке нет, ссылка-логотип — первым пунктом левой панели', async () => {
    setViewportWidth(1280)
    const header = await renderAt('/p/alpi/deals')

    expect(header.querySelector('.ui-mark')).toBeNull()
    expect(within(header).queryByText('Alpi CRM')).toBeNull()
    const nav = screen.getByRole('navigation', { name: 'Головне меню' })
    const [first] = within(nav).getAllByRole('link')
    expect(first?.textContent).toBe('Головна')
    expect(first?.querySelector('.ui-mark')).not.toBeNull()
  })

  it('телефон: левая панель за кнопкой меню — знак в шапке есть, рядом название раздела', async () => {
    setViewportWidth(390)
    const header = await renderAt('/p/alpi/deals')

    expect(header.querySelector('.app-header__brand .ui-mark')).not.toBeNull()
    // Название приложения — доступное имя знака, на экране только знак.
    expect(within(header).getByText('Alpi CRM').classList.contains('visually-hidden')).toBe(true)
    await waitFor(() => expect(sectionTitle(header)).toBe('Угоди'))
  })
})
