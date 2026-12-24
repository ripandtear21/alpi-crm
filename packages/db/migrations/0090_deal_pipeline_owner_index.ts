import { type Kysely, sql } from 'kysely'

// Индекс сделок по воронке и ответственному (тикет crm-build/33): видимые сделки роли со списком воронок.
// Поиск такой роли идёт от её сделок (apps/api/src/search/visible-deals.ts), а без индекса ради двух
// тысяч сделок малой воронки база читала всю таблицу. Числа до и после — в «Результате» тикета.
//
// - Построение держит запись в deal: чтение идёт, создание и правка сделок ждут.
// - Откат: индекс уходит, данные не меняются.

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create index deal_pipeline_owner_idx on deal (project_id, pipeline_id, owner_id)
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop index deal_pipeline_owner_idx`.execute(db)
}
