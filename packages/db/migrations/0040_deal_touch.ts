import { type Kysely, sql } from 'kysely'

// «Час оновлення» сделки (deal.updated_at) — момент последней активности, как в Pipedrive
// (тикет crm-filters/21; ADR 0003, дополнение): его сдвигают заметка, файл и выполненная задача
// сделки. Триггер, а не код маршрутов: заметки, файлы и выполнение задач пишутся из нескольких
// мест (маршруты заметок, файлов, задач и массовое «виконано»), триггер ловит все пути.
//
// - Функция public.deal_touch() — с правами вызывающего (без security definer): у роли
//   приложения есть update столбца deal.updated_at (0010_deals, DEAL_UPDATABLE), RLS
//   project_isolation действует. Сделка строки — того же проекта: внешний ключ
//   (project_id, deal_id) у note, file и task.
// - Триггеры уровня оператора с таблицами переходов (одно срабатывание на оператор):
//   - after insert on note и on file — строки с deal_id;
//   - after update on task — строки с deal_id, у которых done_at было null и стало не null.
//     Список столбцов (update of done_at) PostgreSQL с таблицами переходов не допускает,
//     поэтому условие — в функции. Строчный триггер не годится: массовое «виконано»
//     (apps/api/src/tasks/bulk.ts) одним UPDATE меняет задачи разных сделок и брал бы сделки
//     в порядке обхода строк — два встречных массовых действия сцеплялись бы (40P01).
// - Сделки блокируются по порядку id и в режиме for no key update: вставка заметки или файла
//   уже держит на сделке for key share (проверка внешнего ключа), а с ним конфликтует только
//   for update — две параллельные заметки к одной сделке сцеплялись бы. Нет подходящих строк —
//   нет и блокировок.
// - Обновление только updated_at не задевает триггеры сделки before update of stage_id,
//   status, deleted_at и lost_reason_id. Сделка в корзине (deleted_at не null) не меняется.
//   Событие deal.updated и история сделки не пишутся: поля сделки не менялись.
// - Не сдвигают: правка и удаление заметки, удаление файла (это update), снятие отметки,
//   создание и правка невыполненной задачи, записи контакта и организации.

const TABLES = ['note', 'file', 'task'] as const

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create function public.deal_touch() returns trigger
      language plpgsql
      set search_path = pg_catalog, pg_temp
    as $$
    declare
      deal_ids uuid[];
    begin
      if tg_table_name = 'task' then
        select array_agg(distinct n.deal_id) into deal_ids
          from new_rows n
          join old_rows o on o.id = n.id
          where n.deal_id is not null and o.done_at is null and n.done_at is not null;
      else
        select array_agg(distinct n.deal_id) into deal_ids
          from new_rows n
          where n.deal_id is not null;
      end if;
      if deal_ids is null then
        return null;
      end if;
      perform 1 from public.deal d
        where d.id = any (deal_ids) and d.deleted_at is null
        order by d.id
        for no key update;
      update public.deal d set updated_at = now()
        where d.id = any (deal_ids) and d.deleted_at is null;
      return null;
    end
    $$
  `.execute(db)
  await sql`
    create trigger deal_touch after insert on note
      referencing new table as new_rows
      for each statement execute function public.deal_touch()
  `.execute(db)
  await sql`
    create trigger deal_touch after insert on file
      referencing new table as new_rows
      for each statement execute function public.deal_touch()
  `.execute(db)
  await sql`
    create trigger deal_touch after update on task
      referencing old table as old_rows new table as new_rows
      for each statement execute function public.deal_touch()
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  for (const table of TABLES) {
    await sql`drop trigger deal_touch on ${sql.table(table)}`.execute(db)
  }
  await sql`drop function public.deal_touch()`.execute(db)
}
