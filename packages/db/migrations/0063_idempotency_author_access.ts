import { type Kysely, sql } from 'kysely'

// Права автора в записи `Idempotency-Key` (тикет crm-integrations-api/23;
// apps/api/src/http/idempotency.ts): повтор отдаёт сохранённый ответ 2xx, только если у автора
// сейчас не меньше прав, чем при первом запросе.
//
// - `author_access` — права роли автора на момент первого запроса, без id и названия роли:
//   `{ "isAdmin": true }` у администратора, `{ "isAdmin": false, "permissions": … }` у остальных
//   (RolePermissions из packages/shared). Секретов в нём нет.
// - null — прав нет: ответ с ошибкой, запрос ещё выполняется или запись сделана до этой
//   миграции. Ответ 2xx без прав повтору не отдаётся (403), запрос заново не выполняется.
// - Политика project_isolation таблицы (0020_idempotency) — прежняя: она действует на строки, а
//   не на столбцы. Право на изменение у роли приложения — по столбцам, поэтому новый столбец
//   добавлен к нему явно.

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table idempotency_record
      add column author_access jsonb
        check (author_access is null or jsonb_typeof(author_access) = 'object')
  `.execute(db)
  await sql`grant update (author_access) on idempotency_record to alpi_app`.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`alter table idempotency_record drop column author_access`.execute(db)
}
