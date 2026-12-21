import { type Kysely, sql } from 'kysely'

// Регистрации проекта по времени прихода — для выгрузки за период `GET /v1/registrations`
// (тикет crm-integrations-api/03): порядок и курсор — (created_at, id). Прежние индексы 0028
// начинаются со сделки и контакта, поэтому выгрузка читала бы и сортировала все регистрации
// проекта на каждой странице.

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create index registration_created_idx on registration (project_id, created_at, id)
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop index registration_created_idx`.execute(db)
}
