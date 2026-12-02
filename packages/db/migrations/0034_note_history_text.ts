import { type Kysely, sql } from 'kysely'

// История заметок с прежним текстом и удаление заметки ключом в корзину (тикет crm-history/12;
// .scratch/crm-history/spec.md, «Ответы владельца (2026-12-02)», ответ 2). Подготовка к откату
// правок и удалений заметок ключом (тикет crm-history/13).
//
// - note.deleted_by_api_key_id — ключ API, положивший заметку в корзину (удаление заметки ключом,
//   apps/api/src/notes/notes.ts); deleted_by (0033) по-прежнему только пользователь. Ключ — того
//   же проекта, что заметка (составной внешний ключ, как author_api_key_id в 0023); строки ключа
//   не удаляются, поэтому ссылка не рвётся. Столбец заполнен только в корзине и не вместе с
//   deleted_by (проверка note_deleted_by_api_key_in_trash). Роли приложения — право менять
//   столбец: положить в корзину и вернуть.
// - Строки истории заметки (change_log, вид 'note') несут её текст, а у роли приложения нет
//   DELETE на change_log. Их стирает триггер note_history_purge после удаления строки note — как
//   registration_history_purge (0030): окончательное удаление из корзины, удаление по сессии,
//   каскад при окончательном удалении сделки, контакта, организации и проекта. Текст не живёт
//   дольше заметки. Строки history_operation_record (0031) триггер не трогает: откат узнаёт
//   стёртую заметку («видалено остаточно»).
// - down: триггер, функция и столбец уходят; строки истории `text` стираются — без триггера
//   текст пережил бы заметку.

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`alter table note add column deleted_by_api_key_id uuid`.execute(db)
  await sql`
    alter table note
      add constraint note_deleted_by_api_key_fkey foreign key (project_id, deleted_by_api_key_id)
        references api_key (project_id, id),
      add constraint note_deleted_by_api_key_in_trash
        check (deleted_by_api_key_id is null or (deleted_at is not null and deleted_by is null))
  `.execute(db)
  await sql`grant update (deleted_by_api_key_id) on note to alpi_app`.execute(db)

  await sql`
    create function note_history_purge() returns trigger
      language plpgsql
      security definer
      set search_path = pg_catalog, pg_temp
    as $$
    begin
      delete from public.change_log l
        where l.project_id = old.project_id
          and l.entity_type = 'note'
          and l.entity_id = old.id;
      return null;
    end
    $$
  `.execute(db)
  await sql`revoke all on function note_history_purge() from public`.execute(db)
  await sql`
    create trigger note_history_purge after delete on note
      for each row execute function note_history_purge()
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop trigger note_history_purge on note`.execute(db)
  await sql`drop function note_history_purge()`.execute(db)
  // Схема 0033 не хранит текст заметки в истории.
  await sql`delete from change_log where entity_type = 'note' and field = 'text'`.execute(db)
  // Право на столбец, внешний ключ и проверка уходят вместе со столбцом.
  await sql`alter table note drop column deleted_by_api_key_id`.execute(db)
}
