import { type Kysely, sql } from 'kysely'

// Файлы задачи (тикет crm-pipedrive-sync/46): в Pipedrive файл можно прикрепить только к задаче.
//
// - file.task_id — задача того же проекта (составной внешний ключ). Запись у файла по-прежнему одна:
//   сделка, контакт, организация или задача (file_one_target). Прежние файлы не меняются.
// - Окончательно удалённая задача уносит свои файлы каскадом, как сделка; объекты хранилища убирает
//   уборка объектов без строки (apps/api/src/files/orphans.ts).
// - «Час оновлення» сделки файл её задачи не сдвигает: триггер deal_touch (0040) смотрит на
//   file.deal_id, а он пуст.
// - Изоляция проектов — прежняя политика строк; роли приложения — вставка нового столбца.
// - Откат: пока есть файлы задач (и в корзине), отказ с их числом, данные не меняются — другой
//   записи у таких файлов нет.

/** Запись файла — ровно одна из `columns`. */
const oneTarget = (columns: string) =>
  sql.raw(`add constraint file_one_target check (num_nonnulls(${columns}) = 1)`)

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table file
      add column task_id uuid,
      add constraint file_task_fkey foreign key (project_id, task_id)
        references task (project_id, id) on delete cascade,
      drop constraint file_one_target,
      ${oneTarget('deal_id, contact_id, organization_id, task_id')}
  `.execute(db)
  await sql`
    create index file_task_id_idx on file (task_id, created_at desc, id desc)
      where task_id is not null
  `.execute(db)
  await sql`grant insert (task_id) on file to alpi_app`.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  // Без записи в файлы до конца миграции: иначе файл задачи мог бы появиться после подсчёта.
  await sql`lock table file in share row exclusive mode`.execute(db)
  const { rows } = await sql<{ count: number }>`
    select count(*)::int as count from file where task_id is not null
  `.execute(db)
  const count = rows[0]?.count ?? 0
  if (count > 0) {
    throw new Error(
      `откат 0094_file_task невозможен: файлов у задач — ${count}. Удалите их окончательно; данные не изменены.`,
    )
  }
  // Право на столбец и индекс уходят вместе со столбцом.
  await sql`
    alter table file
      drop constraint file_one_target,
      drop column task_id,
      ${oneTarget('deal_id, contact_id, organization_id')}
  `.execute(db)
}
