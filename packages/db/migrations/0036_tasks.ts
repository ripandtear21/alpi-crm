import { type Kysely, sql } from 'kysely'

// Задачи, типы задач и люди задачи (тикет crm-tasks/01; .scratch/crm-tasks/spec.md, «Модель
// данных» и «Решено без владельца — подтвердить»; GLOSSARY.md — «Задача»).
//
// - task_type — справочник проекта: название (1–80, уникально без учёта регистра среди
//   неархивных типов проекта), значок — ключ icon_key Pipedrive из набора TASK_TYPE_ICONS
//   (packages/shared/src/tasks), порядок. Не удаляется — архив: архивный тип остаётся у старых
//   задач.
// - task — задача проекта. Тип, ответственный (участник проекта), сделка, организация и ключ
//   API — того же проекта: составные внешние ключи (project_id, …), как у сделки в 0010_deals.
//   Дата и время — в часовом поясе проекта; без start_time — задача на день; end_date обязателен
//   (у задачи на день — та же дата), конец не раньше начала. Длительность не хранится.
//   result — только у выполненной; автор — ровно один: пользователь или ключ API.
// - task_contact — люди задачи; строки заменяются удалением и вставкой.
// - Корзина — как у заметок (0033, 0034): deleted_at, кто положил — пользователь или ключ API.
//   Окончательное удаление — обычный DELETE роли приложения; триггер task_history_purge стирает
//   историю задачи (change_log, вид 'task') вслед за строкой: id задачи роль приложения не задаёт,
//   поэтому строку без истории с прежним id не вставить.
// - Окончательное удаление сделки уносит её задачи (как заметки); организации — обнуляет
//   organization_id задачи; контакта — удаляет его строку task_contact.
// - Роль приложения: task_type — чтение, вставка и правка по списку столбцов, без удаления;
//   task — чтение, удаление, вставка и правка по списку столбцов (не id, не проект, не автор);
//   task_contact — чтение, вставка, удаление.
//
// Списки значений ниже повторяют TASK_PRIORITIES, TASK_BUSY_VALUES, TASK_RESULTS и
// TASK_TYPE_ICONS из @alpi/shared; новое значение — новой миграцией.

const projectTables = ['task_type', 'task', 'task_contact'] as const

const TYPE_ICONS = [
  'call',
  'meeting',
  'task',
  'deadline',
  'email',
  'lunch',
  'bell',
  'tool',
  'finish',
  'suitcase',
  'bubble',
  'linegraph',
]
const PRIORITIES = ['low', 'medium', 'high']
const BUSY_VALUES = ['busy', 'free']
const RESULTS = [
  'connected',
  'voicemail',
  'no_answer',
  'completed',
  'rescheduled',
  'no_show',
  'cancelled',
]

/** Столбцы типа задачи, которые роль приложения задаёт при вставке. */
const TYPE_INSERTABLE = ['project_id', 'name', 'icon', 'sort']
/** Столбцы типа задачи, которые роль приложения может менять. */
const TYPE_UPDATABLE = ['name', 'icon', 'sort', 'archived_at']

/** Данные задачи: задаются при вставке и меняются правкой. */
const TASK_DATA = [
  'type_id',
  'subject',
  'start_date',
  'start_time',
  'end_date',
  'end_time',
  'priority',
  'busy',
  'note',
  'owner_id',
  'deal_id',
  'organization_id',
  'done_at',
  'done_by',
  'result',
]
const TASK_INSERTABLE = ['project_id', ...TASK_DATA, 'created_by', 'api_key_id']
const TASK_UPDATABLE = [
  ...TASK_DATA,
  'updated_at',
  'deleted_at',
  'deleted_by',
  'deleted_by_api_key_id',
]

/** `'a', 'b'` — литералы списка для проверки `in (...)`. */
const literals = (values: readonly string[]) => sql.join(values.map((v) => sql.lit(v)))

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table task_type (
      id uuid primary key default gen_random_uuid(),
      project_id uuid not null references project (id) on delete cascade,
      name text not null,
      icon text not null,
      sort integer not null default 0,
      archived_at timestamptz,
      created_at timestamptz not null default now(),
      unique (project_id, id),
      constraint task_type_name_valid check (btrim(name) <> '' and char_length(name) <= 80),
      constraint task_type_icon_values check (icon in (${literals(TYPE_ICONS)}))
    )
  `.execute(db)
  await sql`
    create unique index task_type_name_active on task_type (project_id, lower(name))
      where archived_at is null
  `.execute(db)

  await sql`
    create table task (
      id uuid primary key default gen_random_uuid(),
      project_id uuid not null references project (id) on delete cascade,
      type_id uuid not null,
      subject text not null,
      start_date date not null,
      -- null — задача на день.
      start_time time,
      end_date date not null,
      end_time time,
      priority text,
      busy text not null default 'busy',
      note text,
      owner_id text not null,
      deal_id uuid,
      organization_id uuid,
      done_at timestamptz,
      -- Кто отметил выполненной; null — ключ API или неизвестно. Пользователей не удаляют.
      done_by text references "user" (id),
      result text,
      created_by text references "user" (id),
      api_key_id uuid,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      deleted_at timestamptz,
      deleted_by text references "user" (id),
      deleted_by_api_key_id uuid,
      unique (project_id, id),
      constraint task_subject_valid check (btrim(subject) <> '' and char_length(subject) <= 255),
      constraint task_note_valid check (char_length(note) <= 20000),
      constraint task_priority_values check (priority in (${literals(PRIORITIES)})),
      constraint task_busy_values check (busy in (${literals(BUSY_VALUES)})),
      constraint task_result_values check (result in (${literals(RESULTS)})),
      constraint task_end_time_needs_start_time check (end_time is null or start_time is not null),
      constraint task_end_after_start check (
        end_date > start_date
        or (end_date = start_date and (end_time is null or end_time >= start_time))
      ),
      constraint task_result_only_done check (result is null or done_at is not null),
      constraint task_done_by_only_done check (done_by is null or done_at is not null),
      constraint task_one_creator check (num_nonnulls(created_by, api_key_id) = 1),
      constraint task_deleted_by_in_trash check (deleted_by is null or deleted_at is not null),
      constraint task_deleted_by_api_key_in_trash check (
        deleted_by_api_key_id is null or (deleted_at is not null and deleted_by is null)
      ),
      constraint task_type_fkey foreign key (project_id, type_id)
        references task_type (project_id, id),
      constraint task_owner_fkey foreign key (project_id, owner_id)
        references project_member (project_id, user_id),
      constraint task_deal_fkey foreign key (project_id, deal_id)
        references deal (project_id, id) on delete cascade,
      constraint task_organization_fkey foreign key (project_id, organization_id)
        references organization (project_id, id) on delete set null (organization_id),
      constraint task_api_key_fkey foreign key (project_id, api_key_id)
        references api_key (project_id, id),
      constraint task_deleted_by_api_key_fkey foreign key (project_id, deleted_by_api_key_id)
        references api_key (project_id, id)
    )
  `.execute(db)
  // Экран «Задачі» и календарь: задачи ответственного по дате.
  await sql`
    create index task_owner_start_idx on task (project_id, owner_id, start_date)
  `.execute(db)
  // Метка «следующая задача» сделки: невыполненные задачи не в корзине.
  await sql`
    create index task_deal_open_idx on task (project_id, deal_id)
      where done_at is null and deleted_at is null
  `.execute(db)
  // Корзина проекта — как note_trash_idx (0033_note_file_trash).
  await sql`
    create index task_trash_idx on task (project_id, deleted_at desc, id desc)
      where deleted_at is not null
  `.execute(db)

  await sql`
    create table task_contact (
      project_id uuid not null references project (id) on delete cascade,
      task_id uuid not null,
      contact_id uuid not null,
      primary key (task_id, contact_id),
      constraint task_contact_task_fkey foreign key (project_id, task_id)
        references task (project_id, id) on delete cascade,
      constraint task_contact_contact_fkey foreign key (project_id, contact_id)
        references contact (project_id, id) on delete cascade
    )
  `.execute(db)
  // «Фокус» карточки контакта и каскад при окончательном удалении контакта.
  await sql`
    create index task_contact_contact_idx on task_contact (project_id, contact_id)
  `.execute(db)

  // История задачи уходит вслед за строкой: окончательное удаление из корзины, каскад при
  // окончательном удалении сделки и проекта. У роли приложения нет DELETE на change_log.
  await sql`
    create function task_history_purge() returns trigger
      language plpgsql
      security definer
      set search_path = pg_catalog, pg_temp
    as $$
    begin
      delete from public.change_log l
        where l.project_id = old.project_id
          and l.entity_type = 'task'
          and l.entity_id = old.id;
      return null;
    end
    $$
  `.execute(db)
  await sql`revoke all on function task_history_purge() from public`.execute(db)
  await sql`
    create trigger task_history_purge after delete on task
      for each row execute function task_history_purge()
  `.execute(db)

  for (const table of projectTables) {
    await sql`alter table ${sql.table(table)} enable row level security`.execute(db)
    await sql`
      create policy project_isolation on ${sql.table(table)}
        using (project_id = nullif(current_setting('app.project_id', true), '')::uuid)
        with check (project_id = nullif(current_setting('app.project_id', true), '')::uuid)
    `.execute(db)
  }
  await sql`grant select on task_type to alpi_app`.execute(db)
  await sql.raw(`grant insert (${TYPE_INSERTABLE.join(', ')}) on task_type to alpi_app`).execute(db)
  await sql.raw(`grant update (${TYPE_UPDATABLE.join(', ')}) on task_type to alpi_app`).execute(db)
  await sql`grant select, delete on task to alpi_app`.execute(db)
  await sql.raw(`grant insert (${TASK_INSERTABLE.join(', ')}) on task to alpi_app`).execute(db)
  await sql.raw(`grant update (${TASK_UPDATABLE.join(', ')}) on task to alpi_app`).execute(db)
  await sql`grant select, insert, delete on task_contact to alpi_app`.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  // drop table не вызывает триггер удаления: историю задач стираем сами.
  await sql`delete from change_log where entity_type = 'task'`.execute(db)
  for (const table of [...projectTables].reverse()) {
    await sql`drop table ${sql.table(table)}`.execute(db)
  }
  await sql`drop function task_history_purge()`.execute(db)
}
