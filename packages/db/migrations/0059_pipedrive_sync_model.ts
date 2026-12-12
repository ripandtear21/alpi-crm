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
//   при вставке не пишет (SOURCE_TIMES ниже). Проект — только из app.project_id; запись должна
//   быть в этом проекте и иметь в нём ссылку external_link с source = 'pipedrive', иначе ошибка.
//   После stage_changed_at сделки функция ставит то же время входу в текущий этап
//   (deal_stage_entry), который триггер 0043 при вставке записал «сейчас».
// - Флаг app.sync_source защитой НЕ является: настройку транзакции выставляет любая роль, в том
//   числе роль приложения из любого кода. Флаг лишь отличает запись синхронизации от обычной
//   (deal_touch, pipedrive_apply_source_times). Защита pipedrive_apply_source_times — проверка
//   проекта и ссылки pipedrive: запись, созданную в CRM или чужого проекта, функция не трогает,
//   и пишет она только столбцы белого списка.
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
  // Номер Pipedrive записи CRM: ответы сделки, контакта, организации и страницы их списков ищут
  // ссылку по записи (тикет crm-pipedrive-sync/03, pipedriveIds в apps/api/src/contacts/contacts.ts),
  // а уникальный ключ external_link (0001) начинается с external_id и такому поиску не помогает.
  // После первичной загрузки (тикет 15) в external_link — все перенесённые записи.
  await sql`
    create index external_link_entity_idx
      on external_link (project_id, entity_type, source, entity_id)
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
  await dealTouch(true).execute(db)
}

/** Функции проблем без проекта: открыть (или продлить), закрыть, прочитать. */
async function createAccountIssueFunctions(db: Kysely<unknown>): Promise<void> {
  // Только строки project_id is null: функции обходят RLS (владелец таблиц), поэтому условие на
  // проект — в каждом запросе. app.project_id транзакции не читается: внутри withProject(A)
  // проблема аккаунта всё равно пишется без проекта.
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
  await sql`
    create function public.pipedrive_account_issues()
      returns table (
        id uuid, entity text, pipedrive_id text, code text, blocking boolean,
        first_seen_at timestamptz, last_seen_at timestamptz, resolved_at timestamptz
      )
      language sql
      stable
      security definer
      set search_path = pg_catalog, pg_temp
    as $$
      select i.id, i.entity, i.pipedrive_id, i.code, i.blocking, i.first_seen_at, i.last_seen_at,
        i.resolved_at
      from public.pipedrive_issue i
      where i.project_id is null
      order by i.last_seen_at desc, i.id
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

/**
 * pipedrive_apply_source_times(p_entity, p_id, p_times): p_times — объект «столбец → время
 * строкой ISO». Белый список — SOURCE_TIMES (выражение case в теле функции). Порядок проверок:
 * флаг синхронизации, проект транзакции, сущность и столбцы, ссылка pipedrive в проекте, сама
 * запись в проекте. Любая ошибка — исключение, оператор откатывается, ничего не изменено.
 */
async function createApplySourceTimes(db: Kysely<unknown>): Promise<void> {
  const allowed = sql.join(
    Object.entries(SOURCE_TIMES).map(
      ([entity, columns]) =>
        sql`when ${sql.lit(entity)} then array[${sql.join(columns.map((c) => sql.lit(c)))}]::text[]`,
    ),
    sql` `,
  )
  await sql`
    create function public.pipedrive_apply_source_times(p_entity text, p_id uuid, p_times jsonb)
      returns void
      language plpgsql
      security definer
      set search_path = pg_catalog, pg_temp
    as $$
    declare
      v_project uuid;
      v_allowed text[];
      v_key text;
      v_set text;
      v_count integer;
    begin
      if coalesce(current_setting('app.sync_source', true), '') <> 'pipedrive' then
        raise exception
          'время Pipedrive пишется только в транзакции синхронизации (app.sync_source = pipedrive)'
          using errcode = 'insufficient_privilege';
      end if;
      v_project := nullif(current_setting('app.project_id', true), '')::uuid;
      if v_project is null then
        raise exception 'проект не выставлен' using errcode = 'insufficient_privilege';
      end if;
      v_allowed := case p_entity ${allowed} else null end;
      if v_allowed is null then
        raise exception 'сущность % не принимает время Pipedrive', p_entity
          using errcode = 'invalid_parameter_value';
      end if;
      if p_times is null or jsonb_typeof(p_times) <> 'object' or p_times = '{}'::jsonb then
        raise exception 'пустой набор: % не принимает время Pipedrive без столбцов', p_entity
          using errcode = 'invalid_parameter_value';
      end if;
      for v_key in select k from jsonb_object_keys(p_times) as k loop
        if not (v_key = any (v_allowed)) then
          raise exception 'столбец %.% не принимает время Pipedrive', p_entity, v_key
            using errcode = 'invalid_parameter_value';
        end if;
        if jsonb_typeof(p_times -> v_key) <> 'string' then
          raise exception 'столбец %.% не принимает время Pipedrive: нужна строка времени',
            p_entity, v_key
            using errcode = 'invalid_parameter_value';
        end if;
      end loop;
      if not exists (
        select from public.external_link l
        where l.project_id = v_project and l.entity_type = p_entity and l.source = 'pipedrive'
          and l.entity_id = p_id::text
      ) then
        raise exception 'запись % % не связана с Pipedrive в текущем проекте', p_entity, p_id
          using errcode = 'insufficient_privilege';
      end if;
      -- Имена столбцов — из белого списка (проверены выше) и всё равно через %I.
      select string_agg(format('%I = ($1 ->> %L)::timestamptz', k, k), ', ')
        into v_set
        from jsonb_object_keys(p_times) as k;
      execute format('update public.%I set %s where id = $2 and project_id = $3', p_entity, v_set)
        using p_times, p_id, v_project;
      get diagnostics v_count = row_count;
      if v_count = 0 then
        raise exception 'запись % % не связана с Pipedrive в текущем проекте', p_entity, p_id
          using errcode = 'insufficient_privilege';
      end if;
      -- Вход в текущий этап: последняя строка deal_stage_entry этой сделки и её этапа получает
      -- время stage_changed_at. Такой вход уже есть (повтор) — ничего не меняется.
      if p_entity = 'deal' and p_times ? 'stage_changed_at' then
        update public.deal_stage_entry e set entered_at = d.stage_changed_at
          from public.deal d
          where d.id = p_id and d.project_id = v_project
            and e.id = (
              select e2.id from public.deal_stage_entry e2
              where e2.project_id = d.project_id and e2.deal_id = d.id
                and e2.stage_id = d.stage_id
              order by e2.entered_at desc
              limit 1
            )
            and not exists (
              select from public.deal_stage_entry e3
              where e3.project_id = d.project_id and e3.deal_id = d.id
                and e3.stage_id = d.stage_id and e3.entered_at = d.stage_changed_at
            );
      end if;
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

/**
 * Тело deal_touch (0040_deal_touch). `skipSync` — с пропуском транзакции синхронизации
 * (app.sync_source = 'pipedrive'); без него — прежнее тело 0040, для отката.
 */
function dealTouch(skipSync: boolean) {
  const skip = skipSync
    ? sql`
      if current_setting('app.sync_source', true) = 'pipedrive' then
        return null;
      end if;`
    : sql``
  return sql`
    create or replace function public.deal_touch() returns trigger
      language plpgsql
      set search_path = pg_catalog, pg_temp
    as $$
    declare
      deal_ids uuid[];
    begin${skip}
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
  `
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await dealTouch(false).execute(db)
  await sql`drop function public.pipedrive_apply_source_times(text, uuid, jsonb)`.execute(db)
  await sql`drop function public.pipedrive_account_issues()`.execute(db)
  await sql`drop function public.pipedrive_account_issue_resolve(text, text, text)`.execute(db)
  await sql`
    drop function public.pipedrive_account_issue_raise(text, text, text, boolean)
  `.execute(db)
  await sql`drop index external_link_entity_idx`.execute(db)
  for (const table of [...PROJECT_TABLES, ...ACCOUNT_TABLES]) {
    await sql`drop table ${sql.table(table)}`.execute(db)
  }
  await sql`
    alter table project drop column pipedrive_switched_at, drop column pipedrive_mirror
  `.execute(db)
}
