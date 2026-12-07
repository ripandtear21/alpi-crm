import { type Kysely, sql } from 'kysely'

// Колонки списков сделок, контактов, организаций и задач за пользователем в проекте (тикет
// crm-pipedrive-look/14): выбор колонок хранится на сервере, а не в браузере, — на другом
// компьютере открывается тот же набор. Таблица — view_setting (0045).
//
// - list_columns — объект `{ deals?, contacts?, organizations?, tasks? }`: у каждого списка —
//   упорядоченный массив ключей колонок (строки); ключа нет — колонки по умолчанию. Пустой
//   объект — ни один список не настроен.
// - Ключи колонок (LIST_COLUMNS, TASK_COLUMNS, `custom.<id>`), их число (до 100) и повторы
//   проверяет API (apps/api/src/view-settings); база — только форму: объект с известными
//   списками, у каждого — массив строк.
// - Роль приложения: вставка и правка нового столбца.

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table view_setting
      add column list_columns jsonb not null default '{}'::jsonb,
      add constraint view_setting_list_columns_shape check (
        jsonb_typeof(list_columns) = 'object'
        and (list_columns - array['deals', 'contacts', 'organizations', 'tasks']) = '{}'::jsonb
        and not jsonb_path_exists(list_columns, 'strict $.* ? (@.type() != "array")')
        and not jsonb_path_exists(list_columns, 'strict $.*[*] ? (@.type() != "string")')
      )
  `.execute(db)
  await sql`grant insert (list_columns) on view_setting to alpi_app`.execute(db)
  await sql`grant update (list_columns) on view_setting to alpi_app`.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`alter table view_setting drop column list_columns`.execute(db)
}
