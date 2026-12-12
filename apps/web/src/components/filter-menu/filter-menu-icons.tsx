import type { ReactNode } from 'react'

// Значки действий строки меню «Фільтр» (тикет crm-filters/07): одноцветные inline SVG цвета
// текста (currentColor) — дизайн-система запрещает эмодзи и наборы иконок
// (docs/design/actum-design-system.md), а подсветка включённого действия акцентом меняет
// только `color` кнопки. Значки декоративные: имя действия — в aria-label кнопки.

function Icon({ filled = false, children }: { filled?: boolean; children: ReactNode }) {
  return (
    <svg
      className="filter-menu__icon"
      width="16"
      height="16"
      viewBox="0 0 16 16"
      aria-hidden="true"
      focusable="false"
      fill={filled ? 'currentColor' : 'none'}
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {children}
    </svg>
  )
}

/** Звёздочка «Обране»: залитая — в «Обране». */
export function StarIcon({ on }: { on: boolean }) {
  return (
    <Icon filled={on}>
      <path d="M8 1.8l1.9 3.9 4.3.6-3.1 3 .7 4.3L8 11.6l-3.8 2 .7-4.3-3.1-3 4.3-.6z" />
    </Icon>
  )
}

/** Булавка: залитая — фильтр закреплён. */
export function PinIcon({ on }: { on: boolean }) {
  return (
    <Icon filled={on}>
      <path d="M5.5 2h5l-1 4 2.5 2.5h-8L6.5 6z" />
      <path d="M8 8.5V14" fill="none" />
    </Icon>
  )
}

/** Карандаш: фильтр можно менять. */
export function EditIcon() {
  return (
    <Icon>
      <path d="M11 2.5l2.5 2.5L6 12.5 3 13l.5-3z" />
    </Icon>
  )
}

// ---- Окно редактора фильтра (тикет crm-pipedrive-look/65) ---------------------------------------

/** Корзина: «Видалити умову». */
export function TrashIcon() {
  return (
    <Icon>
      <path d="M2.5 4h11M6 4V2.5h4V4M4 4l.7 9.5h6.6L12 4M6.75 6.5v4.5M9.25 6.5v4.5" />
    </Icon>
  )
}

/** Замок у выбора видимости фильтра. */
export function LockIcon() {
  return (
    <Icon>
      <rect x="3" y="7" width="10" height="7" rx="1.5" />
      <path d="M5.5 7V5a2.5 2.5 0 0 1 5 0v2" />
    </Icon>
  )
}

/** «(i)» подсказки блока и галочки столбцов. */
export function InfoIcon() {
  return (
    <Icon>
      <circle cx="8" cy="8" r="6.25" />
      <path d="M8 7.25V11M8 5h.01" />
    </Icon>
  )
}

/** Значок объекта условия: сделка, контакт, организация, товар, задача, регистрация. */
export function ObjectIcon({ object }: { object: string }) {
  switch (object) {
    case 'deal':
      return (
        <Icon>
          <circle cx="8" cy="8" r="6.25" />
          <path d="M10 5.75H7.25a1.25 1.25 0 0 0 0 2.5h1.5a1.25 1.25 0 0 1 0 2.5H6M8 4.5v7" />
        </Icon>
      )
    case 'contact':
    case 'person':
      return (
        <Icon>
          <circle cx="8" cy="5.5" r="2.75" />
          <path d="M2.75 14c.5-2.75 2.6-4.25 5.25-4.25s4.75 1.5 5.25 4.25" />
        </Icon>
      )
    case 'organization':
      return (
        <Icon>
          <path d="M3 14V2.5h6.5V14M9.5 6.5H13V14M1.75 14h12.5M5.25 5h2M5.25 8h2M5.25 11h2" />
        </Icon>
      )
    case 'product':
      return (
        <Icon>
          <path d="M8 1.75l5.75 3v6.5L8 14.25l-5.75-3v-6.5zM2.25 4.75L8 7.75l5.75-3M8 7.75v6.5" />
        </Icon>
      )
    case 'task':
      return (
        <Icon>
          <circle cx="8" cy="8" r="6.25" />
          <path d="M5.25 8.25l1.9 1.9 3.6-3.9" />
        </Icon>
      )
    default:
      return (
        <Icon>
          <rect x="3" y="2" width="10" height="12" rx="1.5" />
          <path d="M5.5 5.5h5M5.5 8h5M5.5 10.5h3" />
        </Icon>
      )
  }
}

/** Глаз: фильтр только для просмотра. */
export function ViewIcon() {
  return (
    <Icon>
      <path d="M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8z" />
      <circle cx="8" cy="8" r="2" />
    </Icon>
  )
}
