import type { Database } from '@alpi/db'
import { type Kysely, sql } from 'kysely'
import { PIPEDRIVE_SOURCE } from '../pipedrive-sync/links.ts'

// Значения Pipedrive, которым нет места в CRM (`pipedrive_unmapped`: телефоны, email, имена,
// пользовательские поля — тикеты crm-pipedrive-sync/08, 09, 11), окончательно стёртых записей
// (тикет crm-pipedrive-sync/28). Строка ключена (тип, id Pipedrive); запись CRM за ней — по
// ссылке Pipedrive (`external_link`, source = 'pipedrive') того же типа в проекте. Проект —
// транзакция withProject (row-level security обеих таблиц).
//
// Строку пишет только синхронизация, в той же транзакции, что и ссылку: mapCustomValues и
// writeStandardUnmapped (pipedrive-sync/fields.ts, contacts.ts) идут при ссылке, найденной по
// id Pipedrive, или перед relink новой записи в той же транзакции. Поэтому строка без живой
// записи по ссылке — строка стёртой записи:
// - ссылка ведёт на запись, которой нет: после окончательного удаления ссылка остаётся (её
//   держит синхронизация: trashLinked, contacts.ts);
// - ссылки нет вовсе: её сняла синхронизация (id, слитый в копию, — unlinkMerged,
//   unlinkAbsorbed), копия за ним другая или уже стёрта.
// Ссылка, переведённая объединением на другую живую копию (relink, mergeLinked), ведёт на живую
// запись — её строка остаётся.

/**
 * Строки pipedrive_unmapped типов `types` (тип — имя таблицы записи, как
 * `external_link.entity_type` и SOURCE_TIMES миграции 0059), у которых в проекте нет ссылки
 * Pipedrive на живую запись. Возвращает число стёртых строк. Крючок очистки корзины
 * (purgers.ts) — после всех записей, в той же транзакции.
 */
export async function purgeOrphanUnmapped(
  trx: Kysely<Database>,
  types: readonly string[],
): Promise<number> {
  let deleted = 0
  for (const type of types) {
    // r.id::text, а не l.entity_id::uuid: ссылка с id не в виде uuid не обрывает очистку
    // проекта ошибкой приведения (записи с таким id в таблице всё равно нет). Тип ссылки
    // сравнивается и ради уникального ключа external_link (project_id, entity_type, source,
    // external_id): поиск ссылки строки идёт по нему.
    const { rows } = await sql<{ id: string }>`
      delete from pipedrive_unmapped u
      where u.entity_type = ${type}
        and not exists (
          select from external_link l
          where l.project_id = u.project_id
            and l.entity_type = u.entity_type
            and l.source = ${PIPEDRIVE_SOURCE}
            and l.external_id = u.entity_id
            and exists (select from ${sql.table(type)} r where r.id::text = l.entity_id)
        )
      returning u.id
    `.execute(trx)
    deleted += rows.length
  }
  return deleted
}

/**
 * Запись `entity` и все слитые в неё (по цепочке merged_into_id): вместе с ней их стирает
 * purge_from_trash (миграции 0026 и 0027). Читать до стирания.
 */
export async function recordWithMerged(
  trx: Kysely<Database>,
  entity: { type: string; id: string },
): Promise<string[]> {
  if (entity.type !== 'contact' && entity.type !== 'deal') return [entity.id]
  const table = sql.table(entity.type)
  const { rows } = await sql<{ id: string }>`
    with recursive chain(id) as (
      select cast(${entity.id} as uuid)
      union
      select r.id from ${table} r join chain on r.merged_into_id = chain.id
    )
    select id from chain
  `.execute(trx)
  return rows.map((row) => row.id)
}

/**
 * Строки pipedrive_unmapped записей `ids` типа `type` — по всем их ссылкам Pipedrive (у слитой
 * копии их несколько). Окончательное удаление из корзины вручную (purgeFromTrash,
 * change-log/record.ts): в той же транзакции, что и стирание.
 */
export async function purgeRecordUnmapped(
  trx: Kysely<Database>,
  type: string,
  ids: readonly string[],
): Promise<void> {
  await sql`
    delete from pipedrive_unmapped u
    using external_link l
    where l.entity_type = ${type}
      and l.source = ${PIPEDRIVE_SOURCE}
      and l.entity_id = any(cast(${ids} as text[]))
      and u.project_id = l.project_id
      and u.entity_type = l.entity_type
      and u.entity_id = l.external_id
  `.execute(trx)
}
