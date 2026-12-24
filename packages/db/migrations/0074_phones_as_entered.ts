import { type Kysely, sql } from 'kysely'

// Телефон контакта хранится так, как его ввели (тикет crm-deals/18; решение владельца 2026-12-24,
// spec.md MVP, 13.0.5): страна не угадывается, один номер бывает у нескольких клиентов.
//
// contact_phone:
// - phone — текст как введён, до 100 знаков; проверка международного вида снята. Один и тот же
//   текст у одного контакта по-прежнему один раз (unique (contact_id, phone) из 0009);
// - phone_key — ключ точного сравнения: «+» и цифры или одни цифры. Считает приложение (phoneKey,
//   packages/shared/src/phone.ts); у прежних номеров он — копия номера, они уже международные;
// - phone_digits — цифры ключа, для поиска по части номера; phone_tail — последние 9 цифр: по ним
//   сравниваются номера без кода страны и ставятся блокировки. Оба считает база из phone_key.
//   Это столбцы, а не выражения в индексах: под row-level security условие становится условием
//   индекса, только если в нём нет функций без пометки LEAKPROOF (right, ltrim), — см. 0015_search;
// - label — подпись номера («рабочий»): её пишет загрузка из Pipedrive.
//
// change_log.phone_labels — подписи номеров до правки телефонов контакта, {номер: подпись}: список
// `before` хранит только номера, а отмена изменений ключа API возвращает номер вместе с подписью.
//
// Права: contact_phone выдана роли приложения целиком, новые столбцы входят; у change_log вставка —
// по списку столбцов (0061), поэтому выдаётся отдельно. Изоляция проектов — прежние политики строк.

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table contact_phone
      drop constraint contact_phone_phone_check,
      add column phone_key text,
      add column label text check (char_length(label) between 1 and 100)
  `.execute(db)
  await sql`update contact_phone set phone_key = phone`.execute(db)
  await sql`
    alter table contact_phone
      alter column phone_key set not null,
      add constraint contact_phone_phone_check check (char_length(phone) between 1 and 100),
      add constraint contact_phone_phone_key_check check (phone_key ~ '^\\+?[0-9]+$'),
      add column phone_digits text not null
        generated always as (ltrim(phone_key, '+')) stored,
      add column phone_tail text not null
        generated always as (right(ltrim(phone_key, '+'), 9)) stored
  `.execute(db)

  await sql`
    create or replace view contact_phone_search as
      select contact_id as id, phone_digits as text from contact_phone
        where project_id = nullif(current_setting('app.project_id', true), '')::uuid
  `.execute(db)
  await sql`drop index contact_phone_trgm_idx`.execute(db)
  await sql`
    create index contact_phone_trgm_idx on contact_phone using gin (phone_digits gin_trgm_ops)
  `.execute(db)
  await sql`drop index contact_phone_search_idx`.execute(db)
  await sql`create index contact_phone_key_idx on contact_phone (project_id, phone_key)`.execute(db)
  await sql`drop index contact_phone_last9_idx`.execute(db)
  await sql`create index contact_phone_tail_idx on contact_phone (project_id, phone_tail)`.execute(
    db,
  )

  await sql`
    alter table change_log add column phone_labels jsonb
      constraint change_log_phone_labels_check check (
        phone_labels is null
        or (entity_type = 'contact' and field = 'phones' and jsonb_typeof(phone_labels) = 'object')
      )
  `.execute(db)
  await sql`grant insert (phone_labels) on change_log to alpi_app`.execute(db)
}

/** Чего прежняя схема не хранит: сколько таких данных, по видам. */
async function newData(db: Kysely<unknown>): Promise<string[]> {
  const { rows } = await sql<{ entered: number; labels: number; shared: number }>`
    select
      (select count(*)::int from contact_phone
        where phone !~ '^\\+[1-9][0-9]{6,14}$' or phone <> phone_key) as entered,
      (select count(*)::int from contact_phone where label is not null)
        + (select count(*)::int from change_log where phone_labels is not null) as labels,
      -- Номер у живого контакта и такой же в корзине или у слитого прежний код допускал.
      (select count(*)::int from (
        select from contact_phone k
          join contact c on c.id = k.contact_id and c.deleted_at is null and c.merged_into_id is null
          group by k.project_id, k.phone_key
          having count(distinct k.contact_id) > 1
      ) s) as shared
  `.execute(db)
  const { entered = 0, labels = 0, shared = 0 } = rows[0] ?? {}
  return [
    ...(entered > 0 ? [`номеров не в международном виде — ${entered}`] : []),
    ...(labels > 0 ? [`подписей номеров — ${labels}`] : []),
    ...(shared > 0 ? [`номеров у нескольких контактов — ${shared}`] : []),
  ]
}

export async function down(db: Kysely<unknown>): Promise<void> {
  // Без записи до конца миграции: иначе такие данные могли бы появиться после проверки.
  await sql`lock table contact, contact_phone, change_log in share row exclusive mode`.execute(db)
  const found = await newData(db)
  if (found.length > 0) {
    throw new Error(
      `откат 0074_phones_as_entered невозможен: прежняя схема не хранит эти данные (${found.join('; ')}). Сначала исправьте их; данные не изменены.`,
    )
  }
  await sql`alter table change_log drop column phone_labels`.execute(db)

  await sql`
    create or replace view contact_phone_search as
      select contact_id as id, phone as text from contact_phone
        where project_id = nullif(current_setting('app.project_id', true), '')::uuid
  `.execute(db)
  await sql`drop index contact_phone_tail_idx`.execute(db)
  await sql`drop index contact_phone_key_idx`.execute(db)
  await sql`drop index contact_phone_trgm_idx`.execute(db)
  await sql`
    alter table contact_phone
      drop column phone_tail,
      drop column phone_digits,
      drop column phone_key,
      drop column label,
      drop constraint contact_phone_phone_check,
      add constraint contact_phone_phone_check check (phone ~ '^\\+[1-9][0-9]{6,14}$')
  `.execute(db)
  await sql`create index contact_phone_trgm_idx on contact_phone using gin (phone gin_trgm_ops)`.execute(
    db,
  )
  await sql`create index contact_phone_search_idx on contact_phone (project_id, phone)`.execute(db)
  await sql`
    create index contact_phone_last9_idx on contact_phone (project_id, right(phone, 9))
  `.execute(db)
}
