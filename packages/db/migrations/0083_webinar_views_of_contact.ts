import { type Kysely, sql } from 'kysely'

// Просмотры вебинара у клиента и уведомление о повторной заявке (тикет crm-intake/17; решение
// владельца 2026-12-24, .scratch/crm-mvp/spec.md, 13.0.5, пункт 23).
//
// - webinar_view — каждый просмотр: контакт, название вебинара как пришло, время, код события,
//   регистрация, если нашлась. registration.view_* (0030) остаются: там последний просмотр заявки.
// - Контакта ещё нет — contact_id пуст, а телефон, код страны и email лежат как пришли; phone_key и
//   email_key — ключи поиска. Привязка стирает ключи и то, что у контакта уже есть; телефон или email,
//   которых у него нет, остаются у просмотра (webinar_view_person_check). Непривязанный старше года
//   удаляет ночная очистка (роли — DELETE).
// - Контакт стёрли окончательно — его просмотры уходят каскадом, как заявки. Непривязанные просмотры
//   с его номером или email, которых больше ни у кого нет, стирает триггер contact_unlinked_views_purge:
//   иначе личные данные человека пережили бы его удаление. Триггер — потому что контакт стирают и
//   вручную, и ночью, и вместе с оставшимся после слияния.
// - notification.registration_id — заявка уведомления 'repeat_registration'. Сделка берётся у заявки:
//   слияние сделок и его отмена переносят заявку, и ссылка не устаревает.
// - Метка проекта и row-level security, как в 0001_project_isolation; ссылки — на свой проект.
//
// Прежние просмотры — из регистраций: у каждой только последний, более ранние он уже заменил. Время
// прихода — view_updated_at, источник и код события — последнего события просмотра этой регистрации
// (нет его — источник регистрации, код пуст). Просмотры без регистрации раньше не хранились.
//
// Прежние слияния контактов (ADR 0005): заявка уже у оставшегося, а в merge_moved_item — строка о ней.
// Просмотру этой заявки пишется такая же строка в каждое неотменённое слияние, которое её перенесло (их
// несколько, если сливали цепочкой): отмена вернёт просмотр вместе с заявкой, как после 0083.
//
// Откат удаляет таблицу, строки слияний о просмотрах и уведомления о повторной заявке. Последний
// просмотр каждой заявки остаётся в регистрации, остальные просмотры теряются.

const KINDS = ['task_reminder', 'task_assigned']
const REPEAT = 'repeat_registration'

const kindCheck = (kinds: readonly string[]) =>
  sql`check (kind in (${sql.join(kinds.map((kind) => sql.lit(kind)))}))`

/** Просмотр без контакта: частичные индексы. */
const UNLINKED = sql`where contact_id is null`

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table webinar_view (
      id uuid primary key default gen_random_uuid(),
      project_id uuid not null references project (id) on delete cascade,
      intake_source_id uuid not null,
      event_id text check (char_length(event_id) between 1 and 255),
      contact_id uuid,
      registration_id uuid,
      webinar text not null check (char_length(webinar) <= 2000),
      started_at timestamptz,
      finished_at timestamptz,
      minutes integer check (minutes between 0 and 100000),
      extra jsonb not null default '{}' check (jsonb_typeof(extra) = 'object'),
      phone text,
      dial_code text,
      email text,
      phone_key text,
      email_key text,
      created_at timestamptz not null default now(),
      constraint webinar_view_person_check check (
        case when contact_id is null
          then registration_id is null and num_nonnulls(phone_key, email_key) > 0
          else num_nonnulls(phone_key, email_key) = 0
        end
      ),
      foreign key (project_id, intake_source_id) references intake_source (project_id, id),
      foreign key (project_id, contact_id) references contact (project_id, id) on delete cascade,
      foreign key (project_id, registration_id) references registration (project_id, id)
        on delete set null (registration_id)
    )
  `.execute(db)
  await sql`
    insert into webinar_view (project_id, intake_source_id, event_id, contact_id, registration_id,
      webinar, started_at, finished_at, minutes, extra, created_at)
    select r.project_id, coalesce(e.intake_source_id, r.intake_source_id), e.event_id, r.contact_id,
      r.id, r.webinar, r.view_started_at, r.view_finished_at, r.view_minutes,
      coalesce(r.view_extra, '{}'), r.view_updated_at
    from registration r
    left join lateral (
      select v.intake_source_id, v.event_id
      from intake_event v
      where v.project_id = r.project_id and v.registration_id = r.id and v.kind = 'webinar_view'
      order by v.created_at desc, v.event_id
      limit 1
    ) e on true
    where r.view_updated_at is not null and r.webinar is not null
  `.execute(db)
  await sql`
    insert into merge_moved_item (project_id, merge_id, kind, item_id)
    select i.project_id, i.merge_id, 'webinar_view', v.id
    from webinar_view v
    join merge_moved_item i on i.project_id = v.project_id and i.kind = 'registration'
      and i.item_id = v.registration_id
    join merge_record m on m.project_id = i.project_id and m.id = i.merge_id
    where m.entity_type = 'contact' and m.undone_at is null
  `.execute(db)
  // Лента контакта; лента сделки — по регистрации.
  await sql`
    create index webinar_view_contact_idx
      on webinar_view (project_id, contact_id, created_at desc, id desc)
  `.execute(db)
  await sql`
    create index webinar_view_registration_idx on webinar_view (project_id, registration_id)
      where registration_id is not null
  `.execute(db)
  await sql`
    create index webinar_view_unlinked_phone_idx on webinar_view (project_id, phone_key) ${UNLINKED}
  `.execute(db)
  await sql`
    create index webinar_view_unlinked_email_idx on webinar_view (project_id, email_key) ${UNLINKED}
  `.execute(db)
  // Список непривязанных источника и ночная очистка.
  await sql`
    create index webinar_view_unlinked_source_idx
      on webinar_view (project_id, intake_source_id, created_at desc, id desc) ${UNLINKED}
  `.execute(db)

  await sql`alter table webinar_view enable row level security`.execute(db)
  await sql`
    create policy project_isolation on webinar_view
      using (project_id = nullif(current_setting('app.project_id', true), '')::uuid)
      with check (project_id = nullif(current_setting('app.project_id', true), '')::uuid)
  `.execute(db)
  await sql`grant select, insert, delete on webinar_view to alpi_app`.execute(db)
  await sql`
    grant update (contact_id, registration_id, phone, dial_code, email, phone_key, email_key)
      on webinar_view to alpi_app
  `.execute(db)

  // join contact: контакты, стёртые той же командой раньше этого, уже удалены, а их номера — ещё нет
  // (каскад идёт после команды).
  await sql`
    create function contact_unlinked_views_purge() returns trigger
      language plpgsql
      security definer
      set search_path = pg_catalog, pg_temp
    as $$
    begin
      delete from public.webinar_view v
        using public.contact_phone k
        where v.project_id = old.project_id and v.contact_id is null
          and k.contact_id = old.id and v.phone_key = k.phone_key
          and not exists (
            select from public.contact_phone o
            join public.contact c on c.id = o.contact_id
            where o.project_id = old.project_id and o.phone_key = k.phone_key
              and o.contact_id <> old.id
          );
      delete from public.webinar_view v
        using public.contact_email k
        where v.project_id = old.project_id and v.contact_id is null
          and k.contact_id = old.id and v.email_key = k.email
          and not exists (
            select from public.contact_email o
            join public.contact c on c.id = o.contact_id
            where o.project_id = old.project_id and o.email = k.email
              and o.contact_id <> old.id
          );
      return old;
    end
    $$
  `.execute(db)
  await sql`revoke all on function contact_unlinked_views_purge() from public`.execute(db)
  // До удаления: номера и email контакта ещё на месте.
  await sql`
    create trigger contact_unlinked_views_purge before delete on contact
      for each row execute function contact_unlinked_views_purge()
  `.execute(db)

  await sql`
    alter table notification
      add column registration_id uuid,
      add constraint notification_registration_fkey foreign key (project_id, registration_id)
        references registration (project_id, id) on delete cascade,
      drop constraint notification_kind_values,
      add constraint notification_kind_values ${kindCheck([...KINDS, REPEAT])},
      drop constraint notification_task_or_count,
      add constraint notification_task_or_count check (
        kind = ${sql.lit(REPEAT)}
        or (task_id is not null and count = 1) or (task_id is null and count > 1)
      ),
      add constraint notification_repeat_shape check (
        case when kind = ${sql.lit(REPEAT)}
          then registration_id is not null and count = 1
            and num_nonnulls(task_id, task_start_at, actor_user_id, actor_api_key_id) = 0
          else registration_id is null
        end
      )
  `.execute(db)
  await sql`
    create index notification_registration_idx on notification (project_id, registration_id)
      where registration_id is not null
  `.execute(db)
  await sql`grant insert (registration_id) on notification to alpi_app`.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`delete from notification where kind = ${sql.lit(REPEAT)}`.execute(db)
  await sql`
    alter table notification
      drop constraint notification_repeat_shape,
      drop constraint notification_task_or_count,
      add constraint notification_task_or_count check (
        (task_id is not null and count = 1) or (task_id is null and count > 1)
      ),
      drop constraint notification_kind_values,
      add constraint notification_kind_values ${kindCheck(KINDS)},
      drop column registration_id
  `.execute(db)
  await sql`drop trigger contact_unlinked_views_purge on contact`.execute(db)
  await sql`drop function contact_unlinked_views_purge()`.execute(db)
  await sql`drop table webinar_view`.execute(db)
  await sql`delete from merge_moved_item where kind = 'webinar_view'`.execute(db)
}
