import { type Kysely, sql } from 'kysely'

// Кто и когда изменил текст заметки и удалённая человеком заметка из Pipedrive (тикет crm-deals/30;
// .scratch/crm-mvp/spec.md, 13.0.5, пункт 26).
//
// - note.edited_at и edited_by или edited_by_api_key_id — последняя правка текста: чужую заметку
//   теперь меняет и тот, кто может удалять, а автор (author_id) остаётся прежним. Редактор —
//   пользователь или ключ API того же проекта, ровно один, и только вместе с временем (проверка
//   note_one_editor). null — текст не меняли; у прежних заметок правка неизвестна.
// - external_link.removed_version — версия (note.updated_at) заметки, которую убрал в корзину человек
//   или ключ и которой в базе уже нет: корзина стёрла её через 30 дней или её стёрли вручную. Ссылка
//   на Pipedrive остаётся, и по этой отметке загрузка не создаёт ту же версию заново
//   (apps/api/src/pipedrive-sync/notes.ts). Ставит триггер note_removed_version, с правами
//   вызывающего: роль приложения и так меняет external_link своего проекта. Заметки, которую убрала
//   синхронизация (автора корзины нет), отметка не касается.
// - Индекс по владельцу контакта уже есть: contact_owner_idx (project_id, owner_id), 0053.
// - Откат: отметки уходят вместе со столбцами; текст заметок, их авторы и история не меняются.

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table note
      add column edited_at timestamptz,
      add column edited_by text references "user" (id),
      add column edited_by_api_key_id uuid,
      add constraint note_edited_by_api_key_fkey foreign key (project_id, edited_by_api_key_id)
        references api_key (project_id, id),
      add constraint note_one_editor
        check (num_nonnulls(edited_by, edited_by_api_key_id) = (edited_at is not null)::int)
  `.execute(db)
  await sql`grant update (edited_at, edited_by, edited_by_api_key_id) on note to alpi_app`.execute(
    db,
  )

  await sql`alter table external_link add column removed_version timestamptz`.execute(db)
  await sql`
    create function note_removed_version() returns trigger
      language plpgsql
      set search_path = pg_catalog, pg_temp
    as $$
    begin
      update public.external_link l
        set removed_version = old.updated_at
        where l.project_id = old.project_id
          and l.entity_type = 'note'
          and l.entity_id = old.id::text;
      return null;
    end
    $$
  `.execute(db)
  await sql`revoke all on function note_removed_version() from public`.execute(db)
  await sql`
    create trigger note_removed_version after delete on note
      for each row
      when (old.deleted_at is not null
        and num_nonnulls(old.deleted_by, old.deleted_by_api_key_id) > 0)
      execute function note_removed_version()
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop trigger note_removed_version on note`.execute(db)
  await sql`drop function note_removed_version()`.execute(db)
  await sql`alter table external_link drop column removed_version`.execute(db)
  // Права на столбцы, внешние ключи и проверка уходят вместе со столбцами.
  await sql`
    alter table note
      drop column edited_by_api_key_id,
      drop column edited_by,
      drop column edited_at
  `.execute(db)
}
