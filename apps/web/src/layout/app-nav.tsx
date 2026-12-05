import { Link } from '@tanstack/react-router'
import type { ComponentType } from 'react'
import { useTranslation } from 'react-i18next'
import { useCurrentProject } from '../components/project-switcher/current-project.tsx'
import type { DuplicatesApi } from '../routes/duplicates/duplicates-api.ts'
import { useDuplicateCounts } from './duplicates-counter.tsx'
import {
  ContactsIcon,
  DealsIcon,
  DuplicatesIcon,
  OrganizationsIcon,
  ReportsIcon,
  SettingsIcon,
  TasksIcon,
} from './nav-icons.tsx'
import { MOBILE_MEDIA_QUERY, useMediaQuery } from './use-media-query.ts'

export const NAV_ID = 'app-nav'

// Порядок — как в левой панели Pipedrive (тикет crm-pipedrive-look/07,
// docs/research/pipedrive-screens.md §1.1): разделы без аналога в CRM пропущены.
export const NAV_SECTIONS = [
  { to: '/p/$code/deals', section: 'deals', label: 'nav.deals', Icon: DealsIcon },
  { to: '/p/$code/tasks', section: 'tasks', label: 'nav.tasks', Icon: TasksIcon },
  { to: '/p/$code/contacts', section: 'contacts', label: 'nav.contacts', Icon: ContactsIcon },
  {
    to: '/p/$code/organizations',
    section: 'organizations',
    label: 'nav.organizations',
    Icon: OrganizationsIcon,
  },
  { to: '/p/$code/reports', section: 'reports', label: 'nav.reports', Icon: ReportsIcon },
  { to: '/p/$code/settings', section: 'settings', label: 'nav.settings', Icon: SettingsIcon },
] as const

type AppNavProps = {
  hidden: boolean
  onNavigate: () => void
  /** Пункт «Дублі» (тикет crm-intake/05) — только с правом «изменять» контакты или сделки. */
  duplicates?: DuplicatesApi | undefined
}

/** Иконка и подпись пункта; подпись — доступное имя ссылки и в узкой панели. */
function ItemContent({ Icon, label }: { Icon: ComponentType; label: string }) {
  return (
    <>
      <Icon />
      <span className="app-nav__label">{label}</span>
    </>
  )
}

export function AppNav({ hidden, onNavigate, duplicates }: AppNavProps) {
  const { t } = useTranslation('layout')
  // Широкий экран — узкая панель иконок, подпись — подсказка при наведении и фокусе. Телефон
  // (меню по кнопке в шапке) — подпись рядом с иконкой.
  const rail = !useMediaQuery(MOBILE_MEDIA_QUERY)
  const { current } = useCurrentProject()
  const duplicatesAllowed = Boolean(useDuplicateCounts(duplicates).data)

  const logo = (
    <>
      <span className="ui-mark" aria-hidden="true" />
      <span className="app-nav__label">{t('nav.home')}</span>
    </>
  )

  return (
    <nav
      id={NAV_ID}
      className={rail ? 'app-nav app-nav--rail' : 'app-nav'}
      aria-label={t('nav.label')}
      hidden={hidden}
    >
      {current ? (
        // Логотип ведёт на стартовый экран проекта — канбан (адрес `/p/<код>/` переходит на
        // него). Только точное совпадение: стартовый экран сразу уходит на канбан, и логотип не
        // отмечен активным рядом с «Угоди».
        <Link
          to="/p/$code"
          params={{ code: current.code }}
          activeOptions={{ exact: true }}
          className="app-nav__link app-nav__logo"
          onClick={onNavigate}
        >
          {logo}
        </Link>
      ) : (
        <Link
          to="/"
          activeOptions={{ exact: true }}
          className="app-nav__link app-nav__logo"
          onClick={onNavigate}
        >
          {logo}
        </Link>
      )}
      {NAV_SECTIONS.map((section) =>
        current ? (
          <Link
            key={section.to}
            to={section.to}
            params={{ code: current.code }}
            className="app-nav__link"
            activeProps={{ className: 'is-active' }}
            onClick={onNavigate}
          >
            <ItemContent Icon={section.Icon} label={t(section.label)} />
          </Link>
        ) : (
          // Адрес без проекта: раздел откроется в проекте, открытом в прошлый раз.
          <Link
            key={section.to}
            to="/$"
            params={{ _splat: section.section }}
            className="app-nav__link"
            onClick={onNavigate}
          >
            <ItemContent Icon={section.Icon} label={t(section.label)} />
          </Link>
        ),
      )}
      {current && duplicatesAllowed && (
        <Link
          to="/p/$code/duplicates"
          params={{ code: current.code }}
          className="app-nav__link"
          activeProps={{ className: 'is-active' }}
          onClick={onNavigate}
        >
          <ItemContent Icon={DuplicatesIcon} label={t('nav.duplicates')} />
        </Link>
      )}
    </nav>
  )
}
