import { type Kysely, sql } from 'kysely'

// Поля для данных Pipedrive, которым не было места (тикет crm-deals/23; решение владельца
// 2026-12-24, .scratch/crm-mvp/spec.md, 13.0.5, пункт 8).
//
// - contact.job_title, contact.birthday — должность и день рождения. День рождения — date: без
//   времени и без часового пояса.
// - task.location — место: адрес, комната или ссылка на встречу.
// - file.external_url — файл-ссылка: содержимое лежит на другом сайте, в хранилище CRM его нет.
//   Строка — либо содержимое (ключ, тип, размер), либо ссылка: проверка file_content_or_link.
//   Прежние проверки типа, размера и ключа остаются: на пустое значение они не смотрят.
// - Прежние строки не меняются, новые столбцы пусты. Изоляция проектов — прежние политики строк.
// - Роли приложения: контакт и задача — вставка и правка новых столбцов, файл — только вставка
//   (адрес, как и содержимое, не меняется).
// - Метки и мессенджеры контакта столбцов не получают: они в pipedrive_unmapped
//   (apps/api/src/contacts/pipedrive-info.ts).
// - Откат: пока заполнено хоть одно новое поле, отказ с числом записей, данные не меняются.

const MAX_TITLE = 255
const MAX_LOCATION = 1000
const MAX_URL = 2048

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql
    .raw(`
      alter table contact
        add column job_title text,
        add column birthday date,
        add constraint contact_job_title_valid
          check (btrim(job_title) <> '' and char_length(job_title) <= ${MAX_TITLE})
    `)
    .execute(db)
  await sql`
    grant insert (job_title, birthday), update (job_title, birthday) on contact to alpi_app
  `.execute(db)

  await sql
    .raw(`
      alter table task
        add column location text,
        add constraint task_location_valid
          check (btrim(location) <> '' and char_length(location) <= ${MAX_LOCATION})
    `)
    .execute(db)
  await sql`grant insert (location), update (location) on task to alpi_app`.execute(db)

  await sql
    .raw(`
      alter table file
        alter column content_type drop not null,
        alter column size drop not null,
        alter column storage_key drop not null,
        add column external_url text,
        add constraint file_external_url_valid check (
          starts_with(external_url, 'https://') and char_length(external_url) <= ${MAX_URL}
        ),
        add constraint file_content_or_link check (
          num_nonnulls(storage_key, content_type, size)
            = case when external_url is null then 3 else 0 end
        )
    `)
    .execute(db)
  await sql`grant insert (external_url) on file to alpi_app`.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  // Без записи в таблицы до конца миграции: иначе поле могли бы заполнить после подсчёта.
  await sql`lock table contact, task, file in share row exclusive mode`.execute(db)
  const { rows } = await sql<{ contacts: number; tasks: number; links: number }>`
    select
      (select count(*) from contact where job_title is not null or birthday is not null)::int
        as contacts,
      (select count(*) from task where location is not null)::int as tasks,
      (select count(*) from file where external_url is not null)::int as links
  `.execute(db)
  const { contacts = 0, tasks = 0, links = 0 } = rows[0] ?? {}
  if (contacts > 0 || tasks > 0 || links > 0) {
    throw new Error(
      `откат 0079_fields_from_pipedrive невозможен: контактов с должностью или днём рождения — ${contacts}, задач с местом — ${tasks}, файлов-ссылок — ${links}. Данные не изменены.`,
    )
  }
  // Проверки и права на столбцы уходят вместе со столбцами.
  await sql`
    alter table file
      drop constraint file_content_or_link,
      drop column external_url,
      alter column content_type set not null,
      alter column size set not null,
      alter column storage_key set not null
  `.execute(db)
  await sql`alter table task drop column location`.execute(db)
  await sql`alter table contact drop column birthday, drop column job_title`.execute(db)
}
