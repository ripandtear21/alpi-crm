import { type Kysely, sql } from 'kysely'

// Окно «Запланувати наступну задачу» (тикет crm-tasks/20; решение владельца 2026-12-24,
// .scratch/crm-mvp/spec.md, 13.0.5, пункт 36): показывать ли его и какой срок подставлять.
//
// - Столбцы — в user_preference (0047), а не в notification_setting (0038): та — своя в каждом
//   проекте, а эта настройка одна на все проекты человека, как язык и формат дат.
// - next_task_prompt — показывать окно после «виконано»; next_task_days — через сколько рабочих дней
//   срок: 0 — сегодня, 1 — следующий рабочий день. Умолчания — прежнее поведение.
// - Своя ли строка, по-прежнему держит условие `user_id = пользователь сессии` в API.
//
// Исходное состояние — после 0090. Откат убирает оба столбца, остальные настройки остаются.

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table user_preference
      add column next_task_prompt boolean not null default true,
      add column next_task_days integer not null default 1,
      add constraint user_preference_next_task_days_range check (next_task_days between 0 and 30)
  `.execute(db)
  await sql`
    grant insert (next_task_prompt, next_task_days), update (next_task_prompt, next_task_days)
      on user_preference to alpi_app
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table user_preference drop column next_task_prompt, drop column next_task_days
  `.execute(db)
}
