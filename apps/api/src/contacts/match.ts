import type { Database } from '@alpi/db'
import { phoneKey, phoneLinks } from '@alpi/shared'
import { type Kysely, sql } from 'kysely'

// Поиск совпадения контакта по ключам — телефону и email (тикет crm-deals/03). Сначала по
// телефону, затем по email; при конфликте (телефон — у одного контакта, email — у другого)
// выигрывает телефон, а ответ несёт признак конфликта. Его же позже использует приём
// регистраций.
//
// Телефоны сравниваются по ключу номера (phoneKey, тикет crm-deals/18): запись номера не важна.
// Номер короче 9 цифр контакт не находит. Номер у нескольких клиентов — берётся самый старый из них;
// выбор по email и по времени изменения — тикет crm-intake/15.
//
// Ищет среди контактов текущего проекта (row-level security) вне корзины и не слитых с другим
// (тикет crm-intake/01: скрытый контакт совпадением не считается), без учёта охвата: что
// показать пользователю о найденном контакте, решает вызывающий.

/** Ключи поиска. */
export interface ContactKeys {
  /** Номера в любой записи. */
  phones: readonly string[]
  /** Уже нормализованные (normalizeEmail из @alpi/shared). */
  emails: readonly string[]
}

export interface ContactMatch {
  contactId: string
  /** По какому ключу найден. */
  by: 'phone' | 'email'
  /** Телефон совпал с одним контактом, email — с другим. */
  conflict: boolean
}

/** Email, который эта же транзакция уберёт у контакта: совпадением не считается. */
export interface LeavingEmail {
  contactId: string
  email: string
}

/** Нулевой uuid: «исключить нечего» — такого id у контакта не бывает. */
const NO_CONTACT = '00000000-0000-0000-0000-000000000000'

/**
 * Первый по времени создания контакт (вне корзины, не слитый, не `excludeId`) с одним из email;
 * null — таких нет. На него ссылается отметка «возможный дубль»: при записи контакта и в приёме
 * регистраций (тикет crm-intake/06, при конфликте findContactMatch — тот «другой» контакт).
 */
export async function findEmailContact(
  db: Kysely<Database>,
  emails: readonly string[],
  options: { excludeId?: string; leaving?: readonly LeavingEmail[] } = {},
): Promise<string | null> {
  // Ветка email из findContactMatch: правило «вне корзины и не слитый» — в одном месте.
  const match = await findContactMatch(db, { phones: [], emails }, options)
  return match?.contactId ?? null
}

/**
 * Первый по времени создания контакт с одним из телефонов, иначе — с одним из email.
 * `excludeId` — сам изменяемый контакт: совпадение с собой не совпадение. `leaving` — email, которые
 * сейчас уйдут от своих контактов (отмена изменений ключа API, тикет crm-history/16).
 */
export async function findContactMatch(
  db: Kysely<Database>,
  keys: ContactKeys,
  options: { excludeId?: string; leaving?: readonly LeavingEmail[] } = {},
): Promise<ContactMatch | null> {
  const exclude = options.excludeId ?? NO_CONTACT
  const leaving = options.leaving ?? []
  const phoneKeys = keys.phones.flatMap((phone) => {
    const key = phoneKey(phone)
    return key !== null && phoneLinks(key) ? [key] : []
  })
  const byPhone =
    phoneKeys.length === 0
      ? undefined
      : await db
          .selectFrom('contact_phone as k')
          .innerJoin('contact as c', 'c.id', 'k.contact_id')
          .select('c.id')
          .where('k.phone_key', 'in', phoneKeys)
          .where('c.deleted_at', 'is', null)
          .where('c.merged_into_id', 'is', null)
          .where('c.id', '<>', exclude)
          .orderBy('c.created_at')
          .orderBy('c.id')
          .limit(1)
          .executeTakeFirst()
  const byEmail =
    keys.emails.length === 0
      ? undefined
      : await db
          .selectFrom('contact_email as k')
          .innerJoin('contact as c', 'c.id', 'k.contact_id')
          .select('c.id')
          .where('k.email', 'in', [...keys.emails])
          .$if(leaving.length > 0, (query) =>
            query.where(
              sql<boolean>`(k.contact_id, k.email) not in (
                select * from unnest(
                  ${leaving.map((l) => l.contactId)}::uuid[], ${leaving.map((l) => l.email)}::text[]
                )
              )`,
            ),
          )
          .where('c.deleted_at', 'is', null)
          .where('c.merged_into_id', 'is', null)
          .where('c.id', '<>', exclude)
          .orderBy('c.created_at')
          .orderBy('c.id')
          .limit(1)
          .executeTakeFirst()
  if (byPhone) {
    return {
      contactId: byPhone.id,
      by: 'phone',
      conflict: byEmail !== undefined && byEmail.id !== byPhone.id,
    }
  }
  if (byEmail) return { contactId: byEmail.id, by: 'email', conflict: false }
  return null
}
