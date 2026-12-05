import type { ReactNode } from 'react'

// Иконки левой панели (тикет crm-pipedrive-look/07): свои inline SVG по правилам дизайн-системы
// (docs/design/actum-design-system.md, «Иконки интерфейса»: сетка 16, обводка 1.5, цвет текста),
// формой близкие к иконкам Pipedrive. Иконки декоративные: имя пункта — подпись ссылки.

function NavIcon({ children }: { children: ReactNode }) {
  return (
    <svg
      className="app-nav__icon"
      width="18"
      height="18"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {children}
    </svg>
  )
}

/** «Угоди»: знак доллара в круге. */
export function DealsIcon() {
  return (
    <NavIcon>
      <circle cx="8" cy="8" r="6.25" />
      <path d="M10 5.9H7.3a1.05 1.05 0 0 0 0 2.1h1.4a1.05 1.05 0 0 1 0 2.1H6M8 4.4v1.5M8 10.1v1.5" />
    </NavIcon>
  )
}

/** «Задачі»: календарь. */
export function TasksIcon() {
  return (
    <NavIcon>
      <rect x="2.25" y="3.25" width="11.5" height="10.5" rx="1.8" />
      <path d="M2.25 6.75h11.5M5.25 1.75v3M10.75 1.75v3" />
    </NavIcon>
  )
}

/** «Контакти»: карточка контакта. */
export function ContactsIcon() {
  return (
    <NavIcon>
      <rect x="1.75" y="3" width="12.5" height="10" rx="1.8" />
      <circle cx="6" cy="7" r="1.5" />
      <path d="M3.9 10.9c.4-.9 1.15-1.4 2.1-1.4s1.7.5 2.1 1.4M10 6.75h2.25M10 9.25h2.25" />
    </NavIcon>
  )
}

/** «Організації»: здание. */
export function OrganizationsIcon() {
  return (
    <NavIcon>
      <path d="M3.25 14V3.25a1 1 0 0 1 1-1h5.5a1 1 0 0 1 1 1V14M10.75 6.25h1.5a1 1 0 0 1 1 1V14M1.75 14h12.5" />
      <path d="M5.75 5h2.5M5.75 7.75h2.5M5.75 10.5h2.5" />
    </NavIcon>
  )
}

/** «Звіти»: столбчатый график. */
export function ReportsIcon() {
  return (
    <NavIcon>
      <path d="M2.25 2.25v11.5h11.5M5.5 10.75v-3M8.5 10.75v-6M11.5 10.75v-4" />
    </NavIcon>
  )
}

/** «Налаштування»: шестерёнка. */
export function SettingsIcon() {
  return (
    <NavIcon>
      <circle cx="8" cy="8" r="2" />
      <circle cx="8" cy="8" r="4.25" />
      <path d="M8 1.75v2M8 12.25v2M1.75 8h2M12.25 8h2M3.6 3.6 5 5M11 11l1.4 1.4M3.6 12.4 5 11M11 5l1.4-1.4" />
    </NavIcon>
  )
}

/** «Дублі»: два листа. */
export function DuplicatesIcon() {
  return (
    <NavIcon>
      <rect x="5.5" y="5.5" width="8" height="8" rx="1.8" />
      <path d="M10.5 3.2V3a1.5 1.5 0 0 0-1.5-1.5H4A1.5 1.5 0 0 0 2.5 3v5A1.5 1.5 0 0 0 4 9.5h.2" />
    </NavIcon>
  )
}
