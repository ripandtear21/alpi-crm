import { type Kysely, sql } from 'kysely'

// Задача без даты (тикет crm-tasks/16; .scratch/crm-mvp/spec.md, 13.0.5, пункт 6).
//
// - task: начало и конец — либо оба заданы, либо оба пусты; без даты нет ни времени начала, ни
//   времени конца. Остальные проверки 0036_tasks прежние: на пустых датах «конец не раньше начала»
//   не срабатывает. Права роли приложения и row-level security не меняются. Индекс
//   task_owner_start_idx — прежний: пустые даты стоят в нём последними, как в списке задач.
// - Стартовый фильтр «Усі відкриті без задач» (0042_builtin_filters): «дата следующей задачи
//   пуста» теперь верно и для сделки, у которой задача есть, но без даты. Условие заменяется на
//   «следующая задача — немає задач»: оно находит то же, что раньше. Меняются функция триггера
//   (новые проекты) и строки, условия которых никто не правил; изменённые людьми не тронуты.
//   Перенесённый из Pipedrive (source_pipedrive_id) не тронут тоже: повторный перенос вернул бы
//   прежнее условие (apps/api/src/pipedrive-filters).
//   Снимок условий — из packages/shared/src/saved-filters/builtin.ts, совпадение проверяет
//   apps/api/src/filters/builtin.test.ts.
//
// Откат отказывает, если в базе есть задача без даты (в том числе в корзине): день за человека он
// не придумывает. Поставьте дату или удалите такие задачи окончательно и повторите откат.

const OPEN = { field: 'status', op: 'eq', value: 'open' }
const WITHOUT_TASKS = { and: [OPEN, { field: 'nextTask', op: 'eq', value: 'none' }] }
/** Условия «без задач» из 0042_builtin_filters. */
const WITHOUT_TASKS_BEFORE = { and: [OPEN, { field: 'nextTaskDate', op: 'empty' }] }

/** Стартовые фильтры нового проекта: снимок 0042, у «без задач» — условия `withoutTasks`. */
const builtinFilters = (withoutTasks: object) => [
  { key: 'open_without_tasks', name: 'Усі відкриті без задач', filter: withoutTasks },
  {
    key: 'lost',
    name: 'Усі програні',
    filter: { and: [{ field: 'status', op: 'eq', value: 'lost' }] },
  },
  {
    key: 'stale',
    name: 'Застояні',
    filter: { and: [OPEN, { field: 'updatedAt', op: 'lt', value: { relative: 'rotting' } }] },
  },
  {
    key: 'older_than_3_months',
    name: 'Старші трьох місяців',
    filter: {
      and: [OPEN, { field: 'createdAt', op: 'lt', value: { relative: 'months_ago', n: 3 } }],
    },
  },
]

/** Условия «без задач» — с `before` на `after`: функция триггера и нетронутые строки. */
async function replaceWithoutTasks(
  db: Kysely<unknown>,
  before: object,
  after: object,
): Promise<void> {
  const json = JSON.stringify(builtinFilters(after)).replaceAll("'", "''")
  await sql
    .raw(`
      create or replace function public.project_builtin_filters()
        returns trigger
        language plpgsql
        set search_path = pg_catalog, pg_temp
      as $$
      begin
        insert into public.saved_filter (project_id, entity, name, visibility, builtin_key, filter)
        select new.id, 'deals', f.name, 'project', f.key, f.filter
        from jsonb_to_recordset('${json}'::jsonb) as f(key text, name text, filter jsonb)
        on conflict (project_id, entity, builtin_key) where builtin_key is not null do nothing;
        return null;
      end
      $$
    `)
    .execute(db)
  await sql`
    update saved_filter set filter = cast(${JSON.stringify(after)} as jsonb)
    where builtin_key = 'open_without_tasks' and source_pipedrive_id is null
      and filter = cast(${JSON.stringify(before)} as jsonb)
  `.execute(db)
}

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table task
      alter column start_date drop not null,
      alter column end_date drop not null,
      add constraint task_dates_together check ((start_date is null) = (end_date is null)),
      add constraint task_time_needs_date check (
        start_date is not null or (start_time is null and end_time is null)
      )
  `.execute(db)
  await replaceWithoutTasks(db, WITHOUT_TASKS_BEFORE, WITHOUT_TASKS)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  const { rows } = await sql<{ n: string }>`
    select count(*) as n from task where start_date is null
  `.execute(db)
  const undated = Number(rows[0]?.n ?? 0)
  if (undated > 0) {
    throw new Error(
      `откат 0072_task_without_date невозможен: задач без даты в базе — ${undated}; поставьте им дату или удалите их окончательно`,
    )
  }
  await replaceWithoutTasks(db, WITHOUT_TASKS, WITHOUT_TASKS_BEFORE)
  await sql`
    alter table task
      drop constraint task_time_needs_date,
      drop constraint task_dates_together,
      alter column start_date set not null,
      alter column end_date set not null
  `.execute(db)
}
