import type { Database } from '@alpi/db'
import { sql, type Transaction } from 'kysely'
import { PIPEDRIVE_SOURCE } from './links.ts'
import { trashRow } from './trash-links.ts'

// Контакты-заглушки прежней загрузки (вопрос В11, отменён 2026-12-24, crm-mvp/spec.md, 13.0.5; тикет
// crm-pipedrive-sync/35). Сделке без персоны загрузка заводила контакт «з Pipedrive без контакту» со
// ссылкой `no-person:<id сделки>`. Новых она не заводит, а прежние убирает: нетронутая — в корзину,
// сделка остаётся без контакта; правленая — работа человека: она цела и названа в итоге загрузки.
// В чистой базе заглушек нет.

const STUB_KEY_PREFIX = 'no-person:'

/** Ссылка `l` — на заглушку. */
const stubLink = sql<boolean>`(l.source = ${PIPEDRIVE_SOURCE} and l.entity_type = 'contact'
  and l.external_id like ${`${STUB_KEY_PREFIX}%`})`

/**
 * Заглушку `c` правил человек: любая правка контакта в CRM — строка журнала (загрузка в журнал
 * контактов не пишет); остальное, что к ней могли привязать, — в своих таблицах. Живая сделка без
 * ссылки Pipedrive заведена в CRM.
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
 * нетронутая заглушка — в корзину, настоящий контакт и правленая заглушка не трогаются. Заглушка
 * ищется по контакту, а не по id сделки: после объединения копия победителя держит заглушку
 * проигравшей.
 */
export async function trashStub(trx: Transaction<Database>, contactId: string | null) {
  if (contactId === null || (await stubState(trx, contactId)) !== 'untouched') return
  await trashRow(trx, 'contact', contactId)
}

/** id Pipedrive сделок, чья заглушка осталась живой: её правили. */
export async function editedStubDeals(trx: Transaction<Database>): Promise<string[]> {
  const { rows } = await sql<{ id: string }>`
    select substr(l.external_id, ${STUB_KEY_PREFIX.length + 1}::int) as id from external_link l
    join contact c on c.id = l.entity_id::uuid and c.deleted_at is null and c.merged_into_id is null
    where ${stubLink} and ${edited}
    order by l.external_id
  `.execute(trx)
  return rows.map((row) => row.id)
}
