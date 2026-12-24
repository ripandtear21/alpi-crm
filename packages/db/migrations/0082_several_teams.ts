import { type Kysely, sql } from 'kysely'

// Сотрудник в нескольких командах (тикет crm-build/30; решение владельца 2026-12-24,
// .scratch/crm-mvp/spec.md, 13.0.5, пункт 31).
//
// - team_member — кто в какой команде: строка на пару «команда — участник». Это единственное место,
//   где записан состав: project_member.team_id (0006_teams) переносится сюда — у отключённых
//   тоже — и удаляется, разойтись нечему.
// - Команда и участник — того же проекта: составные внешние ключи. Удалили команду — её строки
//   состава уходят, люди остаются в других командах.
// - Тимлид состоит в каждой своей команде: прежний отложенный ключ team_lead_in_team теперь
//   смотрит в team_member. Вести можно несколько команд — уникальность тимлида снята. Команда без
//   тимлида (0076) и отказ отключённому тимлиду (TM001, 0006) — как были: их триггеры команду
//   участника не читают, а отключение снимает тимлида со всех его команд.
// - joined_at — порядок команд человека в API: первая из них отдаётся прежним внешним сервисам как
//   `teamId` (apps/api/src/members/service.ts). Строки одной транзакции различает team_id.
// - Row-level security и права роли приложения — как у team; менять строку незачем: состав
//   добавляют и убирают.
// - Индекс (project_id, user_id) — охват «команда» в каждом запросе ищет команды человека; людей
//   команды отдаёт первичный ключ.
// - Откат: кто-то состоит в нескольких командах или ведёт их несколько — отказ с их числом, данные
//   не меняются: в один столбец они не помещаются, а терять команды молча нельзя.

export async function up(db: Kysely<unknown>): Promise<void> {
  // Без записи в команды и состав до конца миграции: иначе перевод, записанный после копирования,
  // пропал бы вместе со столбцом.
  await sql`lock table team, project_member in share row exclusive mode`.execute(db)
  await sql`
    create table team_member (
      project_id uuid not null,
      team_id uuid not null,
      user_id text not null,
      joined_at timestamptz not null default now(),
      created_by text,
      primary key (project_id, team_id, user_id),
      constraint team_member_team_fkey foreign key (project_id, team_id)
        references team (project_id, id) on delete cascade,
      constraint team_member_member_fkey foreign key (project_id, user_id)
        references project_member (project_id, user_id) on delete cascade
    )
  `.execute(db)
  await sql`create index team_member_user_idx on team_member (project_id, user_id)`.execute(db)
  await sql`alter table team_member enable row level security`.execute(db)
  await sql`
    create policy project_isolation on team_member
      using (project_id = nullif(current_setting('app.project_id', true), '')::uuid)
      with check (project_id = nullif(current_setting('app.project_id', true), '')::uuid)
  `.execute(db)
  await sql`grant select, insert, delete on team_member to alpi_app`.execute(db)

  await sql`
    insert into team_member (project_id, team_id, user_id)
      select project_id, team_id, user_id from project_member where team_id is not null
  `.execute(db)

  await sql`
    alter table team
      drop constraint team_lead_in_team,
      drop constraint team_project_id_lead_user_id_key
  `.execute(db)
  await sql`
    alter table project_member
      drop constraint project_member_team_user_key,
      drop constraint project_member_team_fkey,
      drop column team_id
  `.execute(db)
  await sql`
    alter table team
      add constraint team_lead_in_team foreign key (project_id, id, lead_user_id)
        references team_member (project_id, team_id, user_id)
        deferrable initially deferred
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  // Без записи в команды и состав до конца миграции: иначе вторая команда могла бы появиться после
  // подсчёта.
  await sql`lock table team, team_member in share row exclusive mode`.execute(db)
  const { rows } = await sql<{ members: number; leads: number }>`
    select
      (select count(*)::int from (
        select from team_member group by project_id, user_id having count(*) > 1) m) as members,
      (select count(*)::int from (
        select from team where lead_user_id is not null
          group by project_id, lead_user_id having count(*) > 1) l) as leads
  `.execute(db)
  const { members, leads } = rows[0] ?? { members: 0, leads: 0 }
  if (members > 0 || leads > 0) {
    throw new Error(
      `откат 0082_several_teams невозможен: в нескольких командах состоят — ${members}, ведут несколько команд — ${leads}. Оставьте каждому одну команду; данные не изменены.`,
    )
  }
  await sql`alter table team drop constraint team_lead_in_team`.execute(db)
  await sql`alter table project_member add column team_id uuid`.execute(db)
  await sql`
    update project_member m set team_id = t.team_id
      from team_member t where t.project_id = m.project_id and t.user_id = m.user_id
  `.execute(db)
  await sql`drop table team_member`.execute(db)
  // Как в 0006_teams.
  await sql`
    alter table project_member
      add constraint project_member_team_fkey foreign key (project_id, team_id)
        references team (project_id, id) on delete set null (team_id),
      add constraint project_member_team_user_key unique (project_id, team_id, user_id)
  `.execute(db)
  await sql`
    alter table team
      add constraint team_project_id_lead_user_id_key unique (project_id, lead_user_id),
      add constraint team_lead_in_team foreign key (project_id, id, lead_user_id)
        references project_member (project_id, team_id, user_id)
        deferrable initially deferred
  `.execute(db)
}
