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
      undo_of_id uuid,
      undo_api_key_id uuid,
      undo_from timestamptz,
      undo_to timestamptz,
      unique (project_id, id),
      -- Одна операция на массовую операцию: все её порции пишут под одним id.
      unique (project_id, bulk_job_id),
      foreign key (project_id, bulk_job_id) references bulk_job (project_id, id),
      foreign key (project_id, api_key_id) references api_key (project_id, id),
      foreign key (project_id, undone_by) references history_operation (project_id, id),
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
      constraint history_operation_undo_until check ((undo_until is null) = (finished_at is null)),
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
  // Вставка — из триггеров под ролью того, кто пишет (security invoker); удаления нет ни у одной
  // из трёх таблиц: строки уходят только с проектом.
  await sql`grant select, insert on history_operation to alpi_app`.execute(db)
  await sql`grant update (finished_at, undo_until, undone_by) on history_operation to alpi_app`.execute(
    db,
  )
  await sql`grant select, insert on history_operation_created to alpi_app`.execute(db)
  await sql`grant select, insert on history_operation_record to alpi_app`.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`alter table change_log drop column operation_id`.execute(db)
  for (const table of [...newTables].reverse()) {
    await sql`drop table ${sql.table(table)}`.execute(db)
  }
}
