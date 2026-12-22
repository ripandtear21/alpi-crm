import { type FieldDefinitionSummary, normalizeEmail } from '@alpi/shared'
import type { ReactNode } from 'react'
import { EmailLink } from '../../../ui/email-link.tsx'
import { isPhone, PhoneLink } from '../../../ui/phone-number.tsx'
import { type CustomFormat, formatCustomValue } from './custom-values.ts'

/**
 * Ячейка своего поля. «Телефон» и «email» — те же ссылки, что в стандартных колонках (тикет
 * crm-pipedrive-look/76). Значение, которое не номер и не адрес (старые данные), — текстом, как
 * есть: в ссылку попадает только проверенное.
 */
export function customCell(
  field: FieldDefinitionSummary,
  value: unknown,
  format: CustomFormat,
): ReactNode {
  const text = formatCustomValue(field, value, format)
  if (field.type === 'phone' && isPhone(text)) return <PhoneLink value={text} />
  if (field.type === 'email' && normalizeEmail(text) !== null)
    return <EmailLink value={text.trim()} />
  return text
}
