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

/** Глаз: фильтр только для просмотра. */
export function ViewIcon() {
  return (
    <Icon>
      <path d="M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8z" />
      <circle cx="8" cy="8" r="2" />
    </Icon>
  )
}
