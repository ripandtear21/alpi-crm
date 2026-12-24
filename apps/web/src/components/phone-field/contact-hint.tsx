import { phoneKey, phoneSearchDigits } from '@alpi/shared'
import type { ReactNode } from 'react'
import { PhoneNumber } from '../../ui/phone-number.tsx'

/**
 * Номер контакта в строке поиска клиента (тикет crm-deals/19): тот, по которому контакт нашёлся,
 * иначе основной; искали по email — перед номером и email. Нет номера — email; нет ничего —
 * undefined.
 */
export function contactHint(
  { phones, emails = [] }: { phones: readonly string[]; emails?: readonly string[] | undefined },
  query: string,
): ReactNode {
  const phone = matchingPhone(phones, query)
  const text = query.trim().toLowerCase()
  const email = text.includes('@') ? emails.find((item) => item.includes(text)) : undefined
  if (phone === undefined) return email ?? emails[0]
  if (email === undefined) return <PhoneNumber value={phone} />
  return (
    <>
      {email} · <PhoneNumber value={phone} />
    </>
  )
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
