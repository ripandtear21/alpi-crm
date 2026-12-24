import { type Kysely, sql } from 'kysely'

// Утреннее напоминание о задачах без времени (тикет crm-tasks/18; решение владельца 2026-12-24,
// .scratch/crm-mvp/spec.md, 13.0.5, пункт 28): новый вид 'task_morning' у notification.
//
// - Одна задача — строка со ссылкой на неё; задач больше пяти — одна строка без задачи, со счётчиком.
//   Это держит прежняя проверка notification_task_or_count. Автора и начала задачи нет.
// - notification.task_day — день, о котором напомнили, по поясу проекта: по нему колокольчик открывает
//   список задач того же дня, даже если уведомление прочли назавтра.
// - notification_setting.morning_hour — час напоминания, 0–23; null — выключено; по умолчанию 9.
// - notification_setting.morning_sent_on — последний день, за который напоминание человеку уже
//   разобрано, были у него задачи или нет. На нём держится «не больше одного в день»: перезапуск,
//   второй сервер и смена часа видят уже отмеченный день (apps/api/src/notifications/reminders.ts).
//
// Обе таблицы — под прежней политикой project_isolation (0038_notifications).
//
// Исходное состояние — после 0084_sign_in_reset_notice. Откат удаляет уведомления этого вида, выбранный
// час и отметки дня, список видов возвращает к 0084.

const MORNING = 'task_morning'
const KINDS = ['task_reminder', 'task_assigned', 'repeat_registration', 'sign_in_reset']

async function setKinds(db: Kysely<unknown>, kinds: readonly string[]): Promise<void> {
  await sql`
    alter table notification
      drop constraint notification_kind_values,
      add constraint notification_kind_values
        check (kind in (${sql.join(kinds.map((kind) => sql.lit(kind)))}))
  `.execute(db)
}

export async function up(db: Kysely<unknown>): Promise<void> {
  await setKinds(db, [...KINDS, MORNING])
  await sql`
    alter table notification
      add column task_day date,
      add constraint notification_morning_shape check (
        case when kind = ${sql.lit(MORNING)}
          then task_day is not null
            and num_nonnulls(task_start_at, actor_user_id, actor_api_key_id) = 0
          else task_day is null
        end
      )
  `.execute(db)
  await sql`grant insert (task_day) on notification to alpi_app`.execute(db)

  await sql`
    alter table notification_setting
      add column morning_hour integer default 9,
      add column morning_sent_on date,
      add constraint notification_setting_morning_hour_range check (morning_hour between 0 and 23)
  `.execute(db)
  await sql`
    grant insert (morning_hour, morning_sent_on), update (morning_hour, morning_sent_on)
      on notification_setting to alpi_app
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table notification_setting drop column morning_hour, drop column morning_sent_on
  `.execute(db)
  await sql`delete from notification where kind = ${sql.lit(MORNING)}`.execute(db)
  await sql`alter table notification drop column task_day`.execute(db)
  await setKinds(db, KINDS)
}
