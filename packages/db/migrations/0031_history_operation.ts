import { type Kysely, sql } from 'kysely'

// Связь истории изменений с операцией (тикет crm-history/01; .scratch/crm-history/spec.md,
// «Модель данных»; docs/adr/0006-zashchita-ot-poteri-dannykh.md). Операция — то, что откатывается
// целиком: массовая операция (`bulk`), изменяющий запрос ключа API (`api_key_request`), откат
// (`undo`).
//
// - history_operation — операция: вид, ссылка (`bulk_job_id` у массовой, `api_key_id` у запроса
//   ключа), автор — пользователь (`actor_id`) или ключ (`api_key_id`), ровно один; начало и конец,
//   `undo_until` (конец + 30 дней), `undone_by` — откат, который её отменил. У отката — что он
//   откатывает: операция (`undo_of_id`) или ключ и период (`undo_api_key_id`, `undo_from`,
//   `undo_to`). Роль приложения меняет только конец, `undo_until` и `undone_by`; не удаляет.
// - change_log.operation_id — операция того же проекта (составной внешний ключ). Ставит триггер
//   при вставке из описания операции в транзакции; UPDATE у роли приложения по-прежнему нет.
// - history_operation_created — что операция создала (вид и id). Только добавление.
// - history_operation_record — какие записи операция затронула: одна строка на пару «операция —
//   запись». Внешнего ключа на запись нет, и purge_from_trash её не трогает: строка остаётся после
//   окончательного удаления записи из корзины (движок отката узнаёт про «остаточно видалено»).
//   Только добавление.
//
// Ленивое создание: кто начинает операцию, кладёт в транзакцию только её описание — локальную
// настройку `app.history_operation` (JSON: id, вид, ссылка, автор; apps/api/src/history).
// Строку history_operation создаёт функция базы при первой записи истории или созданного в этой
// транзакции; запрос, который ничего не записал, операции не оставляет.

/** Записи, создание которых пишется в history_operation_created: вид — имя таблицы. */
const CREATED_KINDS = ['deal', 'contact', 'organization', 'note', 'file', 'deal_product'] as const

/**
 * Сколько часов после конца операцию можно откатить: 30 суток (пункт 9 решений владельца).
 * Столько же ставит closeOperation (apps/api/src/history/operation.ts, UNDO_WINDOW_DAYS).
 */
const UNDO_WINDOW_HOURS = 30 * 24

/** Функции миграции в порядке создания. */
const FUNCTIONS = [
  'history_operation_ensure(uuid)',
  'change_log_operation()',
  'history_operation_created_row()',
] as const

const newTables = [
  'history_operation',
  'history_operation_created',
  'history_operation_record',
] as const

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table history_operation (
      id uuid primary key default gen_random_uuid(),
      project_id uuid not null references project (id) on delete cascade,
      kind text not null check (kind in ('bulk', 'api_key_request', 'undo')),
      bulk_job_id uuid,
      api_key_id uuid,
      actor_id text references "user" (id),
      started_at timestamptz not null default now(),
      finished_at timestamptz,
      undo_until timestamptz,
      undone_by uuid,
      -- Вид операции в undone_by для внешнего ключа: отменить операцию может только откат.
      undone_by_kind text generated always as (case when undone_by is null then null else 'undo' end) stored,
      undo_of_id uuid,
      undo_api_key_id uuid,
      undo_from timestamptz,
      undo_to timestamptz,
      unique (project_id, id),
      unique (project_id, id, kind),
      -- Одна операция на массовую операцию: все её порции пишут под одним id.
      unique (project_id, bulk_job_id),
      foreign key (project_id, bulk_job_id) references bulk_job (project_id, id),
      foreign key (project_id, api_key_id) references api_key (project_id, id),
      foreign key (project_id, undone_by, undone_by_kind)
        references history_operation (project_id, id, kind),
      foreign key (project_id, undo_of_id) references history_operation (project_id, id),
      foreign key (project_id, undo_api_key_id) references api_key (project_id, id),
      constraint history_operation_one_actor check ((actor_id is null) <> (api_key_id is null)),
      constraint history_operation_kind_links check (case kind
        when 'bulk' then bulk_job_id is not null and actor_id is not null
        when 'api_key_request' then api_key_id is not null and bulk_job_id is null
        else actor_id is not null
      end),
      constraint history_operation_undo_target check (case kind
        when 'undo' then
          (undo_of_id is not null and undo_api_key_id is null and undo_from is null
            and undo_to is null)
          or (undo_of_id is null and undo_api_key_id is not null and undo_from < undo_to)
        else undo_of_id is null and undo_api_key_id is null and undo_from is null
          and undo_to is null
      end),
      constraint history_operation_finish check (finished_at >= started_at),
      -- Откатить можно 720 часов (30 суток) после конца; часы, а не дни: сложение
      -- суток зависит от часового пояса сеанса (переход на летнее время), часов — нет.
      constraint history_operation_undo_until
        check (undo_until is not distinct from finished_at + ${sql.lit(`${UNDO_WINDOW_HOURS} hours`)}::interval),
      constraint history_operation_not_self_undone check (undone_by <> id)
    )
  `.execute(db)
  // Откат ключа за период (тикет 05): операции ключа по времени.
  await sql`
    create index history_operation_api_key_idx on history_operation (project_id, api_key_id, started_at)
      where api_key_id is not null
  `.execute(db)

  await sql`
    create table history_operation_created (
      project_id uuid not null references project (id) on delete cascade,
      operation_id uuid not null,
      entity_type text not null check (entity_type in (${sql.join(CREATED_KINDS.map((k) => sql.lit(k)))})),
      entity_id uuid not null,
      created_at timestamptz not null default now(),
      primary key (project_id, operation_id, entity_type, entity_id),
      foreign key (project_id, operation_id) references history_operation (project_id, id)
    )
  `.execute(db)

  // Вид записи — как change_log.entity_type: строки истории и созданное пишутся сюда же.
  await sql`
    create table history_operation_record (
      project_id uuid not null references project (id) on delete cascade,
      operation_id uuid not null,
      entity_type text not null check (entity_type ~ '^[a-z][a-z_]*$'
        and char_length(entity_type) <= 40),
      entity_id uuid not null,
      primary key (project_id, operation_id, entity_type, entity_id),
      foreign key (project_id, operation_id) references history_operation (project_id, id)
    )
  `.execute(db)
  // Какие операции трогали запись: конфликты и пропуски движка отката (тикет 03).
  await sql`
    create index history_operation_record_entity_idx
      on history_operation_record (project_id, entity_type, entity_id)
  `.execute(db)

  await sql`
    alter table change_log
      add column operation_id uuid,
      add constraint change_log_operation_fkey foreign key (project_id, operation_id)
        references history_operation (project_id, id)
  `.execute(db)
  await sql`
    create index change_log_operation_idx on change_log (project_id, operation_id)
      where operation_id is not null
  `.execute(db)

  for (const table of newTables) {
    await sql`alter table ${sql.table(table)} enable row level security`.execute(db)
    await sql`
      create policy project_isolation on ${sql.table(table)}
        using (project_id = nullif(current_setting('app.project_id', true), '')::uuid)
        with check (project_id = nullif(current_setting('app.project_id', true), '')::uuid)
    `.execute(db)
  }
  // Роль приложения только читает три таблицы и закрывает операцию (конец, undo_until, undone_by).
  // Вставляют только функции ниже (SECURITY DEFINER): строку операции, созданного и затронутого
  // нельзя записать мимо строки истории или созданной записи. Удаления нет ни у кого, кроме
  // каскада от проекта.
  await sql`grant select on history_operation to alpi_app`.execute(db)
  await sql`grant update (finished_at, undo_until, undone_by) on history_operation to alpi_app`.execute(
    db,
  )
  await sql`grant select on history_operation_created to alpi_app`.execute(db)
  await sql`grant select on history_operation_record to alpi_app`.execute(db)

  // Операция текущей транзакции: создаёт строку при первом вызове (on conflict do nothing) и
  // отдаёт id из описания; описания нет — null. Описание кладёт apps/api/src/history внутри
  // withProject, поэтому проект записи обязан совпасть с проектом транзакции. SECURITY DEFINER
  // обходит RLS: проект проверяется здесь, а id чужого проекта (конфликт по id) дальше упирается
  // во внешние ключи (project_id, operation_id). Правила — как у purge_from_trash: закреплённый
  // search_path, выполнять напрямую не может никто, кроме владельца.
  await sql`
    create function public.history_operation_ensure(p_project_id uuid)
      returns uuid
      language plpgsql
      security definer
      set search_path = pg_catalog, pg_temp
    as $$
    declare
      d jsonb := nullif(current_setting('app.history_operation', true), '')::jsonb;
      op uuid;
    begin
      if d is null then
        return null;
      end if;
      if p_project_id is distinct from nullif(current_setting('app.project_id', true), '')::uuid then
        raise exception 'операция описана в транзакции другого проекта'
          using errcode = 'insufficient_privilege';
      end if;
      op := (d ->> 'id')::uuid;
      insert into public.history_operation (id, project_id, kind, bulk_job_id, api_key_id,
          actor_id, undo_of_id, undo_api_key_id, undo_from, undo_to)
        values (op, p_project_id, d ->> 'kind', (d ->> 'bulk_job_id')::uuid,
          (d ->> 'api_key_id')::uuid, d ->> 'actor_id', (d ->> 'undo_of_id')::uuid,
          (d ->> 'undo_api_key_id')::uuid, (d ->> 'undo_from')::timestamptz,
          (d ->> 'undo_to')::timestamptz)
        on conflict (id) do nothing;
      return op;
    end
    $$
  `.execute(db)

  // Строка истории: operation_id — всегда из описания операции (или null), переданное в INSERT
  // значение не принимается; запись — в затронутые.
  await sql`
    create function public.change_log_operation()
      returns trigger
      language plpgsql
      security definer
      set search_path = pg_catalog, pg_temp
    as $$
    begin
      new.operation_id := public.history_operation_ensure(new.project_id);
      if new.operation_id is not null then
        insert into public.history_operation_record (project_id, operation_id, entity_type,
            entity_id)
          values (new.project_id, new.operation_id, new.entity_type, new.entity_id)
          on conflict do nothing;
      end if;
      return new;
    end
    $$
  `.execute(db)
  await sql`
    create trigger change_log_operation before insert on change_log
      for each row execute function public.change_log_operation()
  `.execute(db)

  // Созданная запись (вид — аргумент триггера): в созданное и в затронутые.
  await sql`
    create function public.history_operation_created_row()
      returns trigger
      language plpgsql
      security definer
      set search_path = pg_catalog, pg_temp
    as $$
    declare
      op uuid := public.history_operation_ensure(new.project_id);
    begin
      if op is not null then
        insert into public.history_operation_created (project_id, operation_id, entity_type,
            entity_id)
          values (new.project_id, op, tg_argv[0], new.id);
        insert into public.history_operation_record (project_id, operation_id, entity_type,
            entity_id)
          values (new.project_id, op, tg_argv[0], new.id)
          on conflict do nothing;
      end if;
      return null;
    end
    $$
  `.execute(db)
  for (const table of CREATED_KINDS) {
    await sql
      .raw(`
        create trigger ${table}_history_operation after insert on ${table}
          for each row execute function public.history_operation_created_row('${table}')
      `)
      .execute(db)
  }
  for (const fn of FUNCTIONS) {
    await sql.raw(`revoke all on function public.${fn} from public`).execute(db)
  }
}

export async function down(db: Kysely<unknown>): Promise<void> {
  for (const table of [...CREATED_KINDS].reverse()) {
    await sql.raw(`drop trigger ${table}_history_operation on ${table}`).execute(db)
  }
  await sql`drop trigger change_log_operation on change_log`.execute(db)
  for (const fn of [...FUNCTIONS].reverse()) {
    await sql.raw(`drop function public.${fn}`).execute(db)
  }
  await sql`alter table change_log drop column operation_id`.execute(db)
  for (const table of [...newTables].reverse()) {
    await sql`drop table ${sql.table(table)}`.execute(db)
  }
}
