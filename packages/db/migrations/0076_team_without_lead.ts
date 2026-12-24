import { type Kysely, sql } from 'kysely'

// Команда без тимлида (тикет crm-build/28; решение владельца 2026-12-24,
// .scratch/crm-mvp/spec.md, 13.0.5, пункт 25): сотрудника отключают сразу, тимлида — тоже.
//
// - team.lead_user_id может быть пустым: тимлида отключили, нового ещё не назначили. Команда и
//   команда самого отключённого (project_member.team_id) не меняются, поэтому охват «команда» у
//   остальных прежний.
// - Триггер отключения вместо отказа TM002 снимает тимлида с команды — одинаково для экрана
//   сотрудников и загрузки из Pipedrive (pipedrive-sync/users.ts). Правило «отключённый — не
//   тимлид» остаётся: назначить его по-прежнему нельзя (TM001).
// - Последнего администратора отключить по-прежнему нельзя (AR002, 0004_roles).
// - Индекс change_log_task_deal_idx: «от какой сделки отвязали задачу» — отмена передачи ищет по нему
//   задачи своей сделки, а не проходит историю всей операции (tasks/deal-transfer.ts).
// - Политика проекта и права роли приложения на team прежние (0006_teams): новых таблиц нет.
// - Откат: пока есть команда без тимлида, отказ с их числом, данные не меняются.

const LEAD_TRIGGER_BODY = {
  // Снять тимлида: составной ключ team_lead_in_team пустого тимлида не проверяет.
  drop: `
      if new.disabled_at is not null and old.disabled_at is null then
        update public.team t set lead_user_id = null, updated_at = now()
          where t.project_id = new.project_id and t.lead_user_id = new.user_id;
      end if;
      return new;`,
  // Как в 0006_teams.
  refuse: `
      if new.disabled_at is not null and old.disabled_at is null and exists (
        select from public.team t
        where t.project_id = new.project_id and t.lead_user_id = new.user_id
      ) then
        raise exception 'участник ведёт команду: сначала назначьте команде другого тимлида'
          using errcode = 'TM002';
      end if;
      return new;`,
}

/** Тело триггера project_member_lead_not_disabled (0006_teams); сам триггер не меняется. */
async function leadTrigger(db: Kysely<unknown>, body: string) {
  await sql
    .raw(`
      create or replace function public.project_member_lead_not_disabled()
        returns trigger
        language plpgsql
        set search_path = pg_catalog, pg_temp
      as $$
      begin${body}
      end
      $$
    `)
    .execute(db)
}

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`alter table team alter column lead_user_id drop not null`.execute(db)
  await leadTrigger(db, LEAD_TRIGGER_BODY.drop)
  await sql`
    create index change_log_task_deal_idx on change_log (project_id, (before #>> '{}'))
      where entity_type = 'task' and field = 'dealId'
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  // Без записи в команды до конца миграции: иначе команда без тимлида могла бы появиться после
  // подсчёта.
  await sql`lock table team in share row exclusive mode`.execute(db)
  const { rows } = await sql<{ n: number }>`
    select count(*)::int as n from team where lead_user_id is null
  `.execute(db)
  const without = rows[0]?.n ?? 0
  if (without > 0) {
    throw new Error(
      `откат 0076_team_without_lead невозможен: команд без тимлида — ${without}. Назначьте им тимлида или удалите команды; данные не изменены.`,
    )
  }
  await sql`drop index change_log_task_deal_idx`.execute(db)
  await leadTrigger(db, LEAD_TRIGGER_BODY.refuse)
  await sql`alter table team alter column lead_user_id set not null`.execute(db)
}
