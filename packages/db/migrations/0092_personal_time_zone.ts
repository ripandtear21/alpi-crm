import { type Kysely, sql } from 'kysely'

// Свой часовой пояс у сотрудника (тикет crm-build/34; решение владельца 2026-12-24,
// .scratch/crm-mvp/spec.md, 13.0.5, пункт 30).
//
// - user_preference.time_zone — личный пояс (IANA, `Europe/Madrid`), один на все проекты человека, как
//   язык и формат дат; null — пояс проекта, прежнее поведение. Имя проверяет API: его должны знать и
//   Node, и PostgreSQL. Список поясов меняется вместе с базой поясов, проверкой таблицы его не держим.
// - user_preference.time_zone_offered — какой пояс компьютера человеку уже предлагали: предложение —
//   один раз на пояс и на всех устройствах.
// - bulk_job.time_zone — личный пояс того, кто запустил операцию, на момент запуска: «сегодня» фильтра
//   выбора и дни задач считаются в нём, даже если настройку потом сменили. null (и у прежних строк) —
//   пояс проекта.
//
// Исходное состояние — после 0091. Откат убирает три столбца, остальное остаётся.

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table user_preference
      add column time_zone text,
      add column time_zone_offered text,
      add constraint user_preference_time_zone_valid
        check (char_length(time_zone) between 1 and 64),
      add constraint user_preference_time_zone_offered_valid
        check (char_length(time_zone_offered) between 1 and 64)
  `.execute(db)
  await sql`
    grant insert (time_zone, time_zone_offered), update (time_zone, time_zone_offered)
      on user_preference to alpi_app
  `.execute(db)
  await sql`
    alter table bulk_job
      add column time_zone text,
      add constraint bulk_job_time_zone_valid check (char_length(time_zone) between 1 and 64)
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`alter table bulk_job drop column time_zone`.execute(db)
  await sql`
    alter table user_preference drop column time_zone, drop column time_zone_offered
  `.execute(db)
}
