import type { FieldDefinitionSummary } from '@alpi/shared'
import type { ReactNode } from 'react'
import { phoneEmailLink } from '../../../components/custom-fields/phone-email-link.tsx'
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
  return phoneEmailLink(field.type, text) ?? text
}
