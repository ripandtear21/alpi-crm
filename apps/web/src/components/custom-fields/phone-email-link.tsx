import { type FieldType, normalizeEmail } from '@alpi/shared'
import type { ReactElement } from 'react'
import { EmailLink } from '../../ui/email-link.tsx'
import { isPhone, PhoneLink } from '../../ui/phone-number.tsx'

/**
 * Ссылка `tel:` или `mailto:` у значения своего поля «телефон» или «email». Значение, которое
 * целиком не номер и не адрес (старые данные), и поле другого типа — null: вызывающий показывает
 * текст как есть. Правило одно на ячейки списков (тикет crm-pipedrive-look/76) и карточки (84).
 */
export function phoneEmailLink(type: FieldType, value: string): ReactElement | null {
  if (type === 'phone' && isPhone(value)) return <PhoneLink value={value} />
  if (type === 'email' && normalizeEmail(value) !== null) return <EmailLink value={value.trim()} />
  return null
}
