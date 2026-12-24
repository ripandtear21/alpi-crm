import type { Database } from '@alpi/db'
import { can, type RolePermissions } from '@alpi/shared'
import { type Kysely, type RawBuilder, type SqlBool, sql } from 'kysely'
import { dealColumns, dealReadPredicate } from '../deals/scope.ts'
import { registrationReadPredicate } from '../registrations/scope.ts'
import type { Viewer } from '../roles/scope.ts'
import { taskReadPredicate } from '../tasks/scope.ts'

// Записи контакта, которых читающий его карточку не видит (тикет crm-deals/30;
// .scratch/crm-mvp/spec.md, 13.0.5, пункт 27). Контакт открывает и владение им, а его сделки, задачи
// и заявки — только свои охваты и права. Карточка говорит, что такие записи есть; сколько их, чьи и
// как называются, ответ не выдаёт.

/** Кто читает контакт: его права и охват. */
export interface ContactReader {
  db: Kysely<Database>
  permissions: RolePermissions
  viewer: Viewer
}

type Role = Omit<ContactReader, 'db'>

/** Охват чтения — «все»; воронки роли не смотрит. */
const readsAll = ({ permissions }: Role, resource: 'deals' | 'tasks'): boolean =>
  can(permissions, resource, 'view') && permissions.scopes[resource].read === 'all'

/** Видит каждую сделку проекта: охват «все» и все воронки (тикет crm-build/33). */
export const seesAllDeals = (reader: Role): boolean =>
  readsAll(reader, 'deals') && reader.viewer.pipelines === 'all'

/**
 * Есть ли у контакта `id` закрытые от читающего записи: сделка, где он основной или участник,
 * задача или заявка. Записи в корзине и слитые сделки не считаются: их не видно никому.
 */
export async function hasHiddenRecords(reader: ContactReader, id: string): Promise<boolean> {
  if (seesAllDeals(reader) && readsAll(reader, 'tasks')) return false
  const dealVisible = dealReadPredicate(reader, dealColumns('d'))
  const live = sql`d.deleted_at is null and d.merged_into_id is null`
  const { rows } = await sql<{ hidden: boolean }>`
    select exists (
        select 1 from deal d
        where d.primary_contact_id = ${id} and ${live} and ${dealVisible} is not true
      ) or exists (
        select 1 from deal_participant p join deal d on d.id = p.deal_id
        where p.contact_id = ${id} and ${live} and ${dealVisible} is not true
      ) or exists (
        select 1 from task_contact tc join task tk on tk.id = tc.task_id
        where tc.contact_id = ${id} and tk.deleted_at is null
          and ${taskReadPredicate(reader, sql.ref('tk.owner_id'))} is not true
      ) or exists (
        select 1 from registration r left join deal d on d.id = r.deal_id
        where r.contact_id = ${id} and (r.deal_id is null or (${live}))
          and (${registrationReadPredicate(reader)}) is not true
      ) as hidden
  `.execute(reader.db)
  return rows[0]?.hidden ?? false
}

/**
 * Заявку `r` со сделкой `d` можно посчитать для читающего, когда говорят, что сотрётся вместе с
 * контактом: как registrationReadPredicate, но и заявки его сделок в корзине — стираются и они.
 */
function registrationCounted(reader: Role) {
  if (seesAllDeals(reader)) return sql<SqlBool>`true`
  return sql<SqlBool>`(case when d.id is null then ${readsAll(reader, 'deals') ? sql`true` : sql`false`}
    else ${dealReadPredicate(reader, dealColumns('d'))} end)`
}

/** Заявки контакта: сколько из них видит читающий и есть ли другие. */
export interface ContactRegistrations {
  registrations: number
  /** Есть и закрытые от него; сколько их, ответ не говорит. */
  registrationsHidden: boolean
}

/**
 * Заявки контакта `contactId` (столбец запроса или id) — подзапросами: удаление контакта и строки
 * корзины (trash/routes.ts).
 */
export function registrationColumns(reader: Role, contactId: RawBuilder<unknown>) {
  const from = sql`from registration r left join deal d on d.id = r.deal_id
    where r.contact_id = ${contactId}`
  const counted = registrationCounted(reader)
  return {
    registrations: sql<number>`(select count(*)::int ${from} and ${counted})`,
    registrationsHidden: sql<boolean>`exists (select 1 ${from} and ${counted} is not true)`,
  }
}

export async function contactRegistrations(
  reader: ContactReader,
  id: string,
): Promise<ContactRegistrations> {
  const { registrations, registrationsHidden } = registrationColumns(reader, sql`${id}::uuid`)
  return reader.db
    .selectNoFrom([
      registrations.as('registrations'),
      registrationsHidden.as('registrationsHidden'),
    ])
    .executeTakeFirstOrThrow()
}
