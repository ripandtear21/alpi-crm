import { phoneKey, phoneSearchDigits } from '@alpi/shared'
import type { ReactNode } from 'react'
import { PhoneNumber } from '../../ui/phone-number.tsx'

/** Часть подсказки; `cut` — обрезается многоточием, когда строке не хватает места. */
export interface HintPart {
  key: string
  content: ReactNode
  cut?: boolean
}

/**
 * Подсказка варианта в одну строку (ComboboxOption.oneLine): части через « · ». Обрезается только
 * вид: в тексте варианта — для читалки — всё целиком.
 */
export function HintLine({ parts }: { parts: readonly HintPart[] }) {
  return parts.map(({ key, content, cut }, index) => (
    <span key={key} className={cut ? 'ui-popup__cut' : 'ui-popup__keep'}>
      {index > 0 && ' · '}
      {content}
    </span>
  ))
}

/**
 * Номер контакта в строке поиска клиента (тикет crm-deals/19): тот, по которому контакт нашёлся,
 * иначе основной; искали по email — перед номером и email. Нет номера — email; нет ничего — пусто.
 */
export function contactParts(
  { phones, emails = [] }: { phones: readonly string[]; emails?: readonly string[] | undefined },
  query: string,
): HintPart[] {
  const phone = matchingPhone(phones, query)
  const text = query.trim().toLowerCase()
  const found = text.includes('@') ? emails.find((item) => item.includes(text)) : undefined
  const email = found ?? (phone === undefined ? emails[0] : undefined)
  return [
    ...(email === undefined ? [] : [{ key: 'email', content: email, cut: true }]),
    ...(phone === undefined ? [] : [{ key: 'phone', content: <PhoneNumber value={phone} /> }]),
  ]
}

/** Подсказка варианта-контакта и её строка — для ComboboxOption. */
export function contactHint(
  contact: Parameters<typeof contactParts>[0],
  query: string,
): { hint: ReactNode; oneLine: true } {
  const parts = contactParts(contact, query)
  return { hint: parts.length > 0 && <HintLine parts={parts} />, oneLine: true }
}

function matchingPhone(phones: readonly string[], query: string): string | undefined {
  const digits = phoneSearchDigits(query)
  const key = phoneKey(query)
  const found =
    digits === ''
      ? undefined
      : phones.find((phone) => {
          const own = phoneKey(phone) ?? ''
          return own === key || own.includes(digits)
        })
  return found ?? phones[0]
}
