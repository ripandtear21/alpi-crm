import { type Kysely, sql } from 'kysely'

// Уведомление «ваш вход скинуто» (тикет crm-build/31): новый вид 'sign_in_reset' у notification.
// Автор — пользователь, который сбросил вход; задачи, начала и заявки нет, счётчик 1.
//
// Исходное состояние — после 0083_webinar_views_of_contact: к его видам и проверке
// notification_task_or_count добавлен этот; notification_repeat_shape прежняя (registration_id — только
// у повторной заявки).
//
// Там же — то, на чём держатся сброс входа и смена email:
//
// - accepted_code — принятые коды второго фактора (apps/api/src/auth/accepted-codes.ts): одним кодом
//   подтверждают одно действие. Таблица глобальная, без row-level security, как остальные таблицы входа
//   (0002_auth, 0064_sign_in_attempt). Самого кода в ней нет — только HMAC с ключом API.
// - external_link.source_email — email человека в Pipedrive при последнем сопоставлении, только у ссылок
//   `user` (apps/api/src/pipedrive-sync/users.ts): по нему видно, сменили email в CRM или в Pipedrive.
//   Таблица проектная, политика и права прежние (0001_project_isolation). До этой миграции email в CRM
//   сменить было нельзя, а сопоставляли по нему же: у прежних ссылок он тот же, что у учётной записи.
// - Уникальность email — тем же индексом, но частичным. Обычный уникальный столбец PostgreSQL считает
//   возможной целью внешнего ключа, и его смена ждёт каждую строку, которая ссылается на "user" (FOR
//   UPDATE против FOR KEY SHARE): заметку, сделку, сессию того же человека. А они ждут строку его
//   участия, которую держит смена email, — взаимная блокировка. Частичный индекс такой целью не бывает.
//
// Откат удаляет уведомления этого вида и принятые коды, возвращает проверки 0083 и прежнюю уникальность
// email. Сам сброс входа и журнал остаются.

const REPEAT = 'repeat_registration'
const RESET = 'sign_in_reset'
const KINDS = ['task_reminder', 'task_assigned', REPEAT]

const literals = (kinds: readonly string[]) => sql.join(kinds.map((kind) => sql.lit(kind)))

/** `alone` — виды без задачи со счётчиком 1. */
async function setChecks(
  db: Kysely<unknown>,
  { kinds, alone }: { kinds: readonly string[]; alone: readonly string[] },
): Promise<void> {
  await sql`
    alter table notification
      drop constraint notification_kind_values,
      add constraint notification_kind_values check (kind in (${literals(kinds)})),
      drop constraint notification_task_or_count,
      add constraint notification_task_or_count check (
        kind in (${literals(alone)})
        or (task_id is not null and count = 1) or (task_id is null and count > 1)
      )
  `.execute(db)
}

export async function up(db: Kysely<unknown>): Promise<void> {
  await setChecks(db, { kinds: [...KINDS, RESET], alone: [REPEAT, RESET] })
  await sql`
    alter table notification
      add constraint notification_sign_in_reset_shape check (
        kind <> ${sql.lit(RESET)} or (
          count = 1 and actor_user_id is not null
          and num_nonnulls(task_id, task_start_at, actor_api_key_id) = 0
        )
      )
  `.execute(db)

  await sql`
    create table accepted_code (
      user_id text not null references "user" (id) on delete cascade,
      -- HMAC-SHA-256 кода с ключом API.
      code_hash text not null,
      -- Миллисекунды Unix по часам API, как в sign_in_attempt.
      accepted_at bigint not null,
      primary key (user_id, code_hash)
    )
  `.execute(db)
  await sql`grant select, insert, delete on accepted_code to alpi_app`.execute(db)

  await sql`
    alter table external_link
      add column source_email text,
      add constraint external_link_source_email_user
        check (source_email is null or entity_type = 'user')
  `.execute(db)
  await sql`
    update external_link l set source_email = lower(u.email) from "user" u
    where l.entity_type = 'user' and l.source = 'pipedrive' and u.id = l.entity_id
  `.execute(db)

  await sql`alter table "user" drop constraint user_email_key`.execute(db)
  await sql`
    create unique index user_email_key on "user" (email) where email is not null
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop index user_email_key`.execute(db)
  await sql`alter table "user" add constraint user_email_key unique (email)`.execute(db)
  await sql`alter table external_link drop column source_email`.execute(db)
  await sql`drop table accepted_code`.execute(db)
  await sql`delete from notification where kind = ${sql.lit(RESET)}`.execute(db)
  await sql`alter table notification drop constraint notification_sign_in_reset_shape`.execute(db)
  await setChecks(db, { kinds: KINDS, alone: [REPEAT] })
}
