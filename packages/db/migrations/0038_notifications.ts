import { type Kysely, sql } from 'kysely'

// Колокольчик CRM (тикет crm-tasks/11; .scratch/crm-tasks/spec.md, «Решено без владельца —
// подтвердить», пункт «Напоминание»): уведомления пользователя в проекте и его настройка
// «нагадувати за N хвилин».
//
// - notification — уведомление получателю (`user_id`, участник проекта):
//   - `task_reminder` — напоминание о задаче со временем: задача и начало, о котором напомнили
//     (`task_start_at`), автора нет. Уникальность (task_id, user_id, kind, task_start_at):
//     задача не напоминает дважды о том же начале, а после переноса на другое время — снова.
//   - `task_assigned` — «вам призначили задачу»: автор — пользователь или ключ API (ровно один),
//     начала нет. `count` > 1 — массовая передача «вам передали N задач» (тикет 09), тогда
//     задачи нет. NULL в task_start_at не равен другому NULL, поэтому уникальность не мешает
//     нескольким «призначили» об одной задаче.
//   Окончательное удаление задачи уносит её уведомления, удаление ключа API (тестовые ключи
//   seed, apps/api/src/seed/store.ts) — уведомления, где он автор: обнулить автора нельзя,
//   у «призначили» он обязателен. Хранятся 30 дней (очистка — фоновая задача API,
//   apps/api/src/notifications/purge.ts).
// - notification_setting — минуты напоминания пользователя в проекте (0, 5, 10, 15, 30, 60);
//   строки нет — 15 по умолчанию (DEFAULT_REMINDER_MINUTES в apps/api/src/notifications).
// - Изоляция проектов — RLS, как у остальных таблиц проекта. Получатель — не политика базы:
//   фоновая задача пишет напоминания всем участникам проекта, поэтому «только свои строки»
//   держит условие `user_id = текущий` в каждом запросе API (apps/api/src/notifications).
// - Роль приложения: notification — чтение, вставка по списку столбцов, правка только
//   `read_at`, удаление (очистка старше 30 дней); notification_setting — чтение, вставка и
//   правка минут.
//
// Списки значений ниже повторяют NOTIFICATION_KINDS и REMINDER_MINUTES из
// apps/api/src/notifications; новое значение — новой миграцией.

const projectTables = ['notification', 'notification_setting'] as const

const KINDS = ['task_reminder', 'task_assigned']
const REMINDER_MINUTES = [0, 5, 10, 15, 30, 60]

/** Столбцы уведомления, которые роль приложения задаёт при вставке. */
const NOTIFICATION_INSERTABLE = [
  'project_id',
  'user_id',
  'kind',
  'task_id',
  'count',
  'actor_user_id',
  'actor_api_key_id',
  'task_start_at',
]

const literals = (values: readonly (string | number)[]) => sql.join(values.map((v) => sql.lit(v)))

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table notification (
      id uuid primary key default gen_random_uuid(),
      project_id uuid not null references project (id) on delete cascade,
      user_id text not null,
      kind text not null,
      task_id uuid,
      count integer not null default 1,
      actor_user_id text references "user" (id),
      actor_api_key_id uuid,
      task_start_at timestamptz,
      created_at timestamptz not null default now(),
      read_at timestamptz,
      constraint notification_kind_values check (kind in (${literals(KINDS)})),
      constraint notification_count_positive check (count >= 1),
      -- Одна задача — счётчик 1; «передали N задач» — без задачи.
      constraint notification_task_or_count check (
        (task_id is not null and count = 1) or (task_id is null and count > 1)
      ),
      constraint notification_reminder_shape check (
        kind <> 'task_reminder' or (
          task_id is not null
          and task_start_at is not null
          and num_nonnulls(actor_user_id, actor_api_key_id) = 0
        )
      ),
      constraint notification_assigned_shape check (
        kind <> 'task_assigned' or (
          task_start_at is null and num_nonnulls(actor_user_id, actor_api_key_id) = 1
        )
      ),
      constraint notification_recipient_fkey foreign key (project_id, user_id)
        references project_member (project_id, user_id) on delete cascade,
      constraint notification_task_fkey foreign key (project_id, task_id)
        references task (project_id, id) on delete cascade,
      constraint notification_api_key_fkey foreign key (project_id, actor_api_key_id)
        references api_key (project_id, id) on delete cascade
    )
  `.execute(db)
  // Напоминание о том же начале задачи — один раз (фоновая задача: on conflict do nothing).
  await sql`
    create unique index notification_reminder_once
      on notification (task_id, user_id, kind, task_start_at)
  `.execute(db)
  // Колокольчик: свои уведомления, новые сверху, курсор (created_at, id).
  await sql`
    create index notification_recipient_idx
      on notification (project_id, user_id, created_at desc, id desc)
  `.execute(db)
  // Число непрочитанных — каждые 30 секунд у каждого открытого окна.
  await sql`
    create index notification_unread_idx on notification (project_id, user_id)
      where read_at is null
  `.execute(db)
  // Очистка старше 30 дней.
  await sql`
    create index notification_created_idx on notification (project_id, created_at)
  `.execute(db)

  await sql`
    create table notification_setting (
      project_id uuid not null references project (id) on delete cascade,
      user_id text not null,
      reminder_minutes integer not null default 15,
      updated_at timestamptz not null default now(),
      primary key (project_id, user_id),
      constraint notification_setting_minutes_values
        check (reminder_minutes in (${literals(REMINDER_MINUTES)})),
      constraint notification_setting_member_fkey foreign key (project_id, user_id)
        references project_member (project_id, user_id) on delete cascade
    )
  `.execute(db)

  for (const table of projectTables) {
    await sql`alter table ${sql.table(table)} enable row level security`.execute(db)
    await sql`
      create policy project_isolation on ${sql.table(table)}
        using (project_id = nullif(current_setting('app.project_id', true), '')::uuid)
        with check (project_id = nullif(current_setting('app.project_id', true), '')::uuid)
    `.execute(db)
  }
  await sql`grant select, delete on notification to alpi_app`.execute(db)
  await sql
    .raw(`grant insert (${NOTIFICATION_INSERTABLE.join(', ')}) on notification to alpi_app`)
    .execute(db)
  await sql`grant update (read_at) on notification to alpi_app`.execute(db)
  await sql`grant select on notification_setting to alpi_app`.execute(db)
  await sql`
    grant insert (project_id, user_id, reminder_minutes) on notification_setting to alpi_app
  `.execute(db)
  await sql`
    grant update (reminder_minutes, updated_at) on notification_setting to alpi_app
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  for (const table of [...projectTables].reverse()) {
    await sql`drop table ${sql.table(table)}`.execute(db)
  }
}
