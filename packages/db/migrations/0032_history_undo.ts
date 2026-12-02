import { type Kysely, sql } from 'kysely'

// Отчёт отката и начало отката (тикет crm-history/03; .scratch/crm-history/spec.md, «Как идёт
// откат»; ADR 0006). Движок — apps/api/src/history/undo.
//
// - history_undo_item — отчёт отката: по каждой записи (поле null — вся запись) или полю итог
//   (`reverted`, `skipped`), причина пропуска и код отказа, кто и когда менял позже, с какой
//   записью слита. Ссылается только на операцию вида `undo` (составной внешний ключ с видом).
//   Хранится без срока, как история: роль приложения только читает и добавляет. Ссылки на
//   более позднюю правку — снимок (без внешних ключей): строку истории стирает окончательное
//   удаление записи из корзины, а отчёт остаётся.
// - history_undo_begin() — создаёт строку операции отката сразу при запуске, до первой строки
//   истории: при запуске у откатываемых операций ставится `undone_by`, а внешний ключ требует
//   строку отката. Роль приложения не вставляет в history_operation напрямую (migrations/0031);
//   функция создаёт только операцию вида `undo` из описания в транзакции.
// - change_log.recorded_at — время вставки строки истории (clock_timestamp()), а не начала
//   транзакции: по нему движок отката упорядочивает правки поля. occurred_at — now(), время
//   начала транзакции запроса (её открывает middleware/project-context.ts до блокировок):
//   правка из транзакции, начатой раньше операции и записанной после неё, по occurred_at
//   оказалась бы раньше операции, и откат её затёр бы. Правки одной записи упорядочены её
//   блокировкой строки, поэтому порядок вставки — порядок правок. У старых строк столбец пуст
//   (движок берёт occurred_at): столбец без значения по умолчанию добавляется без перезаписи
//   таблицы, а значение по умолчанию ставится следующей командой — только для новых строк.

/** Причины пропуска — packages/shared/src/history (UNDO_SKIP_REASONS). */
const SKIP_REASONS = [
  'CHANGED_AFTER',
  'CHANGED_AFTER_CREATE',
  'TRASHED_AFTER',
  'PURGED',
  'MERGED',
  'NO_PERMISSION',
  'REFUSED',
  'NOT_UNDOABLE',
] as const

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table history_undo_item (
      id uuid primary key default gen_random_uuid(),
      project_id uuid not null references project (id) on delete cascade,
      undo_id uuid not null,
      -- Вид операции в undo_id для внешнего ключа: строки отчёта — только у отката.
      undo_kind text not null default 'undo' check (undo_kind = 'undo'),
      entity_type text not null check (entity_type ~ '^[a-z][a-z_]*$'
        and char_length(entity_type) <= 40),
      entity_id uuid not null,
      -- Поле в именах API или custom.<код> (как change_log_field_check, 0017); null — вся запись.
      field text check (
        (field ~ '^[a-zA-Z][a-zA-Z0-9_]*$' and char_length(field) <= 60)
        or field ~ '^custom\.[a-z][a-z0-9_]{0,62}$'
      ),
      outcome text not null check (outcome in ('reverted', 'skipped')),
      reason text check (reason in (${sql.join(SKIP_REASONS.map((r) => sql.lit(r)))})),
      -- Код отказа у REFUSED (OPEN_DEAL_EXISTS, STAGE_DELETED…).
      detail text check (detail ~ '^[A-Z][A-Z0-9_]*$' and char_length(detail) <= 60),
      -- Более поздняя правка (CHANGED_AFTER, CHANGED_AFTER_CREATE): снимок автора и времени.
      later_change_id uuid,
      later_at timestamptz,
      later_actor_id text,
      later_api_key_id uuid,
      later_intake_source_id uuid,
      -- Оставшаяся запись после слияния (MERGED).
      merged_into_id uuid,
      created_at timestamptz not null default now(),
      foreign key (project_id, undo_id, undo_kind) references history_operation (project_id, id, kind),
      constraint history_undo_item_outcome check ((outcome = 'reverted') = (reason is null)),
      constraint history_undo_item_detail check (detail is null or reason = 'REFUSED'),
      constraint history_undo_item_merged check ((merged_into_id is not null) = (reason = 'MERGED'))
    )
  `.execute(db)
  // Отчёт отката по порядку и числа по итогам и причинам.
  await sql`
    create index history_undo_item_undo_idx on history_undo_item (project_id, undo_id, created_at, id)
  `.execute(db)

  await sql`alter table history_undo_item enable row level security`.execute(db)
  await sql`
    create policy project_isolation on history_undo_item
      using (project_id = nullif(current_setting('app.project_id', true), '')::uuid)
      with check (project_id = nullif(current_setting('app.project_id', true), '')::uuid)
  `.execute(db)
  // Отчёт только добавляется: UPDATE и DELETE нет ни у кого, кроме каскада от проекта.
  await sql`grant select, insert on history_undo_item to alpi_app`.execute(db)

  // Операция отката текущей транзакции: создаёт её строку (history_operation_ensure из 0031) и
  // отдаёт id. Описание в транзакции — только вида `undo`; иначе отказ: так роль приложения не
  // заведёт пустую массовую операцию или запрос ключа.
  await sql`
    create function public.history_undo_begin()
      returns uuid
      language plpgsql
      security definer
      set search_path = pg_catalog, pg_temp
    as $$
    declare
      d jsonb := nullif(current_setting('app.history_operation', true), '')::jsonb;
    begin
      if d is null or d ->> 'kind' is distinct from 'undo' then
        raise exception 'в транзакции не описан откат'
          using errcode = 'insufficient_privilege';
      end if;
      return public.history_operation_ensure(
        nullif(current_setting('app.project_id', true), '')::uuid);
    end
    $$
  `.execute(db)
  await sql`revoke all on function public.history_undo_begin() from public`.execute(db)
  await sql`grant execute on function public.history_undo_begin() to alpi_app`.execute(db)

  await sql`alter table change_log add column recorded_at timestamptz`.execute(db)
  await sql`alter table change_log alter column recorded_at set default clock_timestamp()`.execute(
    db,
  )
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`alter table change_log drop column recorded_at`.execute(db)
  await sql`drop function public.history_undo_begin()`.execute(db)
  await sql`drop table history_undo_item`.execute(db)
}
