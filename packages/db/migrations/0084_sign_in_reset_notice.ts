import { type Kysely, sql } from 'kysely'

// Уведомление «ваш вход скинуто» (тикет crm-build/31): новый вид 'sign_in_reset' у notification.
// Автор — пользователь, который сбросил вход; задачи, начала и заявки нет, счётчик 1.
//
// Исходное состояние — после 0083_webinar_views_of_contact: к его видам и проверке
// notification_task_or_count добавлен этот; notification_repeat_shape прежняя (registration_id — только
// у повторной заявки).
//
// Откат удаляет уведомления этого вида и возвращает проверки 0083. Сам сброс входа и журнал остаются.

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
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`delete from notification where kind = ${sql.lit(RESET)}`.execute(db)
  await sql`alter table notification drop constraint notification_sign_in_reset_shape`.execute(db)
  await setChecks(db, { kinds: KINDS, alone: [REPEAT] })
}
