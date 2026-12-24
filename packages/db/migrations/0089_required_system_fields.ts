import { type Kysely, sql } from 'kysely'

// Системные поля сделки, обязательные с этапа (тикет crm-fields/11; .scratch/crm-mvp/spec.md,
// 13.0.5, пункт 33).
//
// - system_field_required_stage — правило «поле обязательно с этапа» по воронкам: код поля
//   (REQUIRABLE_SYSTEM_FIELDS, packages/shared/src/fields/system.ts), воронка и её этап; stage_id
//   null — только при выигрыше. Одно правило на поле в воронке. Отдельно от field_required_stage
//   (0016): там ключ — описание своего поля, у системных полей его нет. Прежние правила не меняются.
// - Правило ссылается на действующий этап, а этап с правилами не удалить — как у своих полей: API
//   сначала переводит правила на следующий этап (apps/api/src/fields/stage-rules.ts).
// - deal.amount_entered — сумму сделки указали явно, в том числе 0. Сумма всегда число, и без
//   отметки «0 — указали» и «не указали» не различить. Прежние сделки с 0 считаются неуказанными.
//   Столбец с постоянным умолчанием таблицу не переписывает.
// - change_log.amount_entered — отметка до правки суммы: отмена возвращает её вместе с суммой.
//   Проверка not valid: у прежних строк там null, а читать всю историю ради этого незачем.
// - Откат убирает правила и отметку; сделки, их суммы, история и правила своих полей не меняются.

/** SQLSTATE прежних правил (0016): правило на удалённом этапе, удаление этапа с правилом. */
const STAGE_HAS_RULES = 'FD004'

const FIELDS = [
  'amount',
  'expectedCloseDate',
  'organizationId',
  'primaryContactId',
  'ownerId',
  'products',
  'contactPhone',
  'contactEmail',
]

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table system_field_required_stage (
      project_id uuid not null references project (id) on delete cascade,
      pipeline_id uuid not null,
      field text not null constraint system_field_required_stage_field_values
        check (field in (${sql.join(FIELDS.map((field) => sql.lit(field)))})),
      -- Этап, с которого поле обязательно; null — только при выигрыше.
      stage_id uuid,
      primary key (pipeline_id, field),
      foreign key (project_id, pipeline_id) references pipeline (project_id, id) on delete cascade,
      foreign key (project_id, pipeline_id, stage_id)
        references stage (project_id, pipeline_id, id) on delete cascade
    )
  `.execute(db)
  await sql`
    create index system_field_required_stage_stage_idx on system_field_required_stage (stage_id)
  `.execute(db)

  await sql
    .raw(`
      create function public.system_field_required_stage_check() returns trigger
        language plpgsql
        set search_path = pg_catalog, pg_temp
      as $$
      begin
        if new.stage_id is not null and not exists (
          select from public.stage s where s.id = new.stage_id and s.deleted_at is null
        ) then
          raise exception 'этап правила удалён' using errcode = '${STAGE_HAS_RULES}';
        end if;
        return new;
      end
      $$
    `)
    .execute(db)
  await sql`
    create trigger system_field_required_stage_check
      before insert or update on system_field_required_stage
      for each row execute function public.system_field_required_stage_check()
  `.execute(db)

  await sql
    .raw(`
      create function public.stage_keep_system_rules() returns trigger
        language plpgsql
        set search_path = pg_catalog, pg_temp
      as $$
      begin
        if new.deleted_at is not null and old.deleted_at is null and exists (
          select from public.system_field_required_stage r where r.stage_id = new.id
        ) then
          raise exception 'на этап ссылается правило обязательности поля: сначала перенесите правило'
            using errcode = '${STAGE_HAS_RULES}';
        end if;
        return new;
      end
      $$
    `)
    .execute(db)
  await sql`
    create trigger stage_keep_system_rules before update of deleted_at on stage
      for each row execute function public.stage_keep_system_rules()
  `.execute(db)

  await sql`alter table system_field_required_stage enable row level security`.execute(db)
  await sql`
    create policy project_isolation on system_field_required_stage
      using (project_id = nullif(current_setting('app.project_id', true), '')::uuid)
      with check (project_id = nullif(current_setting('app.project_id', true), '')::uuid)
  `.execute(db)
  await sql`
    grant select, insert, update, delete on system_field_required_stage to alpi_app
  `.execute(db)

  await sql`alter table deal add column amount_entered boolean not null default false`.execute(db)
  await sql`grant insert (amount_entered), update (amount_entered) on deal to alpi_app`.execute(db)

  await sql`
    alter table change_log
      add column amount_entered boolean,
      add constraint change_log_amount_entered_check
        check (amount_entered is null or (entity_type = 'deal' and field = 'amount')) not valid
  `.execute(db)
  await sql`grant insert (amount_entered) on change_log to alpi_app`.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  // Права на столбцы и проверка уходят вместе со столбцами.
  await sql`alter table change_log drop column amount_entered`.execute(db)
  await sql`alter table deal drop column amount_entered`.execute(db)
  await sql`drop trigger stage_keep_system_rules on stage`.execute(db)
  await sql`drop table system_field_required_stage`.execute(db)
  await sql`drop function public.stage_keep_system_rules()`.execute(db)
  await sql`drop function public.system_field_required_stage_check()`.execute(db)
}
