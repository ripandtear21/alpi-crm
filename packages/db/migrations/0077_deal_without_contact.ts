import { type Kysely, sql } from 'kysely'

// Сделка без контакта (тикет crm-deals/20; решение владельца 2026-12-24,
// .scratch/crm-mvp/spec.md, 13.0.5, пункт 5).
//
// - deal.primary_contact_id бывает пустым: сделка на компанию или только с названием. Прежние
//   данные не меняются, таблица не переписывается.
// - deal.trashed_contact_id — контакт, который был основным и ушёл в корзину, а сделка осталась без
//   него. По нему восстановление возвращает контакт сделке (apps/api/src/deals/dependents.ts), если
//   за это время не поставили другой. Контакт стёрт окончательно — ссылку очищает внешний ключ.
//   Ссылка — только на контакт своего проекта (составной ключ, как у primary_contact_id).
//   API эту ссылку не показывает. Открывает она только контакт в корзине — тому, кто видит сделку
//   (apps/api/src/contacts/scope.ts): иначе удаливший не смог бы его вернуть.
// - Изоляция проектов — прежняя политика строк deal; роли приложения — UPDATE нового столбца.
// - Откат: пока есть сделки без контакта или с запомненным контактом, отказ с их числом, данные не
//   меняются.

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table deal
      alter column primary_contact_id drop not null,
      add column trashed_contact_id uuid,
      add constraint deal_trashed_contact_fkey foreign key (project_id, trashed_contact_id)
        references contact (project_id, id) on delete set null (trashed_contact_id)
  `.execute(db)
  await sql`
    create index deal_trashed_contact_idx on deal (project_id, trashed_contact_id)
      where trashed_contact_id is not null
  `.execute(db)
  await sql`grant update (trashed_contact_id) on deal to alpi_app`.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  // Без записи в сделки до конца миграции: иначе такая сделка могла бы появиться после подсчёта.
  await sql`lock table deal in share row exclusive mode`.execute(db)
  const { rows } = await sql<{ without: number; remembered: number }>`
    select
      count(*) filter (where primary_contact_id is null)::int as without,
      count(*) filter (where trashed_contact_id is not null)::int as remembered
    from deal
  `.execute(db)
  const { without = 0, remembered = 0 } = rows[0] ?? {}
  if (without > 0 || remembered > 0) {
    throw new Error(
      `откат 0077_deal_without_contact невозможен: сделок без контакта — ${without}, с запомненным контактом из корзины — ${remembered}. Укажите сделкам контакт; данные не изменены.`,
    )
  }
  await sql`drop index deal_trashed_contact_idx`.execute(db)
  await sql`
    alter table deal
      drop column trashed_contact_id,
      alter column primary_contact_id set not null
  `.execute(db)
}
