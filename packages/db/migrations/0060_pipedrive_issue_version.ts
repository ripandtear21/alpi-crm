import { type Kysely, sql } from 'kysely'

// Версия Pipedrive у проблемы синхронизации (тикет crm-pipedrive-sync/16; долг тикета 11,
// «Результат», пункты (а)–(г)): `pipedrive_issue.source_time` — `update_time` записи Pipedrive,
// версия которой подняла проблему. Опоздавшая старая версия записи не закрывает проблему более
// новой версии (в том числе в другом проекте), а та же или более новая — закрывает.
//
// - Таблица та же: project_id и row-level security project_isolation из 0059 действуют и на
//   новый столбец (тест изоляции — project-isolation.test.ts). Права роли приложения на таблицу
//   (select, insert, update) не меняются.
// - Повторное открытие проблемы хранит самую новую версию: greatest(прежняя, новая) — null не в
//   счёт (greatest в PostgreSQL пропускает null).
// - Закрытие с версией закрывает проблему без версии или с версией не новее; закрытие без версии
//   (удаление в Pipedrive, объединение, проход справочников) — любую, как раньше.
// - Функции проблем без проекта (SECURITY DEFINER из 0059) получают параметр версии; прежние
//   подписи удаляются. Правила те же: search_path = pg_catalog, pg_temp, таблица со схемой,
//   EXECUTE только alpi_app, только строки project_id is null.

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`alter table pipedrive_issue add column source_time timestamptz`.execute(db)

  await sql`
    drop function public.pipedrive_account_issue_raise(text, text, text, boolean)
  `.execute(db)
  await sql`drop function public.pipedrive_account_issue_resolve(text, text, text)`.execute(db)

  await sql`
    create function public.pipedrive_account_issue_raise(
      p_entity text, p_pipedrive_id text, p_code text, p_blocking boolean,
      p_source_time timestamptz
    ) returns uuid
      language plpgsql
      security definer
      set search_path = pg_catalog, pg_temp
    as $$
    declare
      v_id uuid;
    begin
      insert into public.pipedrive_issue as i
          (project_id, entity, pipedrive_id, code, blocking, source_time)
        values (null, p_entity, p_pipedrive_id, p_code, coalesce(p_blocking, false), p_source_time)
        on conflict (entity, pipedrive_id, code, project_id) where resolved_at is null
        do update set last_seen_at = now(), blocking = excluded.blocking,
          source_time = greatest(i.source_time, excluded.source_time)
          where i.project_id is null
        returning i.id into v_id;
      return v_id;
    end
    $$
  `.execute(db)
  await sql`
    create function public.pipedrive_account_issue_resolve(
      p_entity text, p_pipedrive_id text, p_code text, p_source_time timestamptz
    ) returns integer
      language plpgsql
      security definer
      set search_path = pg_catalog, pg_temp
    as $$
    declare
      v_count integer;
    begin
      update public.pipedrive_issue i set resolved_at = now()
        where i.project_id is null and i.entity = p_entity and i.pipedrive_id = p_pipedrive_id
          and i.code = p_code and i.resolved_at is null
          and (p_source_time is null or i.source_time is null or i.source_time <= p_source_time);
      get diagnostics v_count = row_count;
      return v_count;
    end
    $$
  `.execute(db)
  for (const signature of [
    'pipedrive_account_issue_raise(text, text, text, boolean, timestamptz)',
    'pipedrive_account_issue_resolve(text, text, text, timestamptz)',
  ]) {
    await sql.raw(`revoke execute on function public.${signature} from public`).execute(db)
    await sql.raw(`grant execute on function public.${signature} to alpi_app`).execute(db)
  }
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    drop function public.pipedrive_account_issue_raise(text, text, text, boolean, timestamptz)
  `.execute(db)
  await sql`
    drop function public.pipedrive_account_issue_resolve(text, text, text, timestamptz)
  `.execute(db)
  await sql`
    create function public.pipedrive_account_issue_raise(
      p_entity text, p_pipedrive_id text, p_code text, p_blocking boolean
    ) returns uuid
      language plpgsql
      security definer
      set search_path = pg_catalog, pg_temp
    as $$
    declare
      v_id uuid;
    begin
      insert into public.pipedrive_issue as i (project_id, entity, pipedrive_id, code, blocking)
        values (null, p_entity, p_pipedrive_id, p_code, coalesce(p_blocking, false))
        on conflict (entity, pipedrive_id, code, project_id) where resolved_at is null
        do update set last_seen_at = now(), blocking = excluded.blocking
          where i.project_id is null
        returning i.id into v_id;
      return v_id;
    end
    $$
  `.execute(db)
  await sql`
    create function public.pipedrive_account_issue_resolve(
      p_entity text, p_pipedrive_id text, p_code text
    ) returns integer
      language plpgsql
      security definer
      set search_path = pg_catalog, pg_temp
    as $$
    declare
      v_count integer;
    begin
      update public.pipedrive_issue i set resolved_at = now()
        where i.project_id is null and i.entity = p_entity and i.pipedrive_id = p_pipedrive_id
          and i.code = p_code and i.resolved_at is null;
      get diagnostics v_count = row_count;
      return v_count;
    end
    $$
  `.execute(db)
  for (const signature of [
    'pipedrive_account_issue_raise(text, text, text, boolean)',
    'pipedrive_account_issue_resolve(text, text, text)',
  ]) {
    await sql.raw(`revoke execute on function public.${signature} from public`).execute(db)
    await sql.raw(`grant execute on function public.${signature} to alpi_app`).execute(db)
  }
  await sql`alter table pipedrive_issue drop column source_time`.execute(db)
}
