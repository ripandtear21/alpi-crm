import { type Kysely, sql } from 'kysely'

// Задачи сделки не в корзине — для условий фильтра сделок по задачам (тикет crm-filters/03):
// «Остання задача», счётчики задач и поля задачи `task.*` — подзапросы по всем задачам сделки, а
// не только по невыполненным (их держит частичный индекс task_deal_open_idx, 0036_tasks). Без
// этого индекса подзапрос на каждую сделку читал все задачи проекта.

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create index task_deal_idx on task (project_id, deal_id) where deleted_at is null
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop index task_deal_idx`.execute(db)
}
