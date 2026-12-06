import { type Kysely, sql } from 'kysely'

// Владелец контакта и организации (тикет crm-pipedrive-look/46; .scratch/crm-pipedrive-look/spec.md,
// «Модель данных» — владелец контакта и организации; GLOSSARY.md — «Владелец контакта»,
// «Владелец организации»).
//
// - contact.owner_id, organization.owner_id — менеджер, за которым числится запись, как
//   «Владелец» персоны и организации в Pipedrive; null — владельца нет. На охват видимости не
//   влияет: охват контактов по-прежнему считается от created_by (apps/api/src/contacts/scope.ts).
// - Владелец — участник этого же проекта: составной внешний ключ (project_id, owner_id) на
//   project_member, как у deal.owner_id (0010_deals). Участник другого проекта владельцем не
//   встанет и в обход API. Что участие действующее (не отключено), проверяет API — как у сделки.
// - Индексы (project_id, owner_id) — условие фильтра «Власник» и проверка ключа при удалении
//   участия.
// - Роль приложения задаёт owner_id при вставке и меняет его; других прав не добавляется.

const TABLES = ['contact', 'organization'] as const

export async function up(db: Kysely<unknown>): Promise<void> {
  for (const table of TABLES) {
    await sql`
      alter table ${sql.table(table)}
        add column owner_id text,
        add constraint ${sql.id(`${table}_owner_fkey`)} foreign key (project_id, owner_id)
          references project_member (project_id, user_id)
    `.execute(db)
    await sql`
      create index ${sql.id(`${table}_owner_idx`)} on ${sql.table(table)} (project_id, owner_id)
    `.execute(db)
    await sql`grant insert (owner_id), update (owner_id) on ${sql.table(table)} to alpi_app`.execute(
      db,
    )
  }
}

export async function down(db: Kysely<unknown>): Promise<void> {
  // Ключ, индекс и права на столбец уходят вместе со столбцом.
  for (const table of TABLES) {
    await sql`alter table ${sql.table(table)} drop column owner_id`.execute(db)
  }
}
