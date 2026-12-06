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
import { initials } from './app-header.tsx'
import { type NotificationsApi, NotificationsApiProvider } from './notifications-bell.tsx'

// Меню аватара в шапке (тикет crm-pipedrive-look/06; Pipedrive — меню пользователя,
// docs/research/pipedrive-screens.md §1.4): круг с инициалами, имя и email сверху, пункты
// «Особисті налаштування» и «Вийти». Переключателей языка и темы в шапке больше нет — они на
// странице личных настроек.

const quietNotifications: NotificationsApi = {
  list: async () => ({ data: [], next_cursor: null }),
  unreadCount: async () => 0,
  markRead: async () => {},
  reminderMinutes: async () => 15,
  saveReminderMinutes: async (_projectId, minutes) => minutes,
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

describe('инициалы аватара', () => {
  it.each([
    ['Власник', 'owner@example.test', 'В'],
    ['Іван Петренко', 'ivan@example.test', 'ІП'],
    ['  олена   марія  коваль ', 'olena@example.test', 'ОМ'],
    ['', 'manager@example.test', 'M'],
    ['   ', 'zoe@example.test', 'Z'],
  ])('«%s», %s → %s', (name, email, expected) => {
    expect(initials(name, email)).toBe(expected)
  })
})
