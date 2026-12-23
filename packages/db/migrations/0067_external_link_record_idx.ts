import { type Kysely, sql } from 'kysely'

// Поиск ссылки по id внешней системы больше не попадает в индекс для обратного поиска (тикет
// crm-pipedrive-sync/31).
//
// Индекс external_link_entity_idx (0059) и уникальный ключ таблицы (0001) начинались одинаково:
// (project_id, entity_type, source). Пока у таблицы нет свежей статистики (первые минуты загрузки,
// вся `load --dry-run`), PostgreSQL для поиска «тип + источник + external_id» брал индекс 0059 и
// перебирал в нём все ссылки этого типа: чем больше записано, тем дольше каждая следующая запись.
//
// Новый индекс начинается с (project_id, entity_id): номер Pipedrive по записи CRM ищется по нему
// так же точно, а поиску по external_id он не подходит — остаётся уникальный ключ, и выбор плана
// от статистики не зависит. Отбор всех ссылок одного типа тоже идёт по уникальному ключу.

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create index external_link_record_idx
      on external_link (project_id, entity_id, entity_type, source)
  `.execute(db)
  await sql`drop index external_link_entity_idx`.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    create index external_link_entity_idx
      on external_link (project_id, entity_type, source, entity_id)
  `.execute(db)
  await sql`drop index external_link_record_idx`.execute(db)
}
