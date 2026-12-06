import type { ReactNode } from 'react'

// Значки кнопок редактора заметки (тикет crm-pipedrive-look/45): одноцветные inline SVG цвета
// текста (currentColor) — дизайн-система запрещает эмодзи и наборы иконок
// (docs/design/actum-design-system.md, «Иконки интерфейса»). Значки декоративные: имя действия —
// в aria-label кнопки.

function Icon({ children }: { children: ReactNode }) {
  return (
    <svg
      className="note-editor__icon"
      width="16"
      height="16"
      viewBox="0 0 16 16"
      aria-hidden="true"
      focusable="false"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {children}
    </svg>
  )
}

/** Ссылка: два звена цепи. */
export function LinkIcon() {
  return (
    <Icon>
      <path d="M6.6 9.4l2.8-2.8" />
      <path d="M7.3 4.8l1-1a2.6 2.6 0 0 1 3.7 3.7l-1 1" />
      <path d="M8.7 11.2l-1 1a2.6 2.6 0 0 1-3.7-3.7l1-1" />
    </Icon>
  )
}

/** Картинка: рамка, солнце и горы. */
export function ImageIcon() {
  return (
    <Icon>
      <rect x="2" y="3" width="12" height="10" rx="1.5" />
      <circle cx="5.8" cy="6.3" r="1" />
      <path d="M2.5 11.5l3.5-3 2.5 2 2-1.5 3 2.5" />
    </Icon>
  )
}
