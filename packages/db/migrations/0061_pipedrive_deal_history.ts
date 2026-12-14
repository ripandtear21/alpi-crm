import { type Kysely, sql } from 'kysely'

// История сделок из changelog Pipedrive (тикет crm-pipedrive-sync/19; ADR 0008, «Consequences»;
// spec.md, «Модель данных»; возражение 1 критика — замена строк change_log только функцией
// SECURITY DEFINER, права роли приложения не расширяются).
//
// - change_log.source: 'pipedrive' у строк, перенесённых из changelog Pipedrive; у своих строк
//   CRM — null. Роль приложения пишет change_log по-прежнему (вставка), но не столбец source:
//   право INSERT на таблицу заменено правом на все столбцы, кроме него. Так перенесённые строки
//   появляются только функцией pipedrive_replace_deal_history, а своя строка CRM не выдаёт себя
//   за перенесённую (её не стёр бы следующий проход и не пропустил бы откат).
// - pipedrive_replace_deal_history(p_deal_id, p_rows) заменяет строки change_log сделки с
//   source = 'pipedrive' строками p_rows (occurred_at, actor_id, field, before, after) — одним
//   вызовом: удаление и вставка в одной транзакции. Свои строки CRM (source is null) не трогает.
// - pipedrive_replace_stage_entries(p_deal_id, p_entries) заменяет строки deal_stage_entry сделки
//   входами «этап, время входа» (stage_id, entered_at) из changelog и текущим этапом сделки
//   (stage_id, stage_changed_at), если входы им не кончаются — как заполнение прошлого 0043.
// - Требования к обеим (spec.md): search_path = pg_catalog, pg_temp и таблицы со схемой, как у
//   deal_stage_entry_record (0043); работают только при app.sync_source = 'pipedrive'
//   (withSyncProject) — иначе ошибка; проект — только из app.project_id, пустой — ошибка;
//   проект должен быть в зеркале (project.pipedrive_mirror): вышедший из него ведёт CRM, и
//   замена стёрла бы входы в этапы, записанные после перехода; сделка p_deal_id должна быть в этом проекте и связана в нём с Pipedrive (external_link,
//   source = 'pipedrive'), иначе ошибка без изменений; не больше MAX_ROWS строк за вызов; автор
//   строки истории — участник этого проекта (в том числе отключённый: отключённые в Pipedrive
//   пользователи остаются авторами истории, ADR 0008). Флаг синхронизации защитой не является
//   (0059): защита — проект транзакции, ссылка pipedrive сделки и то, что функция трогает только
//   строки этой сделки (у журнала — только source = 'pipedrive').
// - Перенесённое прошлое — не операция истории: при описании операции в транзакции
//   (app.history_operation, apps/api/src/history/operation.ts) функция журнала отказывает, иначе
//   триггер change_log_operation (0031) записал бы строки Pipedrive в откатываемую операцию.
// - Сделку функции блокируют (for no key update) до изменений: запись этой же сделки опросом
//   (UPDATE deal, триггер 0043 пишет вход в этап) ждёт конца замены и наоборот.
// - history_undo_item: строка отчёта отката «перенесённая история Pipedrive не откатывается» —
//   причина NOT_UNDOABLE с кодом PIPEDRIVE_HISTORY (apps/api/src/history/undo/engine.ts); прежде
//   код (`detail`) был только у REFUSED.
// - EXECUTE отозван у PUBLIC и выдан только alpi_app (правила 0003_projects).

/** Самое большее строк за один вызов функции (тикет 19). */
export const MAX_ROWS = 10_000

/** Код строки отчёта отката о перенесённой истории Pipedrive. */
export const PIPEDRIVE_HISTORY_DETAIL = 'PIPEDRIVE_HISTORY'

/** Общие проверки обеих функций: флаг синхронизации, проект, размер входа, сделка и ссылка. */
const GUARDS = sql.raw(`
      if coalesce(current_setting('app.sync_source', true), '') <> 'pipedrive' then
        raise exception
          'история Pipedrive пишется только в транзакции синхронизации (app.sync_source = pipedrive)'
          using errcode = 'insufficient_privilege';
      end if;
      v_project := nullif(current_setting('app.project_id', true), '')::uuid;
      if v_project is null then
        raise exception 'проект не выставлен' using errcode = 'insufficient_privilege';
      end if;
      -- Проект, вышедший из зеркала (переход, тикет 22), ведёт CRM: его историю и входы в этапы
      -- Pipedrive больше не переписывает.
      if not exists (
        select from public.project p where p.id = v_project and p.pipedrive_mirror
      ) then
        raise exception 'проект % не в зеркале Pipedrive', v_project
          using errcode = 'insufficient_privilege';
      end if;
      if p_items is null or jsonb_typeof(p_items) <> 'array' then
        raise exception 'ожидается массив строк' using errcode = 'invalid_parameter_value';
      end if;
      if jsonb_array_length(p_items) > ${MAX_ROWS} then
        raise exception 'больше ${MAX_ROWS} строк за вызов: %', jsonb_array_length(p_items)
          using errcode = 'program_limit_exceeded';
      end if;
      if exists (select from jsonb_array_elements(p_items) r where jsonb_typeof(r) <> 'object') then
        raise exception 'строка — не объект' using errcode = 'invalid_parameter_value';
      end if;
      perform 1 from public.deal d
        where d.id = p_deal_id and d.project_id = v_project
        for no key update;
      if not found or not exists (
        select from public.external_link l
        where l.project_id = v_project and l.entity_type = 'deal' and l.source = 'pipedrive'
          and l.entity_id = p_deal_id::text
      ) then
        raise exception 'сделка % не связана с Pipedrive в текущем проекте', p_deal_id
          using errcode = 'insufficient_privilege';
      end if;
`)

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table change_log add column source text
      constraint change_log_source_check check (source is null or source = 'pipedrive')
  `.execute(db)
  // Вставка роли приложения — все столбцы, кроме source (список — из каталога, чтобы не
  // разойтись со столбцами прежних миграций).
  await sql`revoke insert on change_log from alpi_app`.execute(db)
  await sql`
    do $$
    begin
      execute format('grant insert (%s) on change_log to alpi_app', (
        select string_agg(quote_ident(column_name), ', ' order by ordinal_position)
        from information_schema.columns
        where table_schema = 'public' and table_name = 'change_log' and column_name <> 'source'
      ));
    end
    $$
  `.execute(db)

  await sql`
    create function public.pipedrive_replace_deal_history(p_deal_id uuid, p_items jsonb)
      returns integer
      language plpgsql
      security definer
      set search_path = pg_catalog, pg_temp
    as $$
    declare
      v_project uuid;
      v_count integer;
    begin
      ${GUARDS}
      if nullif(current_setting('app.history_operation', true), '') is not null then
        raise exception 'история Pipedrive — не операция истории: описание операции в транзакции'
          using errcode = 'insufficient_privilege';
      end if;
      if exists (
        select from jsonb_array_elements(p_items) r
        where jsonb_typeof(r -> 'occurred_at') is distinct from 'string'
          or jsonb_typeof(r -> 'field') is distinct from 'string'
          or coalesce(jsonb_typeof(r -> 'actor_id'), 'null') not in ('string', 'null')
      ) then
        raise exception 'строка истории: нужны occurred_at и field строкой, actor_id — строка или null'
          using errcode = 'invalid_parameter_value';
      end if;
      if exists (
        select from jsonb_array_elements(p_items) r
        where r ->> 'actor_id' is not null
          and not exists (
            select from public.project_member m
            where m.project_id = v_project and m.user_id = r ->> 'actor_id'
          )
      ) then
        raise exception 'автор строки истории — не участник текущего проекта'
          using errcode = 'insufficient_privilege';
      end if;

      delete from public.change_log
        where project_id = v_project and entity_type = 'deal' and entity_id = p_deal_id
          and source = 'pipedrive';
      insert into public.change_log
          (project_id, occurred_at, actor_id, entity_type, entity_id, field, before, after, source)
        select v_project, (r.value ->> 'occurred_at')::timestamptz, r.value ->> 'actor_id', 'deal',
          p_deal_id, r.value ->> 'field', coalesce(r.value -> 'before', 'null'::jsonb),
          coalesce(r.value -> 'after', 'null'::jsonb), 'pipedrive'
        from jsonb_array_elements(p_items) with ordinality as r(value, n)
        order by r.n;
      get diagnostics v_count = row_count;
      return v_count;
    end
    $$
  `.execute(db)

  await sql`
    create function public.pipedrive_replace_stage_entries(p_deal_id uuid, p_items jsonb)
      returns integer
      language plpgsql
      security definer
      set search_path = pg_catalog, pg_temp
    as $$
    declare
      v_project uuid;
      v_count integer;
    begin
      ${GUARDS}
      if exists (
        select from jsonb_array_elements(p_items) r
        where jsonb_typeof(r -> 'stage_id') is distinct from 'string'
          or jsonb_typeof(r -> 'entered_at') is distinct from 'string'
      ) then
        raise exception 'вход в этап: нужны stage_id и entered_at строкой'
          using errcode = 'invalid_parameter_value';
      end if;

      delete from public.deal_stage_entry where project_id = v_project and deal_id = p_deal_id;
      -- Этап чужого проекта не вставится: внешний ключ (project_id, stage_id) на stage.
      insert into public.deal_stage_entry (project_id, deal_id, stage_id, entered_at)
        select v_project, p_deal_id, (r ->> 'stage_id')::uuid, (r ->> 'entered_at')::timestamptz
        from jsonb_array_elements(p_items) r
        on conflict do nothing;
      -- Текущий этап — если входы им не кончаются (или входов нет), как заполнение 0043.
      insert into public.deal_stage_entry (project_id, deal_id, stage_id, entered_at)
        select d.project_id, d.id, d.stage_id, d.stage_changed_at
        from public.deal d
        where d.id = p_deal_id and d.project_id = v_project
          and d.stage_id is distinct from (
            select e.stage_id from public.deal_stage_entry e
            where e.project_id = v_project and e.deal_id = p_deal_id
            order by e.entered_at desc, e.id desc
            limit 1
          )
        on conflict do nothing;
      select count(*) into v_count from public.deal_stage_entry
        where project_id = v_project and deal_id = p_deal_id;
      return v_count;
    end
    $$
  `.execute(db)

  for (const fn of ['pipedrive_replace_deal_history', 'pipedrive_replace_stage_entries']) {
    await sql.raw(`revoke execute on function public.${fn}(uuid, jsonb) from public`).execute(db)
    await sql.raw(`grant execute on function public.${fn}(uuid, jsonb) to alpi_app`).execute(db)
  }

  await sql`alter table history_undo_item drop constraint history_undo_item_detail`.execute(db)
  await sql`
    alter table history_undo_item add constraint history_undo_item_detail check (
      detail is null or reason = 'REFUSED'
        or (reason = 'NOT_UNDOABLE' and detail = ${sql.lit(PIPEDRIVE_HISTORY_DETAIL)})
    )
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  // Отчёт только добавляется, но откат миграции — служебный: строки о перенесённой истории
  // теряют код, иначе прежняя проверка их не пустит.
  await sql`alter table history_undo_item drop constraint history_undo_item_detail`.execute(db)
  await sql`
    update history_undo_item set detail = null
    where detail = ${sql.lit(PIPEDRIVE_HISTORY_DETAIL)}
  `.execute(db)
  await sql`
    alter table history_undo_item add constraint history_undo_item_detail
      check (detail is null or reason = 'REFUSED')
  `.execute(db)
  await sql`drop function public.pipedrive_replace_stage_entries(uuid, jsonb)`.execute(db)
  await sql`drop function public.pipedrive_replace_deal_history(uuid, jsonb)`.execute(db)
  await sql`revoke insert on change_log from alpi_app`.execute(db)
  await sql`alter table change_log drop column source`.execute(db)
  await sql`grant insert on change_log to alpi_app`.execute(db)
}
