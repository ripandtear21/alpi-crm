import { type Kysely, sql } from 'kysely'

// Воронка и выбор меню «Фільтр» канбана за пользователем в проекте (тикет crm-pipedrive-look/13;
// решение владельца 2026-12-04 по вопросу 7 .scratch/crm-pipedrive-look/spec.md): на другом
// компьютере открывается свой канбан, как в Pipedrive. Таблица — view_setting (0045).
//
// - deal_kanban_pipeline_id — воронка канбана; null — не выбиралась. Ключ на pipeline по
//   (project_id, id): воронка только своего проекта; удалённая воронка обнуляет только этот
//   столбец. Архивную API читает как отсутствие значения.
// - deal_kanban_selection — выбор канбана в тех же параметрах, что в адресе (`filter_id`,
//   `owner`, `team`, `q`, `filter`, `closed`), объект строк; null — не выбирался. Форму
//   параметров проверяет API (apps/api/src/view-settings), база — только что это объект.
// - Сортировка (deal_kanban_sort_*) остаётся обязательной: строка, созданная ради воронки,
//   получает сортировку по умолчанию — то же, что строки нет.
// - Роль приложения: вставка и правка новых столбцов.

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table view_setting
      add column deal_kanban_pipeline_id uuid,
      add column deal_kanban_selection jsonb,
      add constraint view_setting_kanban_pipeline_fkey
        foreign key (project_id, deal_kanban_pipeline_id)
        references pipeline (project_id, id) on delete set null (deal_kanban_pipeline_id),
      add constraint view_setting_kanban_selection_object
        check (deal_kanban_selection is null or jsonb_typeof(deal_kanban_selection) = 'object')
  `.execute(db)
  await sql`
    grant insert (deal_kanban_pipeline_id, deal_kanban_selection) on view_setting to alpi_app
  `.execute(db)
  await sql`
    grant update (deal_kanban_pipeline_id, deal_kanban_selection) on view_setting to alpi_app
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table view_setting
      drop column deal_kanban_selection,
      drop column deal_kanban_pipeline_id
  `.execute(db)
}
