import { internationalPhone, isPhoneLike, phoneKey, phoneSearchDigits } from '@alpi/shared'

/**
 * Только для тестов: находит ли запрос контакт — правила сервера (apps/api/src/search/match.ts) без
 * опечаток: с «@» — часть email, цифры — номер по ключу или часть его цифр, остальное — часть имени.
 */
export function findsContact(
  contact: {
    firstName: string
    lastName: string | null
    phones?: readonly string[]
    emails?: readonly string[]
  },
  query: string,
): boolean {
  const text = query.trim().toLocaleLowerCase()
  if (text.includes('@')) return (contact.emails ?? []).some((email) => email.includes(text))
  if (isPhoneLike(text)) {
    const full = internationalPhone(text)
    return (contact.phones ?? []).some((phone) => {
      const key = phoneKey(phone) ?? ''
      return full === null ? key.includes(phoneSearchDigits(text)) : key === full
    })
  }
  return `${contact.firstName} ${contact.lastName ?? ''}`.toLocaleLowerCase().includes(text)
}
