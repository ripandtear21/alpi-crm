import { type Kysely, sql } from 'kysely'

// Столбцы списка, сохранённые с фильтром (тикет crm-filters/23; .scratch/crm-filters/spec.md,
// «Модель данных», ответ 12): галочка «Зберегти вибрані стовпці з фільтром» редактора.
//
// - saved_filter.columns jsonb — набор и порядок столбцов списка (ключи — LIST_COLUMNS сущности,
//   `custom.<id>`, у задач — TASK_COLUMNS; packages/shared/src/saved-filters/columns.ts). Пусто
//   (null) — фильтр столбцы не меняет: так у всех фильтров до миграции и у стартовых.
// - Проверка базы: массив строк от 1 до 50 элементов (SAVED_FILTER_COLUMNS_MAX). Сами ключи
//   проверяет API: пользовательские поля меняются, проверкой базы их не удержать.
// - Права роли приложения уже есть: 0014_saved_filters выдала update и insert на всю таблицу.
// - Откат убирает столбец вместе с сохранёнными наборами.

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`alter table saved_filter add column columns jsonb`.execute(db)
  await sql`
    alter table saved_filter add constraint saved_filter_columns_shape check (
      columns is null or (
        jsonb_typeof(columns) = 'array'
        and jsonb_array_length(columns) between 1 and 50
        and not jsonb_path_exists(columns, '$[*] ? (@.type() != "string")')
      )
    )
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`alter table saved_filter drop column columns`.execute(db)
}
