import type { Database } from '@alpi/db'
import { sql, type Transaction } from 'kysely'
import { PIPEDRIVE_SOURCE } from './links.ts'
import { trashRow } from './trash-links.ts'

// Контакты-заглушки прежней загрузки (вопрос В11, отменён 2026-12-24, crm-mvp/spec.md, 13.0.5; тикет
// crm-pipedrive-sync/35). Сделке без персоны загрузка заводила контакт «з Pipedrive без контакту» со
// ссылкой `no-person:<id сделки>`. Новых она не заводит, а прежние убирает: нетронутая — в корзину,
// сделка остаётся без контакта; правленая — работа человека: она цела. Все оставшиеся названы в итоге
// загрузки (leftStubDeals), и нетронутая, которой у её сделки уже нет: загрузка её не найдёт.
// В чистой базе заглушек нет.

const STUB_KEY_PREFIX = 'no-person:'

/** Ссылка `l` — на заглушку. */
const stubLink = sql<boolean>`(l.source = ${PIPEDRIVE_SOURCE} and l.entity_type = 'contact'
  and l.external_id like ${`${STUB_KEY_PREFIX}%`})`

/** id Pipedrive сделки, которой завели заглушку со ссылкой `l`. */
const stubDeal = sql<string>`substr(l.external_id, ${sql.lit(STUB_KEY_PREFIX.length + 1)})`

/**
 * Заглушку `c` правил человек: любая правка контакта в CRM — строка журнала (загрузка в журнал
 * контактов не пишет); остальное, что к ней могли привязать, — в своих таблицах. Любой другой живой
 * сделке, чем своя (её id — в ссылке заглушки `l`), контактом её поставил человек.
 */
const edited = sql<boolean>`exists (
  select 1 from change_log where entity_type = 'contact' and entity_id = c.id
  union all select 1 from note where contact_id = c.id
  union all select 1 from file where contact_id = c.id
  union all select 1 from task_contact where contact_id = c.id
  union all select 1 from deal_participant where contact_id = c.id
  union all select 1 from registration where contact_id = c.id
  union all select 1 from deal d where d.primary_contact_id = c.id and d.deleted_at is null and not exists (
    select 1 from external_link o
    where o.entity_type = 'deal' and o.source = ${PIPEDRIVE_SOURCE} and o.entity_id = d.id::text
      and o.external_id = ${stubDeal}
  )
)`

/** Что за контакт `contactId`: живая заглушка, нетронутая или правленая; null — не она. */
export async function stubState(
  trx: Transaction<Database>,
  contactId: string | null,
): Promise<'untouched' | 'edited' | null> {
  if (contactId === null) return null
  const { rows } = await sql<{ edited: boolean }>`
    select ${edited} as edited from external_link l
    join contact c on c.id = l.entity_id::uuid and c.deleted_at is null
    where l.entity_id = ${contactId} and ${stubLink}
    limit 1
  `.execute(trx)
  if (!rows[0]) return null
  return rows[0].edited ? 'edited' : 'untouched'
}

/**
 * Контакт `contactId` больше не нужен своей сделке (у неё другой контакт, или она ушла из проекта):
 * нетронутая заглушка — в корзину, настоящий контакт, правленая заглушка и контакт живой сделки не
 * трогаются. Заглушка ищется по контакту, а не по id сделки: после объединения копия победителя держит
 * заглушку проигравшей.
 */
export async function trashStub(trx: Transaction<Database>, contactId: string | null) {
  if (contactId === null || (await stubState(trx, contactId)) !== 'untouched') return
  const holder = await trx
    .selectFrom('deal')
    .select('id')
    .where('primary_contact_id', '=', contactId)
    .where('deleted_at', 'is', null)
    .executeTakeFirst()
  if (holder) return
  await trashRow(trx, 'contact', contactId)
}

/** id Pipedrive сделок, чья заглушка ещё жива. */
export async function leftStubDeals(trx: Transaction<Database>): Promise<string[]> {
  const { rows } = await sql<{ id: string }>`
    select ${stubDeal} as id from external_link l
    join contact c on c.id = l.entity_id::uuid and c.deleted_at is null and c.merged_into_id is null
    where ${stubLink}
    order by l.external_id
  `.execute(trx)
  return rows.map((row) => row.id)
}
