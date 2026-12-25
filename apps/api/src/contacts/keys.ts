import type { Database } from '@alpi/db'
import { type Kysely, type SqlBool, sql } from 'kysely'

// Чтение телефонов и email контактов (тикет crm-integrations-api/27). Функции только читают
// строки проекта: право, охват и корзину проверяет вызывающий — и до чтения решает, чьи id
// передать (список сделок не передаёт контакты из корзины, восстановление читает именно их).

export interface ContactKeyRows {
  phones: { phone: string; isPrimary: boolean }[]
  emails: { email: string; isPrimary: boolean }[]
}

/** Строки контактов `ids`: один параметр-массив, сколько бы их ни было. */
const ofContacts = (ids: readonly string[]) => sql<SqlBool>`contact_id = any(${[...ids]}::uuid[])`

/**
 * Все телефоны и email контактов `ids` — двумя запросами; основной первым, дальше по алфавиту.
 * Запись есть у каждого id из `ids`; сами id — как их отдаёт база, строчными. Пустой список —
 * без запросов.
 */
export async function keysOfContacts(
  db: Kysely<Database>,
  ids: readonly string[],
): Promise<Map<string, ContactKeyRows>> {
  const byContact = new Map<string, ContactKeyRows>(
    ids.map((id) => [id, { phones: [], emails: [] }]),
  )
  if (ids.length === 0) return byContact
  const phones = await db
    .selectFrom('contact_phone')
    .select(['contact_id', 'phone', 'is_primary'])
    .where(ofContacts(ids))
    .orderBy('is_primary', 'desc')
    .orderBy('phone')
    .execute()
  for (const { contact_id, phone, is_primary } of phones) {
    byContact.get(contact_id)?.phones.push({ phone, isPrimary: is_primary })
  }
  for (const { contact_id, email, is_primary } of await emailRows(db, ids)) {
    byContact.get(contact_id)?.emails.push({ email, isPrimary: is_primary })
  }
  return byContact
}

const emailRows = (db: Kysely<Database>, ids: readonly string[]) =>
  db
    .selectFrom('contact_email')
    .select(['contact_id', 'email', 'is_primary'])
    .where(ofContacts(ids))
    .orderBy('is_primary', 'desc')
    .orderBy('email')
    .execute()

/** Только email контактов `ids`, в том же порядке: телефоны вызывающий берёт из phoneDetails. */
export async function emailsOfContacts(
  db: Kysely<Database>,
  ids: readonly string[],
): Promise<Map<string, string[]>> {
  const byContact = new Map<string, string[]>(ids.map((id) => [id, []]))
  if (ids.length === 0) return byContact
  for (const { contact_id, email } of await emailRows(db, ids))
    byContact.get(contact_id)?.push(email)
  return byContact
}

/** Те же телефоны и email в том же порядке, но строками — без признака «основной». */
export const plainKeys = (keys: ContactKeyRows | undefined) => ({
  phones: keys?.phones.map((row) => row.phone) ?? [],
  emails: keys?.emails.map((row) => row.email) ?? [],
})

/** Телефоны и email одного контакта; `id` — в любом регистре (бывает прямо из адреса запроса). */
export async function keysOfContact(db: Kysely<Database>, id: string) {
  const own = id.toLowerCase()
  return plainKeys((await keysOfContacts(db, [own])).get(own))
}
