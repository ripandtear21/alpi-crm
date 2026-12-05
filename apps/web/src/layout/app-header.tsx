import { useRouteContext } from '@tanstack/react-router'
import { useTranslation } from 'react-i18next'
import { useCurrentProject } from '../components/project-switcher/current-project.tsx'
import { ProjectSwitcher } from '../components/project-switcher/project-switcher.tsx'
import type { SearchApi } from '../components/search-bar/search-api.ts'
import { SearchBar } from '../components/search-bar/search-bar.tsx'
import type { DuplicatesApi } from '../routes/duplicates/duplicates-api.ts'
import { NAV_ID } from './app-nav.tsx'
import { DuplicatesCounter } from './duplicates-counter.tsx'
import { LanguageSwitcher } from './language-switcher.tsx'
import { NotificationsBell } from './notifications-bell.tsx'
import { ThemeSwitcher } from './theme-switcher.tsx'

type AppHeaderProps = {
  // Кнопка меню есть только на телефоне: на широком экране меню видно всегда.
  menuToggle: { open: boolean; onToggle: () => void } | null
  search: SearchApi
  /** Счётчик «Дублів: N» (тикет crm-intake/05); нет — нет и счётчика. */
  duplicates?: DuplicatesApi | undefined
}

// Шапка: переключатель проекта, строка поиска, счётчик дублей и колокольчик уведомлений
// (тикет crm-tasks/11); профиль пока только занимает своё место — его поведение добавит тикет
// входа.
export function AppHeader({ menuToggle, search, duplicates }: AppHeaderProps) {
  const { t } = useTranslation(['layout', 'common'])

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
      {duplicates && <DuplicatesCounter api={duplicates} />}
      <div className="app-header__prefs">
        <LanguageSwitcher />
        <ThemeSwitcher />
      </div>
      <HeaderBell />
      <button
        type="button"
        className="app-header__avatar"
        aria-label={t('profile')}
        title={t('profile')}
        disabled
      >
        <span aria-hidden="true">?</span>
      </button>
    </header>
  )
}

/**
 * Инициалы для круга аватара: первые буквы первых двух слов имени, заглавные; без имени —
 * первая буква email.
 */
export function initials(_name: string, _email: string): string {
  throw new Error('not implemented')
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
