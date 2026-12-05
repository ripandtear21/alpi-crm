import { type Kysely, sql } from 'kysely'

// Личные настройки пользователя (тикет crm-pipedrive-look/03; .scratch/crm-pipedrive-look/spec.md,
// «Личные настройки: формат дат и денег»): язык интерфейса, формат дат и чисел, формат времени.
// Строки нет — значения по умолчанию (packages/shared/src/preferences).
//
// - user_preference: строка на пользователя, общая для всех его проектов. `language` null —
//   пользователь язык не выбирал, действует язык текущего проекта (`project.default_locale`).
//   Значения повторены проверками базы: LANGUAGES, DATE_FORMATS, TIME_FORMATS
//   (packages/shared/src/preferences); новое значение — новой миграцией.
// - Данные пользователя, не проекта: project_id и RLS по проекту нет, как у "user" и session.
//   «Только своя строка» держит условие `user_id = пользователь сессии` в каждом запросе API
//   (apps/api/src/preferences); user_id в запрос клиент не передаёт.
// - Пользователь удалён — строка уходит каскадом.
// - Роль приложения: чтение, вставка своей строки, правка значений. Удаления и смены user_id нет.

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table user_preference (
      user_id text primary key references "user" (id) on delete cascade,
      language text,
      date_format text not null default 'dmy',
      time_format text not null default '24h',
      updated_at timestamptz not null default now(),
      constraint user_preference_language_values check (language in ('uk', 'ru')),
      constraint user_preference_date_format_values check (date_format in ('dmy', 'us')),
      constraint user_preference_time_format_values check (time_format in ('24h', '12h'))
    )
  `.execute(db)
  await sql`grant select on user_preference to alpi_app`.execute(db)
  await sql`
    grant insert (user_id, language, date_format, time_format) on user_preference to alpi_app
  `.execute(db)
  await sql`
    grant update (language, date_format, time_format, updated_at) on user_preference to alpi_app
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop table user_preference`.execute(db)
}
