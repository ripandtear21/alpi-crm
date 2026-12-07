import { useNavigate, useRouteContext } from '@tanstack/react-router'
import { useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import { useCurrentProject } from '../components/project-switcher/current-project.tsx'
import { ProjectSwitcher } from '../components/project-switcher/project-switcher.tsx'
import type { SearchApi } from '../components/search-bar/search-api.ts'
import { SearchBar } from '../components/search-bar/search-bar.tsx'
import type { AuthApi, SessionUser } from '../routes/auth/auth-api.ts'
import type { DuplicatesApi } from '../routes/duplicates/duplicates-api.ts'
import { Menu, type MenuItem } from '../ui/menu.tsx'
import { useToast } from '../ui/toast.tsx'
import { NAV_ID } from './app-nav.tsx'
import { DuplicatesCounter } from './duplicates-counter.tsx'
import { NotificationsBell } from './notifications-bell.tsx'
import { QuickAdd } from './quick-add.tsx'
import { followSystemTheme } from './theme.ts'

type AppHeaderProps = {
  // Кнопка меню есть только на телефоне: на широком экране меню видно всегда.
  menuToggle: { open: boolean; onToggle: () => void } | null
  search: SearchApi
  /** Счётчик «Дублів: N» (тикет crm-intake/05); нет — нет и счётчика. */
  duplicates?: DuplicatesApi | undefined
}

// Шапка: переключатель проекта, строка поиска, «+» быстрого добавления (тикет
// crm-pipedrive-look/21), счётчик дублей, колокольчик уведомлений (тикет
// crm-tasks/11) и меню аватара (тикет crm-pipedrive-look/06). Язык и тема — на странице
// «Особисті налаштування»; тему системы каркас отслеживает здесь, на любом экране.
export function AppHeader({ menuToggle, search, duplicates }: AppHeaderProps) {
  const { t } = useTranslation(['layout', 'common'])

  // Пока выбора темы нет, тема идёт за системой без перезагрузки (layout/theme.ts).
  useEffect(() => followSystemTheme(() => {}), [])

  return (
    <header className="app-header">
      {menuToggle && (
        <button
          type="button"
          className="ui-button ui-button--secondary ui-button--icon app-header__menu"
          aria-controls={NAV_ID}
          aria-expanded={menuToggle.open}
          aria-label={t(menuToggle.open ? 'menu.close' : 'menu.open')}
          onClick={menuToggle.onToggle}
        >
          <MenuIcon open={menuToggle.open} />
        </button>
      )}
      <span className="app-header__brand">
        <span className="ui-mark" aria-hidden="true" />
        {t('common:appName')}
      </span>
      <ProjectSwitcher />
      <SearchBar api={search} />
      <QuickAdd />
      {duplicates && <DuplicatesCounter api={duplicates} />}
      <div className="app-header__end">
        <HeaderBell />
        <AvatarMenu />
      </div>
    </header>
  )
}

/**
 * Меню аватара, как меню пользователя Pipedrive (docs/research/pipedrive-screens.md §1.4):
 * круг с инициалами; в меню имя и email, «Особисті налаштування» (страница в текущем проекте —
 * вне проекта пункта нет) и «Вийти». Клавиатура и роли ARIA — у ui/menu.tsx.
 */
function AvatarMenu() {
  const { t } = useTranslation('layout')
  const { current } = useCurrentProject()
  const navigate = useNavigate()
  const toast = useToast()
  const context = useRouteContext({ strict: false }) as {
    auth?: AuthApi
    session?: { user: SessionUser }
  }
  const user = context.session?.user
  const auth = context.auth
  if (!user || !auth) return null

  async function signOut(api: AuthApi) {
    try {
      await api.signOut()
    } catch {
      // Сессия на сервере не закрыта: экран входа показывать рано — пусть попробует ещё раз.
      toast(t('profileMenu.signOutFailed'), { tone: 'error' })
      return
    }
    await navigate({ to: '/sign-in' })
  }

  const items: MenuItem[] = [
    ...(current
      ? [
          {
            id: 'profile',
            label: t('profileMenu.settings'),
            onSelect: () =>
              void navigate({ to: '/p/$code/profile', params: { code: current.code } }),
          },
        ]
      : []),
    { id: 'sign-out', label: t('profileMenu.signOut'), onSelect: () => void signOut(auth) },
  ]

  return (
    <div className="app-header__avatar">
      <Menu
        label={t('profile')}
        icon={<span aria-hidden="true">{initials(user.name, user.email)}</span>}
        variant="quiet"
        align="end"
        header={
          <div className="app-header__me">
            <span className="app-header__me-name">{user.name}</span>
            <span className="app-header__me-email">{user.email}</span>
          </div>
        }
        items={items}
      />
    </div>
  )
}

/**
 * Инициалы для круга аватара: первые буквы первых двух слов имени, заглавные; без имени —
 * первая буква email.
 */
export function initials(name: string, email: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean)
  const letters = words.length > 0 ? words.slice(0, 2).map((word) => word[0]) : [email[0] ?? '']
  return letters.join('').toUpperCase()
}

function MenuIcon({ open }: { open: boolean }) {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true" fill="none">
      <path
        d={open ? 'M3.5 3.5l9 9M12.5 3.5l-9 9' : 'M2.5 4h11M2.5 8h11M2.5 12h11'}
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
      />
    </svg>
  )
}

/**
 * Колокольчик текущего проекта: пользователь — из сессии маршрута каркаса (router.tsx, appRoute),
 * проект — из адреса. Вне проекта уведомлений нет — и колокольчика тоже.
 */
function HeaderBell() {
  const { current } = useCurrentProject()
  const context = useRouteContext({ strict: false }) as { session?: { user: { id: string } } }
  const userId = context.session?.user.id
  if (!current || !userId) return null
  return <NotificationsBell projectId={current.id} currentUserId={userId} />
}
