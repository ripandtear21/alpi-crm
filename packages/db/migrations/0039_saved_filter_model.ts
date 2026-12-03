import { type Kysely, sql } from 'kysely'

// Модель сохранённых фильтров как в Pipedrive (тикет crm-filters/01; .scratch/crm-filters/spec.md,
// «Модель данных»; ответы владельца 2, 5, 6 от 2026-12-03). Только схема — API и экраны в
// следующих тикетах эпика.
//
// - saved_filter:
//   - entity — ещё и tasks (фильтры задач, ответ 6);
//   - владелец — ровно один из owner_id (пользователь, теперь необязателен), api_key_id (ключ
//     API своего проекта) и builtin_key (встроенный фильтр, его создаёт CRM — тикет 06).
//     Встроенный — только видимость project; у фильтра ключа нет команды — personal или project;
//   - source_pipedrive_id — id фильтра в нашем Pipedrive у перенесённых (тикет 09): повторный
//     перенос не создаёт дубль. Уникален, как и builtin_key, в проекте и сущности;
//   - updated_by / updated_by_api_key_id — кто изменил последним (не оба сразу);
//   - составной ключ (project_id, id) — цель ссылок «Обране» и закреплённых своего проекта.
//   Удаление ключа API (тестовые ключи seed) уносит его фильтры: обнулить владельца нельзя,
//   а у правки «кто менял» только обнуляется ключ. Отзыв ключа строку ключа не удаляет —
//   его фильтры остаются.
// - filter_favorite — «Обране» пользователя: по kind ровно одна цель — фильтр, человек
//   (участник проекта) или команда; удаление цели уносит строку.
// - filter_pin — закреплённые фильтры пользователя (ответ 5); удаление фильтра уносит строку.
// - stage.rotting_days — срок неактивности этапа «Неактивна (днів)», 1…3650; null — выключено
//   (ответ 2). Стартовые воронки пресетов создаются без него.
// - Изоляция проектов — RLS project_isolation, как у остальных таблиц проекта. Роль приложения
//   получает на новые таблицы select, insert, update, delete; на saved_filter и stage у неё
//   права на всю таблицу (0014, 0008), они покрывают и новые столбцы.
//
// Списки значений повторяют packages/shared/src/saved-filters (SAVED_FILTER_TYPES,
// BUILTIN_FILTER_KEYS, FILTER_FAVORITE_KINDS, STAGE_ROTTING_DAYS_*): миграция не импортирует
// packages/shared. Новое значение — новой миграцией.
//
// Откат удаляет то, чего схема 0014 не вмещает: фильтры ключей, встроенные и фильтры задач.
// Фильтры пользователей сделок, контактов и организаций остаются.

const ENTITIES = ['deals', 'contacts', 'organizations', 'tasks']
const ENTITIES_BEFORE = ['deals', 'contacts', 'organizations']
const BUILTIN_KEYS = ['open_without_tasks', 'lost', 'stale', 'older_than_3_months']
const FAVORITE_KINDS = ['filter', 'user', 'team']
const ROTTING_DAYS_MIN = 1
const ROTTING_DAYS_MAX = 3650

const projectTables = ['filter_favorite', 'filter_pin'] as const

const literals = (values: readonly string[]) => sql.join(values.map((v) => sql.lit(v)))

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table saved_filter
      drop constraint saved_filter_entity_check,
      add constraint saved_filter_entity_check check (entity in (${literals(ENTITIES)})),
      alter column owner_id drop not null,
      add column api_key_id uuid,
      add column builtin_key text,
      add column source_pipedrive_id integer,
      add column updated_by text,
      add column updated_by_api_key_id uuid,
      add constraint saved_filter_project_id_key unique (project_id, id),
      add constraint saved_filter_api_key_fkey foreign key (project_id, api_key_id)
        references api_key (project_id, id) on delete cascade,
      add constraint saved_filter_updated_by_fkey foreign key (updated_by) references "user" (id),
      add constraint saved_filter_updated_by_api_key_fkey
        foreign key (project_id, updated_by_api_key_id) references api_key (project_id, id)
        on delete set null (updated_by_api_key_id),
      add constraint saved_filter_builtin_key_values
        check (builtin_key in (${literals(BUILTIN_KEYS)})),
      add constraint saved_filter_one_owner
        check (num_nonnulls(owner_id, api_key_id, builtin_key) = 1),
      add constraint saved_filter_builtin_project
        check (builtin_key is null or visibility = 'project'),
      add constraint saved_filter_api_key_visibility
        check (api_key_id is null or visibility in ('personal', 'project')),
      add constraint saved_filter_pipedrive_id_positive check (source_pipedrive_id > 0),
      add constraint saved_filter_one_editor
        check (num_nonnulls(updated_by, updated_by_api_key_id) <= 1)
  `.execute(db)
  await sql`
    create unique index saved_filter_builtin_once on saved_filter (project_id, entity, builtin_key)
      where builtin_key is not null
  `.execute(db)
  await sql`
    create unique index saved_filter_pipedrive_once
      on saved_filter (project_id, entity, source_pipedrive_id)
      where source_pipedrive_id is not null
  `.execute(db)
  // Поиск по названию (`q` в GET /v1/filters) в проекте и сущности.
  await sql`
    create index saved_filter_name_idx on saved_filter (project_id, entity, lower(name))
  `.execute(db)
  // Фильтры ключа: видимость ключом и отчёт администратора по ключу (тикет 04).
  await sql`
    create index saved_filter_api_key_idx on saved_filter (project_id, api_key_id)
      where api_key_id is not null
  `.execute(db)

  await sql`
    create table filter_favorite (
      id uuid primary key default gen_random_uuid(),
      project_id uuid not null references project (id) on delete cascade,
      user_id text not null,
      kind text not null,
      saved_filter_id uuid,
      target_user_id text,
      team_id uuid,
      sort integer not null default 0,
      created_at timestamptz not null default now(),
      constraint filter_favorite_kind_values check (kind in (${literals(FAVORITE_KINDS)})),
      constraint filter_favorite_target check (
        (kind = 'filter' and saved_filter_id is not null
          and num_nonnulls(target_user_id, team_id) = 0)
        or (kind = 'user' and target_user_id is not null
          and num_nonnulls(saved_filter_id, team_id) = 0)
        or (kind = 'team' and team_id is not null
          and num_nonnulls(saved_filter_id, target_user_id) = 0)
      ),
      -- Пустые цели других видов равны друг другу: одна цель — одна строка у пользователя.
      constraint filter_favorite_target_once unique nulls not distinct
        (project_id, user_id, kind, saved_filter_id, target_user_id, team_id),
      constraint filter_favorite_user_fkey foreign key (project_id, user_id)
        references project_member (project_id, user_id) on delete cascade,
      constraint filter_favorite_saved_filter_fkey foreign key (project_id, saved_filter_id)
        references saved_filter (project_id, id) on delete cascade,
      constraint filter_favorite_target_user_fkey foreign key (project_id, target_user_id)
        references project_member (project_id, user_id) on delete cascade,
      constraint filter_favorite_team_fkey foreign key (project_id, team_id)
        references team (project_id, id) on delete cascade
    )
  `.execute(db)
  // Удаление фильтра и команды ищет их строки «Обране» (каскад).
  await sql`
    create index filter_favorite_saved_filter_idx on filter_favorite (saved_filter_id)
      where saved_filter_id is not null
  `.execute(db)
  await sql`
    create index filter_favorite_team_idx on filter_favorite (team_id) where team_id is not null
  `.execute(db)
  await sql`
    create index filter_favorite_target_user_idx on filter_favorite (project_id, target_user_id)
      where target_user_id is not null
  `.execute(db)

  await sql`
    create table filter_pin (
      id uuid primary key default gen_random_uuid(),
      project_id uuid not null references project (id) on delete cascade,
      user_id text not null,
      saved_filter_id uuid not null,
      sort integer not null default 0,
      created_at timestamptz not null default now(),
      constraint filter_pin_once unique (project_id, user_id, saved_filter_id),
      constraint filter_pin_user_fkey foreign key (project_id, user_id)
        references project_member (project_id, user_id) on delete cascade,
      constraint filter_pin_saved_filter_fkey foreign key (project_id, saved_filter_id)
        references saved_filter (project_id, id) on delete cascade
    )
  `.execute(db)
  await sql`create index filter_pin_saved_filter_idx on filter_pin (saved_filter_id)`.execute(db)

  for (const table of projectTables) {
    await sql`alter table ${sql.table(table)} enable row level security`.execute(db)
    await sql`
      create policy project_isolation on ${sql.table(table)}
        using (project_id = nullif(current_setting('app.project_id', true), '')::uuid)
        with check (project_id = nullif(current_setting('app.project_id', true), '')::uuid)
    `.execute(db)
    await sql`grant select, insert, update, delete on ${sql.table(table)} to alpi_app`.execute(db)
  }
  await sql`
    alter table stage
      add column rotting_days integer,
      add constraint stage_rotting_days_range
        check (rotting_days between ${sql.lit(ROTTING_DAYS_MIN)} and ${sql.lit(ROTTING_DAYS_MAX)})
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`alter table stage drop column rotting_days`.execute(db)
  for (const table of [...projectTables].reverse()) {
    await sql`drop table ${sql.table(table)}`.execute(db)
  }
  await sql`
    delete from saved_filter where owner_id is null or entity not in (${literals(ENTITIES_BEFORE)})
  `.execute(db)
  await sql`drop index saved_filter_api_key_idx`.execute(db)
  await sql`drop index saved_filter_name_idx`.execute(db)
  await sql`drop index saved_filter_pipedrive_once`.execute(db)
  await sql`drop index saved_filter_builtin_once`.execute(db)
  await sql`
    alter table saved_filter
      drop constraint saved_filter_one_editor,
      drop constraint saved_filter_pipedrive_id_positive,
      drop constraint saved_filter_api_key_visibility,
      drop constraint saved_filter_builtin_project,
      drop constraint saved_filter_one_owner,
      drop constraint saved_filter_builtin_key_values,
      drop constraint saved_filter_updated_by_api_key_fkey,
      drop constraint saved_filter_updated_by_fkey,
      drop constraint saved_filter_api_key_fkey,
      drop constraint saved_filter_project_id_key,
      drop column updated_by_api_key_id,
      drop column updated_by,
      drop column source_pipedrive_id,
      drop column builtin_key,
      drop column api_key_id,
      alter column owner_id set not null,
      drop constraint saved_filter_entity_check,
      add constraint saved_filter_entity_check check (entity in (${literals(ENTITIES_BEFORE)}))
  `.execute(db)
}
