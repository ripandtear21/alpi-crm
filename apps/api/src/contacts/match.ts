import type { Database } from '@alpi/db'
import { namesCountry, phoneLinkKey, phoneTail } from '@alpi/shared'
import { type Kysely, sql } from 'kysely'
import { liveContacts, withPhoneTail } from './phones.ts'

// Поиск совпадения контакта по ключам — телефону и email (тикет crm-deals/03). Сначала по
// телефону, затем по email; при конфликте (телефон — у одного контакта, email — у другого)
// выигрывает телефон, а ответ несёт признак конфликта. Его же использует приём регистраций и
// просмотров вебинара.
//
// Телефоны сравниваются по ключу номера (phoneKey, тикет crm-deals/18): запись номера не важна.
// Номер короче 9 цифр контакт не находит. Номер у нескольких контактов (тикет crm-intake/15):
// берётся тот, у кого совпал и email, иначе последний изменённый; время равное — больший id, как
// у открытых сделок приёма (intake/process.ts). Ни имя, ни сделки на выбор не влияют. Совпали
// только последние 9 цифр — это другой контакт, «возможный дубль» (findTailContact); просмотру
// вебинара такой контакт подходит (findPhoneOwners; правило просмотра — intake/webinar.ts).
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
  /** Телефон есть у нескольких контактов, `contactId` — один из них. */
  shared: boolean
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
 * Контакт с одним из телефонов (из нескольких — по правилу в начале файла), иначе — первый по
 * времени создания с одним из email. `excludeId` — сам изменяемый контакт: совпадение с собой не
 * совпадение. `leaving` — email, которые сейчас уйдут от своих контактов (отмена изменений ключа
 * API, тикет crm-history/16). `webinar` — просмотр вебинара: из нескольких контактов с номером,
 * если email не решил, берётся тот, у кого есть регистрация на этот вебинар. «Последний
 * изменённый» с тех пор мог смениться, и просмотр потерялся бы.
 */
export async function findContactMatch(
  db: Kysely<Database>,
  keys: ContactKeys,
  options: { excludeId?: string; leaving?: readonly LeavingEmail[]; webinar?: string } = {},
): Promise<ContactMatch | null> {
  const exclude = options.excludeId ?? NO_CONTACT
  const leaving = options.leaving ?? []
  const { webinar } = options
  const phoneKeys = keys.phones.flatMap((phone) => phoneLinkKey(phone) ?? [])
  const byPhone =
    phoneKeys.length === 0
      ? undefined
      : await liveContacts(db)
          .select('contact.id')
          .select(sql<boolean>`count(*) over () > 1`.as('shared'))
          // Подзапросом, а не соединением: у контакта бывает один номер в двух записях.
          .where('contact.id', 'in', (eb) =>
            eb.selectFrom('contact_phone').select('contact_id').where('phone_key', 'in', phoneKeys),
          )
          .where('contact.id', '<>', exclude)
          .$if(keys.emails.length > 0, (query) =>
            query.orderBy(
              sql`exists (
                select 1 from contact_email e
                where e.contact_id = contact.id and e.email = any(${[...keys.emails]}::text[])
              )`,
              'desc',
            ),
          )
          .$if(webinar !== undefined, (query) =>
            query.orderBy(
              sql`exists (
                select 1 from registration r
                where r.contact_id = contact.id and r.webinar = ${webinar}
              )`,
              'desc',
            ),
          )
          .orderBy('contact.updated_at', 'desc')
          .orderBy('contact.id', 'desc')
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
      shared: byPhone.shared,
    }
  }
  if (byEmail) return { contactId: byEmail.id, by: 'email', conflict: false, shared: false }
  return null
}

/**
 * Контакт, у номера которого с `phone` совпали только последние 9 цифр: страна одного из номеров
 * не известна, поэтому это «возможный дубль», а не тот же клиент. Спрашивать, когда по ключу
 * номера никого нет. Из нескольких — последний изменённый. null — таких нет.
 */
export async function findTailContact(db: Kysely<Database>, phone: string): Promise<string | null> {
  const key = phoneLinkKey(phone)
  if (key === null) return null
  const row = await liveContacts(db)
    .select('contact.id')
    .where('contact.id', 'in', withPhoneTail(phoneTail(key)))
    .orderBy('contact.updated_at', 'desc')
    .orderBy('contact.id', 'desc')
    .limit(1)
    .executeTakeFirst()
  return row?.id ?? null
}

/**
 * Контакты, чей номер `phone` просмотра вебинара, в любой записи: ключ тот же или совпали последние
 * 9 цифр. Одинаковые 9 цифр с разными названными странами («+34…» и «+380…») — разные номера.
 * `email` просмотра есть у кого-то из них — остальные с этим номером другие люди (жена и муж) и не
 * возвращаются. Нет ни у кого — email ничего не решает.
 */
export async function findPhoneOwners(
  db: Kysely<Database>,
  phone: string,
  email: string | null,
): Promise<string[]> {
  const key = phoneLinkKey(phone)
  if (key === null) return []
  const rows = await liveContacts(db)
    .innerJoin('contact_phone as k', 'k.contact_id', 'contact.id')
    .select(['contact.id', 'k.phone', 'k.phone_key'])
    .select(
      sql<boolean>`exists (
        select 1 from contact_email e where e.contact_id = contact.id and e.email = ${email}
      )`.as('has_email'),
    )
    .where('k.phone_tail', '=', phoneTail(key))
    .execute()
  const known = namesCountry(phone)
  const owners = rows.filter((row) => row.phone_key === key || !(known && namesCountry(row.phone)))
  const sameEmail = owners.filter((row) => row.has_email)
  return [...new Set((sameEmail.length > 0 ? sameEmail : owners).map((row) => row.id))]
}

/** Единственный из контактов `ids` с заявкой на вебинар `webinar`; null — такого нет или их двое. */
export async function findWebinarContact(
  db: Kysely<Database>,
  ids: readonly string[],
  webinar: string,
): Promise<string | null> {
  if (ids.length === 0) return null
  const rows = await db
    .selectFrom('registration')
    .select('contact_id')
    .distinct()
    .where('contact_id', 'in', ids)
    .where('webinar', '=', webinar)
    .limit(2)
    .execute()
  return rows.length === 1 ? (rows[0]?.contact_id ?? null) : null
}
