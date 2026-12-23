import { type Kysely, sql } from 'kysely'

// Воронки Pipedrive, которые владелец решил не переносить (тикет crm-pipedrive-sync/31): список
// задаётся рядом с маршрутами (`pipedrive-sync route skip <id>`), по умолчанию пуст. Воронка без
// маршрута и не из списка — ошибка загрузки; из списка — её сделки не переносятся намеренно.
//
// Таблица аккаунта, как pipedrive_route (0059): без project_id и без row-level security, строк
// проектов в ней нет. Воронка — либо в маршрутах, либо в списке: это проверяют команды маршрутов
// и загрузка (apps/api/src/pipedrive-sync/routes.ts, load.ts).

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table pipedrive_pipeline_skip (
      pipedrive_pipeline_id integer primary key check (pipedrive_pipeline_id > 0),
      created_at timestamptz not null default now()
    )
  `.execute(db)
  await sql`grant select, insert, delete on pipedrive_pipeline_skip to alpi_app`.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop table pipedrive_pipeline_skip`.execute(db)
}
