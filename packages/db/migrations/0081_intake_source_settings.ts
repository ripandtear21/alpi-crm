import { type Kysely, sql } from 'kysely'

// Настройка источника заявок (тикет crm-intake/16; решение владельца 2026-12-24,
// .scratch/crm-mvp/spec.md, 13.0.5, пункты 21 и 22).
//
// - Название и воронка источника меняются: у роли приложения появляется право на эти столбцы
//   (0025_intake_sources его не давала).
// - intake_source.stage_id — этап новой сделки; null — первый этап воронки, как раньше. Этап — из
//   той же воронки того же проекта: составной внешний ключ. Удалённый этап остаётся в настройке
//   (этап удаляется отметкой), приём тогда берёт первый.
// - intake_source_field — соответствие «ключ заявки → поле сделки». field_type — тип поля, под
//   который соответствие настроили: сменился — соответствие не работает, пока поле не выберут
//   заново. Поле удалили — field_id пуст, строка остаётся: её видно в настройке. Чужое поле и чужой
//   источник недоступны: составные внешние ключи, метка проекта и row-level security, как в
//   0001_project_isolation.
// - inbound_request.field_issues — какие значения заявки не попали в поля и почему:
//   [{key, fieldId, reason}], без самих значений и названий полей. Уходит вместе со строкой журнала
//   через 30 дней.
//
// Откат возвращает всем источникам первый этап и убирает соответствия; значения, уже записанные в
// сделки, название и воронка источника остаются.

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table intake_source
      add column stage_id uuid,
      add constraint intake_source_stage_fkey foreign key (project_id, pipeline_id, stage_id)
        references stage (project_id, pipeline_id, id)
  `.execute(db)
  await sql`grant select (stage_id) on intake_source to alpi_app`.execute(db)
  await sql`grant update (name, pipeline_id, stage_id) on intake_source to alpi_app`.execute(db)

  await sql`
    create table intake_source_field (
      id uuid primary key default gen_random_uuid(),
      project_id uuid not null references project (id) on delete cascade,
      intake_source_id uuid not null,
      position integer not null,
      key text not null check (btrim(key) <> '' and char_length(key) <= 200),
      field_id uuid,
      field_type text not null,
      created_at timestamptz not null default now(),
      foreign key (project_id, intake_source_id) references intake_source (project_id, id)
        on delete cascade,
      foreign key (project_id, field_id) references field_definition (project_id, id)
        on delete set null (field_id)
    )
  `.execute(db)
  await sql`
    create index intake_source_field_source_idx
      on intake_source_field (project_id, intake_source_id, position)
  `.execute(db)
  await sql`
    create index intake_source_field_field_idx on intake_source_field (project_id, field_id)
  `.execute(db)
  await sql`alter table intake_source_field enable row level security`.execute(db)
  await sql`
    create policy project_isolation on intake_source_field
      using (project_id = nullif(current_setting('app.project_id', true), '')::uuid)
      with check (project_id = nullif(current_setting('app.project_id', true), '')::uuid)
  `.execute(db)
  await sql`grant select, insert, delete on intake_source_field to alpi_app`.execute(db)
  await sql`grant update (position) on intake_source_field to alpi_app`.execute(db)

  await sql`
    alter table inbound_request
      add column field_issues jsonb not null default '[]'
        check (jsonb_typeof(field_issues) = 'array')
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`alter table inbound_request drop column field_issues`.execute(db)
  await sql`drop table intake_source_field`.execute(db)
  await sql`revoke update (name, pipeline_id) on intake_source from alpi_app`.execute(db)
  await sql`alter table intake_source drop column stage_id`.execute(db)
}
