import { type Kysely, sql } from 'kysely'

// Требования этапа: метки и участники сделки, поля основного контакта и организации, свои поля тоже
// (тикет crm-fields/12; .scratch/crm-mvp/spec.md, 13.0.5, пункты 14 и 33). Прежние правила не меняются.
//
// - system_field_required_stage принимает новые коды (REQUIRABLE_SYSTEM_FIELDS,
//   packages/shared/src/fields/system.ts).
// - field_id — правило на своём поле контакта или организации. Поле удалили окончательно — уходит и
//   правило. `field` у такой строки — `custom:<id поля>`: ключ (воронка, field) не пускает второе
//   правило на то же поле. Свои поля сделки остаются в field_required_stage (0016).
// - Меняется только таблица правил: сделки, контакты и организации миграция не читает и не блокирует.
// - Откат убирает правила, которых прежняя схема не знает; остальные остаются.

const OLD_FIELDS = [
  'amount',
  'expectedCloseDate',
  'organizationId',
  'primaryContactId',
  'ownerId',
  'products',
  'contactPhone',
  'contactEmail',
]

const NEW_FIELDS = [
  'labels',
  'participants',
  'contactLastName',
  'contactJobTitle',
  'contactBirthday',
  'contactLanguage',
  'contactOrganizationId',
  'contactOwnerId',
  'organizationAddress',
  'organizationWebsite',
  'organizationOwnerId',
]

const oneOf = (fields: readonly string[]) =>
  sql`field in (${sql.join(fields.map((field) => sql.lit(field)))})`

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table system_field_required_stage
      add column field_id uuid,
      drop constraint system_field_required_stage_field_values,
      add constraint system_field_required_stage_field_values check (
        case
          when field_id is null then ${oneOf([...OLD_FIELDS, ...NEW_FIELDS])}
          else field = 'custom:' || field_id::text
        end
      ),
      add constraint system_field_required_stage_field_fkey
        foreign key (project_id, field_id) references field_definition (project_id, id)
        on delete cascade
  `.execute(db)
  await sql`
    create index system_field_required_stage_field_idx on system_field_required_stage (field_id)
      where field_id is not null
  `.execute(db)

  await sql
    .raw(`
      create function public.system_field_required_stage_own_field() returns trigger
        language plpgsql
        set search_path = pg_catalog, pg_temp
      as $$
      begin
        if exists (
          select from public.field_definition f
          where f.id = new.field_id and f.entity not in ('contact', 'organization')
        ) then
          raise exception 'правило ставится на поле контакта или организации'
            using errcode = 'check_violation';
        end if;
        return new;
      end
      $$
    `)
    .execute(db)
  await sql`
    create trigger system_field_required_stage_own_field
      before insert or update of field_id on system_field_required_stage
      for each row when (new.field_id is not null)
      execute function public.system_field_required_stage_own_field()
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    delete from system_field_required_stage where field_id is not null or ${oneOf(NEW_FIELDS)}
  `.execute(db)
  await sql`
    drop trigger system_field_required_stage_own_field on system_field_required_stage
  `.execute(db)
  await sql`drop function public.system_field_required_stage_own_field()`.execute(db)
  // Внешний ключ и индекс уходят вместе со столбцом.
  await sql`
    alter table system_field_required_stage
      drop constraint system_field_required_stage_field_values,
      drop column field_id,
      add constraint system_field_required_stage_field_values check (${oneOf(OLD_FIELDS)})
  `.execute(db)
}
