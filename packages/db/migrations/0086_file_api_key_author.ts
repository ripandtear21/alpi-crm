import { type Kysely, sql } from 'kysely'

// Ключ API — автор файла и тот, кто убрал запись в корзину (тикет crm-integrations-api/30).
//
// - file: автор — пользователь (author_id) или ключ API проекта (author_api_key_id), ровно один из
//   двух (проверка file_one_author) — как у заметки (0023). Прежние файлы не меняются: их автор —
//   пользователь.
// - file, deal, contact, organization: deleted_by_api_key_id — ключ, убравший запись в корзину, как
//   у заметки (0034) и задачи (0036): заполнен только в корзине и не вместе с deleted_by.
// - Ключ — того же проекта, что запись (составной внешний ключ); строки ключа не удаляются, отзыв
//   ставит отметку, поэтому ссылка на автора не рвётся.
// - Изоляция проектов — прежние политики строк; роли приложения — только новые столбцы.
// - idempotency_record.fingerprint: роль приложения дописывает отпечаток после загрузки файла —
//   тело идёт потоком, и его хэш до конца потока не известен (apps/api/src/http/idempotency.ts).
// - Откат: пока есть файлы ключей, отказ с их числом, данные не меняются — автора-пользователя у них
//   нет. У записей в корзине откат забывает, какой ключ их убрал: такая запись станет похожа на
//   убранную синхронизацией с Pipedrive, и лид или сделку той же версии синхронизация вернёт.

const trashed = ['file', 'deal', 'contact', 'organization'] as const

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table file
      alter column author_id drop not null,
      add column author_api_key_id uuid,
      add constraint file_author_api_key_fkey foreign key (project_id, author_api_key_id)
        references api_key (project_id, id),
      add constraint file_one_author check (num_nonnulls(author_id, author_api_key_id) = 1)
  `.execute(db)
  await sql`grant insert (author_api_key_id) on file to alpi_app`.execute(db)

  for (const table of trashed) {
    await sql`
      alter table ${sql.table(table)}
        add column deleted_by_api_key_id uuid,
        add constraint ${sql.raw(`${table}_deleted_by_api_key_fkey`)}
          foreign key (project_id, deleted_by_api_key_id) references api_key (project_id, id),
        add constraint ${sql.raw(`${table}_deleted_by_api_key_in_trash`)}
          check (deleted_by_api_key_id is null or (deleted_at is not null and deleted_by is null))
    `.execute(db)
    await sql`grant update (deleted_by_api_key_id) on ${sql.table(table)} to alpi_app`.execute(db)
  }

  await sql`grant update (fingerprint) on idempotency_record to alpi_app`.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  // Без записи в файлы до конца миграции: иначе файл ключа мог бы появиться после подсчёта.
  await sql`lock table file in share row exclusive mode`.execute(db)
  const { rows } = await sql<{ count: number }>`
    select count(*)::int as count from file where author_api_key_id is not null
  `.execute(db)
  const count = rows[0]?.count ?? 0
  if (count > 0) {
    throw new Error(
      `откат 0086_file_api_key_author невозможен: файлов, приложенных ключами API, — ${count}. Удалите их окончательно; данные не изменены.`,
    )
  }
  await sql`revoke update (fingerprint) on idempotency_record from alpi_app`.execute(db)
  // Права на столбцы, внешние ключи и проверки уходят вместе со столбцами.
  for (const table of [...trashed].reverse()) {
    await sql`alter table ${sql.table(table)} drop column deleted_by_api_key_id`.execute(db)
  }
  await sql`
    alter table file
      drop column author_api_key_id,
      alter column author_id set not null
  `.execute(db)
}
