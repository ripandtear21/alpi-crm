import { type Kysely, sql } from 'kysely'

// Дата создания сделки правится (тикет crm-deals/28; решение владельца 2026-12-24,
// .scratch/crm-mvp/spec.md, 13.0.5, пункт 15).
//
// - Роль приложения получает UPDATE столбца deal.created_at. Даты выигрыша и проигрыша она меняла и
//   раньше (0010_deals, DEAL_UPDATABLE).
// - INSERT этого столбца по-прежнему закрыт: сделка задним числом вставляется с now(), дату ставит
//   следующий UPDATE той же транзакции (apps/api/src/deals/deals.ts). Поэтому список столбцов
//   времени, которые пишет только загрузка Pipedrive (0059, SOURCE_TIMES), не меняется.
// - Остальные служебные столбцы (created_by, project_id, id) закрыты, как были. Строки чужого проекта
//   закрывает прежняя политика row-level security.
// - Откат забирает право; записанные даты остаются.

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`grant update (created_at) on deal to alpi_app`.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`revoke update (created_at) on deal from alpi_app`.execute(db)
}
