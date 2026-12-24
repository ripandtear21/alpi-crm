import type { Database } from '@alpi/db'
import {
  internationalPhone,
  PHONE_LINK_DIGITS,
  type PipelineAccess,
  phoneKey,
  phoneLinkKey,
  type Scope,
} from '@alpi/shared'
import { type Kysely, sql } from 'kysely'
import { pipelineInAccess } from '../deals/scope.ts'
import type { Viewer } from '../roles/scope.ts'
import { contactScopePredicate } from './scope.ts'

// Телефоны контактов (тикет crm-deals/18; решение владельца 2026-12-24, spec.md MVP, 13.0.5): номер
// хранится как введён, номера сравниваются по ключу (phoneKey из @alpi/shared), один номер бывает у
// нескольких клиентов. Здесь — запись номера, подробности для ответа API и подсказка «такой номер
// уже есть». Подсказка ничего не запрещает.
//
// Клиент вне охвата чтения не раскрывается: ни id, ни имени, ни их числа — только то, что номер у
// кого-то есть, и имя менеджера его открытой сделки («клиент уже в работе у …», spec.md, раздел 4).
// Номер короче 9 цифр (внутренний, неполный) двух клиентов не связывает: подсказки о нём нет.

/** Наибольшее число телефонов и email у контакта. */
export const MAX_KEYS = 10

/** Столбцы contact_phone номера `phone`, уже проверенного (phoneText из @alpi/shared). */
export function phoneRow(phone: string): { phone: string; phone_key: string } {
  const key = phoneKey(phone)
  if (key === null) throw new Error('телефон без цифр дошёл до записи')
  return { phone, phone_key: key }
}

/** Номер контакта в ответе API. */
export interface PhoneDetails {
  /** Как введён; тот же текст, что в `phones`. */
  phone: string
  /** E.164 (`+380671234567`); null — страна не известна, номер неполный или с добавочным. */
  international: string | null
  /** Подпись номера («рабочий»); null — нет. */
  label: string | null
  /** Такой же номер есть у другого клиента — в том числе у того, кого роль не видит. */
  shared: boolean
}

/** Подробности телефонов контактов `ids` одним запросом; порядок — как у keysOfContacts. */
export async function phoneDetails(
  db: Kysely<Database>,
  ids: readonly string[],
): Promise<Map<string, PhoneDetails[]>> {
  const byContact = new Map<string, PhoneDetails[]>(ids.map((id) => [id, []]))
  if (ids.length === 0) return byContact
  const rows = await db
    .selectFrom('contact_phone as k')
    .select(['k.contact_id', 'k.phone', 'k.label'])
    .select(
      sql<boolean>`(char_length(k.phone_tail) = ${PHONE_LINK_DIGITS} and exists (
        select 1 from contact_phone o
        join contact c on c.id = o.contact_id and c.deleted_at is null and c.merged_into_id is null
        where o.phone_key = k.phone_key and o.contact_id <> k.contact_id
      ))`.as('shared'),
    )
    .where('k.contact_id', 'in', ids)
    .orderBy('k.is_primary', 'desc')
    .orderBy('k.phone')
    .execute()
  for (const { contact_id, phone, label, shared } of rows) {
    byContact
      .get(contact_id)
      ?.push({ phone, international: internationalPhone(phone), label, shared })
  }
  return byContact
}

/**
 * Менеджер открытой сделки одного из контактов `ids` (он основной): «клиент уже в работе у
 * <менеджер>». Сначала неархивная, затем самая новая; сделки общей очереди менеджера не имеют.
 * null — таких нет. Сделка воронки, закрытой `pipelines` (воронки роли того, кто смотрит), менеджера
 * не называет: клиент просто чужой (тикет crm-build/33).
 */
export async function openDealManager(
  db: Kysely<Database>,
  ids: readonly string[],
  pipelines: PipelineAccess,
): Promise<string | null> {
  if (ids.length === 0) return null
  const row = await db
    .selectFrom('deal as d')
    .innerJoin('user as u', 'u.id', 'd.owner_id')
    .select('u.name')
    .where('d.primary_contact_id', 'in', ids)
    .where('d.status', '=', 'open')
    .where('d.deleted_at', 'is', null)
    .where('d.merged_into_id', 'is', null)
    .where(pipelineInAccess(sql.ref('d.pipeline_id'), pipelines))
    .orderBy(sql`d.archived_at is null`, 'desc')
    .orderBy('d.created_at', 'desc')
    .orderBy('d.id')
    .limit(1)
    .executeTakeFirst()
  return row?.name ?? null
}

/** Кто смотрит: охват чтения контактов. */
export interface PhoneReader {
  db: Kysely<Database>
  scope: { read: Scope }
  viewer: Viewer
}

/** «Чужой клиент»: без его id, имени и ключей, только менеджер его открытой сделки. */
export interface OutOfScope {
  managerName: string | null
}

/** Сколько чужих клиентов смотреть ради имени менеджера. */
const HIDDEN_LIMIT = 100

/**
 * Есть ли контакты вне охвата чтения среди `query` (запрос к `contact` без корзины и слитых).
 * null — нет.
 */
export async function hiddenAmong(
  reader: PhoneReader,
  query: ReturnType<typeof liveContacts>,
): Promise<OutOfScope | null> {
  if (reader.scope.read === 'all') return null
  const hidden = await query
    .select('contact.id')
    // Не NOT: у ключа API нет пользователя, и правило охвата для него — null, а не false.
    .where(
      (eb) =>
        sql<boolean>`${contactScopePredicate(eb, reader.scope.read, reader.viewer)} is not true`,
    )
    .orderBy('contact.created_at')
    .orderBy('contact.id')
    .limit(HIDDEN_LIMIT)
    .execute()
  if (hidden.length === 0) return null
  return {
    managerName: await openDealManager(
      reader.db,
      hidden.map((row) => row.id),
      reader.viewer.pipelines,
    ),
  }
}

/** Контакты проекта вне корзины и не слитые с другим. */
export const liveContacts = (db: Kysely<Database>) =>
  db
    .selectFrom('contact')
    .where('contact.deleted_at', 'is', null)
    .where('contact.merged_into_id', 'is', null)

/** Ключи (phoneLinkKey) тех из номеров `phones`, которые есть у нескольких контактов проекта. */
export async function sharedPhoneKeys(
  db: Kysely<Database>,
  phones: readonly string[],
): Promise<Set<string>> {
  const keys = [...new Set(phones.flatMap((phone) => phoneLinkKey(phone) ?? []))]
  if (keys.length === 0) return new Set()
  const rows = await liveContacts(db)
    .innerJoin('contact_phone as k', 'k.contact_id', 'contact.id')
    .select('k.phone_key')
    .where('k.phone_key', 'in', keys)
    .groupBy('k.phone_key')
    .having(sql<boolean>`count(distinct k.contact_id) > 1`)
    .execute()
  return new Set(rows.map((row) => row.phone_key))
}

/** Id контактов с номером `key`: полное совпадение, индекс contact_phone_key_idx. */
export const withPhoneKey = (key: string) =>
  sql<string>`(select contact_id from contact_phone where phone_key = ${key})`

/** Id контактов с последними 9 цифрами `tail`: индекс contact_phone_tail_idx. */
export const withPhoneTail = (tail: string) =>
  sql<string>`(select contact_id from contact_phone where phone_tail = ${tail})`

/** У кого ещё есть номер контакта — в ответе на создание, изменение и восстановление. */
export interface PhoneMatch {
  /** Номер этого контакта, как введён. */
  phone: string
  /** Другие клиенты с этим номером, которых роль видит; старые — первыми. */
  contacts: { id: string; firstName: string; lastName: string | null }[]
  /** Видимых клиентов больше, чем перечислено в `contacts`. */
  hasMore: boolean
  /** Номер есть и у клиента, которого роль не видит; null — нет. */
  outOfScope: OutOfScope | null
}

/** Сколько клиентов называет подсказка у одного номера. */
export const PHONE_MATCH_LIMIT = 10

/** Подсказка о номерах `phones` контакта `contactId`: только о тех, которые есть у других. */
export async function phoneMatches(
  reader: PhoneReader,
  contactId: string,
  phones: readonly PhoneDetails[],
): Promise<PhoneMatch[]> {
  const matches: PhoneMatch[] = []
  for (const { phone, shared } of phones) {
    if (!shared) continue
    const others = liveContacts(reader.db)
      .where('contact.id', '<>', contactId)
      .where('contact.id', 'in', withPhoneKey(phoneRow(phone).phone_key))
    const visible = await others
      .select(['contact.id', 'contact.first_name', 'contact.last_name'])
      .where((eb) => contactScopePredicate(eb, reader.scope.read, reader.viewer))
      .orderBy('contact.created_at')
      .orderBy('contact.id')
      .limit(PHONE_MATCH_LIMIT + 1)
      .execute()
    matches.push({
      phone,
      contacts: visible.slice(0, PHONE_MATCH_LIMIT).map((row) => ({
        id: row.id,
        firstName: row.first_name,
        lastName: row.last_name,
      })),
      hasMore: visible.length > PHONE_MATCH_LIMIT,
      outOfScope: await hiddenAmong(reader, others),
    })
  }
  return matches
}
