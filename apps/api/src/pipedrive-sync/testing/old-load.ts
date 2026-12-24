import type { Database } from '@alpi/db'
import { type Kysely, type RawBuilder, sql } from 'kysely'
import { NO_LOST_REASON, PIPEDRIVE_LOST_REASON_GROUP } from '../dictionaries.ts'

// Только для тестов: что в пробной базе придумала загрузка до тикета crm-pipedrive-sync/35 — контакт
// сделке без персоны и причину проигрышу без причины. Пишет служебная роль `owner`.

/** Сделке Pipedrive `dealPd` — контакт-заглушка, как от прежней загрузки; возвращает его id. */
export async function oldStub(
  owner: Kysely<Database>,
  projectId: string,
  dealPd: number,
): Promise<string> {
  const { id } = await owner
    .insertInto('contact')
    .values({ project_id: projectId, first_name: 'з Pipedrive без контакту' })
    .returning('id')
    .executeTakeFirstOrThrow()
  await owner
    .insertInto('external_link')
    .values({
      project_id: projectId,
      entity_type: 'contact',
      entity_id: id,
      source: 'pipedrive',
      external_id: `no-person:${dealPd}`,
    })
    .execute()
  await setDeal(owner, projectId, dealPd, sql`primary_contact_id = ${id}`)
  return id
}

/** Проигранной сделке Pipedrive `dealPd` — причина «Без причини»; возвращает её id. */
export async function oldNoReason(
  owner: Kysely<Database>,
  projectId: string,
  dealPd: number,
): Promise<string> {
  await sql`
    insert into lost_reason_group (project_id, name, position)
    select ${projectId}, ${PIPEDRIVE_LOST_REASON_GROUP}, 90
    where not exists (select 1 from lost_reason_group
      where project_id = ${projectId} and name = ${PIPEDRIVE_LOST_REASON_GROUP})
  `.execute(owner)
  await sql`
    insert into lost_reason (project_id, group_id, name, position)
    select project_id, id, ${NO_LOST_REASON}, 90 from lost_reason_group g
    where project_id = ${projectId} and name = ${PIPEDRIVE_LOST_REASON_GROUP} and not exists (
      select 1 from lost_reason r where r.group_id = g.id and r.name = ${NO_LOST_REASON})
  `.execute(owner)
  const { id } = await owner
    .selectFrom('lost_reason')
    .select('id')
    .where('project_id', '=', projectId)
    .where('name', '=', NO_LOST_REASON)
    .executeTakeFirstOrThrow()
  await setDeal(owner, projectId, dealPd, sql`lost_reason_id = ${id}`)
  return id
}

async function setDeal(
  owner: Kysely<Database>,
  projectId: string,
  dealPd: number,
  set: RawBuilder<unknown>,
) {
  await sql`
    update deal set ${set}
    where project_id = ${projectId} and id = (select entity_id::uuid from external_link
      where project_id = ${projectId} and entity_type = 'deal' and external_id = ${String(dealPd)})
  `.execute(owner)
}
