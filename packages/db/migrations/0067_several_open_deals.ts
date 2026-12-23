import { type Kysely, sql } from 'kysely'

// У контакта может быть несколько открытых сделок в одной воронке (тикет crm-deals/17, решение
// владельца 2026-12-23): уникальный индекс deal_one_open_per_contact (0010_deals, 0026_merge)
// снимается.
//
// - deal_open_contact_idx — обычный индекс с теми же столбцами и условием: «открытые сделки
//   контакта в воронке» ищут приём регистраций, слияние контактов и подсказка окна новой сделки.
// - Причина дубля `open_deals` убирается: две открытые сделки контакта — больше не дубль. У сделок
//   других причин не было, поэтому пары сделок уходят все, а duplicate_pair держит только
//   контакты. Отметки «не дубль» (not_duplicate) остаются, в том числе у сделок.
// - Проблемы синхронизации OPEN_DEAL_CONFLICT (таблица pipedrive_issue, 0059) закрываются, а
//   сделки, которые из-за них лежат в архиве CRM (в Pipedrive они открыты), снова открыты: их
//   версия в Pipedrive не меняется, и опрос со сверкой их не перечитали бы. Кроме двух случаев:
//   проект вышел из зеркала (в архив сделку мог убрать и человек) и у сделки есть другая открытая
//   блокирующая проблема. Сделки и лиды, которых правило не пустило в CRM, допишет ночная сверка.
//
// Откат возвращает правило, только пока его никто не нарушил: есть хоть одна пара открытых сделок
// контакта в воронке — отказ с их числом, данные не меняются. Убранные пары open_deals после
// отката найдёт ночной проход прежнего кода.

const OPEN_DEAL = `status = 'open' and archived_at is null and deleted_at is null
        and merged_into_id is null`

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`drop index deal_one_open_per_contact`.execute(db)
  await sql
    .raw(`
      create index deal_open_contact_idx
        on deal (project_id, pipeline_id, primary_contact_id) where ${OPEN_DEAL}
    `)
    .execute(db)

  await sql`
    with ended as (
      update pipedrive_issue set resolved_at = now()
        where code = 'OPEN_DEAL_CONFLICT' and resolved_at is null
        returning project_id, entity, pipedrive_id
    )
    update deal d set archived_at = null
      from ended i
        join external_link l on l.project_id = i.project_id and l.source = 'pipedrive'
          and l.entity_type = 'deal' and l.external_id = i.pipedrive_id
        join project p on p.id = i.project_id and p.pipedrive_mirror
      where i.entity = 'deal' and d.project_id = l.project_id and d.id::text = l.entity_id
        and d.status = 'open' and d.archived_at is not null and d.deleted_at is null
        and d.merged_into_id is null
        and not exists (
          select 1 from pipedrive_issue other
            where other.entity = 'deal' and other.pipedrive_id = i.pipedrive_id
              and (other.project_id = i.project_id or other.project_id is null)
              and other.code <> 'OPEN_DEAL_CONFLICT' and other.blocking
              and other.resolved_at is null
        )
  `.execute(db)

  await sql`delete from duplicate_pair where entity_type = 'deal'`.execute(db)
  // Имена ограничений 0029_duplicates дала база: на столбец и на таблицу.
  await sql`
    alter table duplicate_pair
      drop constraint duplicate_pair_check1,
      drop constraint duplicate_pair_reason_check,
      drop constraint duplicate_pair_entity_type_check,
      add constraint duplicate_pair_entity_type_check check (entity_type = 'contact'),
      add constraint duplicate_pair_reason_check
        check (reason in ('phone', 'email', 'mark', 'name_phone'))
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  // Без записи в сделки до конца миграции: иначе пара могла бы появиться после проверки.
  await sql`lock table deal in share row exclusive mode`.execute(db)
  const { rows } = await sql<{ groups: number }>`
    select count(*)::int as groups from (
      select 1 from deal where ${sql.raw(OPEN_DEAL)}
        group by project_id, pipeline_id, primary_contact_id having count(*) > 1
    ) several
  `.execute(db)
  const groups = rows[0]?.groups ?? 0
  if (groups > 0) {
    throw new Error(
      `откат 0067_several_open_deals невозможен: у контактов по несколько открытых сделок в одной воронке (таких пар «контакт и воронка» — ${groups}). Сначала закройте, перенесите, архивируйте или объедините лишние сделки; данные не изменены.`,
    )
  }
  await sql`drop index deal_open_contact_idx`.execute(db)
  await sql
    .raw(`
      create unique index deal_one_open_per_contact
        on deal (project_id, pipeline_id, primary_contact_id) where ${OPEN_DEAL}
    `)
    .execute(db)

  await sql`
    alter table duplicate_pair
      drop constraint duplicate_pair_entity_type_check,
      drop constraint duplicate_pair_reason_check,
      add constraint duplicate_pair_entity_type_check check (entity_type in ('contact', 'deal')),
      add constraint duplicate_pair_reason_check
        check (reason in ('phone', 'email', 'mark', 'name_phone', 'open_deals')),
      add constraint duplicate_pair_check1
        check ((entity_type = 'deal') = (reason = 'open_deals'))
  `.execute(db)
}
