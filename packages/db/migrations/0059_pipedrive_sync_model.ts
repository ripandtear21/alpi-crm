import { type Kysely, sql } from 'kysely'

// Модель синхронизации с Pipedrive (тикет crm-pipedrive-sync/02; ADR 0008 — зеркало Pipedrive
// до дня перехода; .scratch/crm-pipedrive-sync/spec.md, «Модель данных»).
//
// - project.pipedrive_mirror — проект в зеркале Pipedrive; project.pipedrive_switched_at — когда
//   вышел из зеркала. Права роли приложения на project не меняются: только select
//   (0001_project_isolation). Флаг ставит и снимает служебная роль (setPipedriveMirror,
//   packages/db/src/project.ts).
// - Таблицы аккаунта — pipedrive_route (маршрут воронки Pipedrive в проект), pipedrive_cursor
//   (состояние по сущности), pipedrive_inbox (события вебхука, без тела). Общие для всех
//   проектов, как project: без row-level security. У pipedrive_route есть project_id, но это
//   ссылка маршрута, а не принадлежность строки проекту: маршрут читает синхронизация до выбора
//   проекта. Роли приложения — select, insert, update, delete: пишут их только синхронизация и
//   маршрут администратора системы (тикет 21).
// - pipedrive_issue — проблемы синхронизации: только id, коды и время, без названий и имён
//   (проверки строк ниже не пускают пробелы и кириллицу). Row-level security project_isolation,
//   как в 0001: роль приложения видит и пишет только строки текущего проекта. Строки без проекта
//   (NO_ROUTE, UNKNOWN_USER до выбора проекта) политика не показывает никому, кроме владельца
//   таблиц: их пишут и читают только функции SECURITY DEFINER pipedrive_account_issue_raise,
//   pipedrive_account_issue_resolve и pipedrive_account_issues. Открытая проблема одна на
//   (entity, pipedrive_id, code, project_id): частичный уникальный индекс с nulls not distinct —
//   две открытые проблемы без проекта с одним ключом тоже нарушают уникальность.
// - pipedrive_unmapped — значения Pipedrive, которым нет места в CRM; row-level security
//   project_isolation.
// - deal_touch (0040_deal_touch) пропускает запись синхронизации: транзакция с
//   app.sync_source = 'pipedrive' (withSyncProject, apps/api/src/pipedrive-sync/context.ts)
//   «Час оновлення» сделки не сдвигает — updated_at синхронизация пишет из Pipedrive.
// - pipedrive_apply_source_times — время записи из Pipedrive в столбцы, которые роль приложения
//   при вставке не пишет (SOURCE_TIMES ниже).
//
// Правила функций SECURITY DEFINER — как в 0003_projects: search_path = pg_catalog, pg_temp,
// таблицы со схемой public, EXECUTE отозван у PUBLIC и выдан только alpi_app.

/**
 * Столбцы времени, которые роль приложения при вставке записи не пишет (нет права INSERT на
 * столбец; сверено с правами миграций 0009, 0010, 0012, 0036 и проверено тестом
 * project-isolation.test.ts): только их pipedrive_apply_source_times и меняет. won_at, lost_at,
 * task.done_at и deal_product.created_at роль приложения вставляет сама (0010, 0036, 0011), их
 * здесь нет. deleted_at, merged_at, archived_at — отметки корзины, слияния и архива, не время из
 * Pipedrive.
 */
export const SOURCE_TIMES = {
  deal: ['created_at', 'updated_at', 'stage_changed_at'],
  contact: ['created_at', 'updated_at'],
  organization: ['created_at', 'updated_at'],
  note: ['created_at', 'updated_at'],
  file: ['created_at'],
  task: ['created_at', 'updated_at'],
} as const

/** Таблицы аккаунта: без project_id-изоляции, роли приложения — все права на строки. */
const ACCOUNT_TABLES = ['pipedrive_route', 'pipedrive_cursor', 'pipedrive_inbox'] as const

/** Таблицы данных проекта: row-level security project_isolation. */
const PROJECT_TABLES = ['pipedrive_issue', 'pipedrive_unmapped'] as const

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table project
      add column pipedrive_mirror boolean not null default false,
      add column pipedrive_switched_at timestamptz
  `.execute(db)

  await sql`
    create table pipedrive_route (
      id uuid primary key default gen_random_uuid(),
      pipedrive_pipeline_id integer not null unique,
      project_id uuid not null references project (id) on delete cascade,
      pipeline_code text not null check (btrim(pipeline_code) <> '' and char_length(pipeline_code) <= 100),
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    )
  `.execute(db)
  await sql`
    create table pipedrive_cursor (
      entity text primary key check (entity ~ '^[a-z_]{1,50}$'),
      last_update_time timestamptz,
      last_poll_at timestamptz,
      last_full_at timestamptz,
      backfill_state jsonb check (backfill_state is null or jsonb_typeof(backfill_state) = 'object')
    )
  `.execute(db)
  await sql`
    create table pipedrive_inbox (
      id uuid primary key default gen_random_uuid(),
      meta_id text not null unique check (char_length(meta_id) between 1 and 200),
      entity text not null check (entity ~ '^[a-z_]{1,50}$'),
      action text not null check (action ~ '^[a-z_]{1,50}$'),
      pipedrive_id text not null check (pipedrive_id ~ '^[0-9A-Za-z_:.-]{1,200}$'),
      received_at timestamptz not null default now(),
      processed_at timestamptz
    )
  `.execute(db)

  await sql`
    create table pipedrive_issue (
      id uuid primary key default gen_random_uuid(),
      project_id uuid references project (id) on delete cascade,
      entity text not null check (entity ~ '^[a-z_]{1,50}$'),
      pipedrive_id text not null check (pipedrive_id ~ '^[0-9A-Za-z_:.-]{1,200}$'),
      code text not null check (code ~ '^[A-Z][A-Z0-9_]{0,63}$'),
      blocking boolean not null default false,
      first_seen_at timestamptz not null default now(),
      last_seen_at timestamptz not null default now(),
      resolved_at timestamptz
    )
  `.execute(db)
  await sql`
    create unique index pipedrive_issue_open_idx
      on pipedrive_issue (entity, pipedrive_id, code, project_id) nulls not distinct
      where resolved_at is null
  `.execute(db)
  await sql`
    create table pipedrive_unmapped (
      id uuid primary key default gen_random_uuid(),
      project_id uuid not null references project (id) on delete cascade,
      entity_type text not null check (entity_type ~ '^[a-z_]{1,50}$'),
      entity_id text not null check (char_length(entity_id) between 1 and 200),
      data jsonb not null default '{}'::jsonb check (jsonb_typeof(data) = 'object'),
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      unique (project_id, entity_type, entity_id)
    )
  `.execute(db)

  for (const table of PROJECT_TABLES) {
    await sql`alter table ${sql.table(table)} enable row level security`.execute(db)
    // Строка без проекта (pipedrive_issue.project_id is null): сравнение с NULL ложно — роль
    // приложения её не видит и не может вставить.
    await sql`
      create policy project_isolation on ${sql.table(table)}
        using (project_id = nullif(current_setting('app.project_id', true), '')::uuid)
        with check (project_id = nullif(current_setting('app.project_id', true), '')::uuid)
    `.execute(db)
  }

  for (const table of ACCOUNT_TABLES) {
    await sql`grant select, insert, update, delete on ${sql.table(table)} to alpi_app`.execute(db)
  }
  // Проблемы не удаляются: решённая проблема закрывается resolved_at.
  await sql`grant select, insert, update on pipedrive_issue to alpi_app`.execute(db)
  await sql`grant select, insert, update, delete on pipedrive_unmapped to alpi_app`.execute(db)

  await createAccountIssueFunctions(db)
  await createApplySourceTimes(db)
}

/** Функции проблем без проекта: открыть (или продлить), закрыть, прочитать. */
async function createAccountIssueFunctions(db: Kysely<unknown>): Promise<void> {
  await sql`
    create function public.pipedrive_account_issue_raise(
      p_entity text, p_pipedrive_id text, p_code text, p_blocking boolean
    ) returns uuid
      language plpgsql
      security definer
      set search_path = pg_catalog, pg_temp
    as $$
    begin
      raise exception 'not implemented';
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
    begin
      raise exception 'not implemented';
    end
    $$
  `.execute(db)
  await sql`
    create function public.pipedrive_account_issues()
      returns table (
        id uuid, entity text, pipedrive_id text, code text, blocking boolean,
        first_seen_at timestamptz, last_seen_at timestamptz, resolved_at timestamptz
      )
      language plpgsql
      security definer
      set search_path = pg_catalog, pg_temp
    as $$
    begin
      raise exception 'not implemented';
    end
    $$
  `.execute(db)
  for (const signature of [
    'pipedrive_account_issue_raise(text, text, text, boolean)',
    'pipedrive_account_issue_resolve(text, text, text)',
    'pipedrive_account_issues()',
  ]) {
    await sql.raw(`revoke execute on function public.${signature} from public`).execute(db)
    await sql.raw(`grant execute on function public.${signature} to alpi_app`).execute(db)
  }
}

async function createApplySourceTimes(db: Kysely<unknown>): Promise<void> {
  await sql`
    create function public.pipedrive_apply_source_times(p_entity text, p_id uuid, p_times jsonb)
      returns void
      language plpgsql
      security definer
      set search_path = pg_catalog, pg_temp
    as $$
    begin
      raise exception 'not implemented';
    end
    $$
  `.execute(db)
  await sql`
    revoke execute on function public.pipedrive_apply_source_times(text, uuid, jsonb) from public
  `.execute(db)
  await sql`
    grant execute on function public.pipedrive_apply_source_times(text, uuid, jsonb) to alpi_app
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop function public.pipedrive_apply_source_times(text, uuid, jsonb)`.execute(db)
  await sql`drop function public.pipedrive_account_issues()`.execute(db)
  await sql`drop function public.pipedrive_account_issue_resolve(text, text, text)`.execute(db)
  await sql`
    drop function public.pipedrive_account_issue_raise(text, text, text, boolean)
  `.execute(db)
  for (const table of [...PROJECT_TABLES, ...ACCOUNT_TABLES]) {
    await sql`drop table ${sql.table(table)}`.execute(db)
  }
  await sql`
    alter table project drop column pipedrive_switched_at, drop column pipedrive_mirror
  `.execute(db)
}
