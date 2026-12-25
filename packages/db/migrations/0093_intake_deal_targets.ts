import { type Kysely, sql } from 'kysely'

// Заявка в поля самой сделки и уведомление о новой сделке клиента (тикет crm-intake/18).
//
// - intake_source_field.target — поле самой сделки вместо пользовательского: сумма, дата закрытия,
//   метки, организация (INTAKE_DEAL_TARGETS в packages/shared). У таких строк нет ни field_id, ни
//   field_type; field_type прежних строк по-прежнему обязателен. currency — валюта суммы, в значении
//   которой валюта не названа: только у суммы и у неё всегда.
// - deal_label_link.created_by_intake_source_id — метку поставила заявка источника. Автор у метки на
//   сделке по-прежнему ровно один: пользователь, ключ API или источник того же проекта.
// - notification.open_deal_id — открытая сделка получателя: заявка клиента создала другую, новую.
//   Новая берётся у заявки (registration_id), а эту показывают тому, кто новую видеть не может. Сделку
//   стёрли — ссылка пуста. У заявки, которая легла в открытую сделку, она пуста всегда.
//
// Исходное состояние — после 0092_personal_time_zone. Откат удаляет соответствия с полями самой сделки;
// метки от заявок остаются на сделках, их автором становится тот, кто завёл источник. Уведомления о
// новых сделках остаются и ведут только в новую.

const TARGETS = ['amount', 'expectedCloseDate', 'labelIds', 'organizationId']
const CURRENCIES = ['EUR', 'UAH', 'USD']
const REPEAT = 'repeat_registration'

const oneOf = (values: readonly string[]) => sql.join(values.map((value) => sql.lit(value)))

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table intake_source_field
      add column target text,
      add column currency text,
      alter column field_type drop not null,
      add constraint intake_source_field_target_values check (target in (${oneOf(TARGETS)})),
      add constraint intake_source_field_currency_values
        check (currency in (${oneOf(CURRENCIES)})),
      add constraint intake_source_field_target_shape check (
        case when target is null
          then field_type is not null and currency is null
          else num_nonnulls(field_id, field_type) = 0
            and (currency is not null) = (target = 'amount')
        end
      )
  `.execute(db)

  await sql`
    alter table deal_label_link
      add column created_by_intake_source_id uuid,
      add constraint deal_label_link_intake_source_fkey
        foreign key (project_id, created_by_intake_source_id)
        references intake_source (project_id, id),
      drop constraint deal_label_link_one_author,
      add constraint deal_label_link_one_author check (
        num_nonnulls(created_by, created_by_api_key_id, created_by_intake_source_id) = 1
      )
  `.execute(db)
  await sql`grant insert (created_by_intake_source_id) on deal_label_link to alpi_app`.execute(db)

  await sql`
    alter table notification
      add column open_deal_id uuid,
      add constraint notification_open_deal_fkey foreign key (project_id, open_deal_id)
        references deal (project_id, id) on delete set null (open_deal_id),
      add constraint notification_open_deal_shape
        check (open_deal_id is null or kind = ${sql.lit(REPEAT)})
  `.execute(db)
  // Окончательное удаление сделки ищет по нему свои уведомления.
  await sql`
    create index notification_open_deal_idx on notification (project_id, open_deal_id)
      where open_deal_id is not null
  `.execute(db)
  await sql`grant insert (open_deal_id) on notification to alpi_app`.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`alter table notification drop column open_deal_id`.execute(db)

  await sql`alter table deal_label_link drop constraint deal_label_link_one_author`.execute(db)
  await sql`
    update deal_label_link l set created_by = s.created_by
    from intake_source s
    where s.id = l.created_by_intake_source_id
  `.execute(db)
  await sql`
    alter table deal_label_link
      drop column created_by_intake_source_id,
      add constraint deal_label_link_one_author check (
        num_nonnulls(created_by, created_by_api_key_id) = 1
      )
  `.execute(db)

  await sql`delete from intake_source_field where target is not null`.execute(db)
  await sql`
    alter table intake_source_field
      drop column target,
      drop column currency,
      alter column field_type set not null
  `.execute(db)
}
