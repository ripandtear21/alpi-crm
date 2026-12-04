import { type Kysely, sql } from 'kysely'

// Настройки вида пользователя в проекте (тикет crm-filters/24; .scratch/crm-filters/spec.md,
// ответ 13): выбор «Сортувати за» канбана сделок запоминается за пользователем на сервере, а не
// в браузере. Таблица — по образцу notification_setting (0038): строка на пользователя в
// проекте, строки нет — значение по умолчанию («Створено», новые сверху — DEFAULT_KANBAN_SORT в
// packages/shared/src/filters).
//
// - view_setting: `deal_kanban_sort_column` — поле сортировки канбана из KANBAN_SORT_COLUMNS
//   (packages/shared/src/filters), `deal_kanban_sort_direction` — asc | desc. Список полей
//   повторён проверкой базы: новое поле — новой миграцией.
// - Изоляция проектов — RLS, как у остальных таблиц проекта. «Только свои строки» внутри проекта
//   держит условие `user_id = текущий` в каждом запросе API (apps/api/src/view-settings), как у
//   notification_setting. Участник ушёл из проекта — строка уходит каскадом.
// - Роль приложения: чтение, вставка и правка сортировки.

const KANBAN_SORT_COLUMNS = [
  'nextTask',
  'title',
  'amount',
  'contact',
  'organization',
  'expectedCloseDate',
  'createdAt',
  'updatedAt',
  'doneTaskCount',
  'openTaskCount',
  'productCount',
  'owner',
]

const literals = (values: readonly string[]) => sql.join(values.map((v) => sql.lit(v)))

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table view_setting (
      project_id uuid not null references project (id) on delete cascade,
      user_id text not null,
      deal_kanban_sort_column text not null,
      deal_kanban_sort_direction text not null,
      updated_at timestamptz not null default now(),
      primary key (project_id, user_id),
      constraint view_setting_kanban_sort_column_values
        check (deal_kanban_sort_column in (${literals(KANBAN_SORT_COLUMNS)})),
      constraint view_setting_kanban_sort_direction_values
        check (deal_kanban_sort_direction in ('asc', 'desc')),
      constraint view_setting_member_fkey foreign key (project_id, user_id)
        references project_member (project_id, user_id) on delete cascade
    )
  `.execute(db)
  await sql`alter table view_setting enable row level security`.execute(db)
  await sql`
    create policy project_isolation on view_setting
      using (project_id = nullif(current_setting('app.project_id', true), '')::uuid)
      with check (project_id = nullif(current_setting('app.project_id', true), '')::uuid)
  `.execute(db)
  await sql`grant select on view_setting to alpi_app`.execute(db)
  await sql`
    grant insert (project_id, user_id, deal_kanban_sort_column, deal_kanban_sort_direction)
      on view_setting to alpi_app
  `.execute(db)
  await sql`
    grant update (deal_kanban_sort_column, deal_kanban_sort_direction, updated_at)
      on view_setting to alpi_app
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop table view_setting`.execute(db)
}
