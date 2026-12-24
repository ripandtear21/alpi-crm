import { type FieldType, normalizeEmail, phoneDial } from '@alpi/shared'
import type { ReactElement } from 'react'
import { EmailLink } from '../../ui/email-link.tsx'
import { PhoneLink } from '../../ui/phone-number.tsx'

/**
 * Ссылка `tel:` или `mailto:` у значения своего поля «телефон» или «email». Телефон — любой текст с
 * цифрой, как у контакта (тикет crm-deals/19). Текст без цифр, не адрес и поле другого типа — null:
 * вызывающий показывает текст как есть. Правило одно на ячейки списков (тикет crm-pipedrive-look/76) и карточки (84).
 */
export function phoneEmailLink(type: FieldType, value: string): ReactElement | null {
  if (type === 'phone' && phoneDial(value) !== null) return <PhoneLink value={value} />
  if (type === 'email' && normalizeEmail(value) !== null) return <EmailLink value={value.trim()} />
  return null
}
