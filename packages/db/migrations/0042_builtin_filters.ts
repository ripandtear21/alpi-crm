import { type Kysely, sql } from 'kysely'

// Встроенные фильтры сделок (тикет crm-filters/06; .scratch/crm-filters/spec.md, «Встроенные
// фильтры»): «Усі відкриті без задач», «Усі програні», «Застояні», «Старші трьох місяців».
//
// - Функция и триггер after insert on project — по образцу шаблонов ролей
//   (project_role_templates, 0004_roles): фильтры получает любой путь создания проекта —
//   маршрут POST /projects (public.create_project) и createProject из `pnpm seed` (прямая вставка
//   в project). Проекты вставляет только владелец таблиц (служебная роль или create_project с его
//   правами), поэтому функция триггера — обычная, не security definer.
// - Разовая вставка в существующие проекты. Вставляется только недостающее по builtin_key
//   (уникальный индекс saved_filter_builtin_once из 0039): повторное применение дублей не делает.
// - Строка встроенного фильтра: entity deals, visibility project, владелец — builtin_key
//   (owner_id и api_key_id пусты, проверка saved_filter_one_owner), name — украинское; название
//   на языке интерфейса выбирает клиент по ключу (builtinFilterName в packages/shared).
//
// Условия — снимок BUILTIN_FILTERS из packages/shared/src/saved-filters/builtin.ts: миграция не
// импортирует packages/shared. Совпадение снимка с константами проверяет тест
// apps/api/src/filters/builtin.test.ts. Новые условия — новой миграцией (обновить строки и
// функцию).
//
// Откат убирает триггер и функцию; строки фильтров остаются — схема 0039 их вмещает, а откат
// 0039 удаляет встроенные сам.

const OPEN = { field: 'status', op: 'eq', value: 'open' }

/** Снимок встроенных фильтров: ключ, украинское название, условия. */
const BUILTIN_FILTERS = [
  {
    key: 'open_without_tasks',
    name: 'Усі відкриті без задач',
    filter: { and: [OPEN, { field: 'nextTaskDate', op: 'empty' }] },
  },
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

/**
 * Вставка встроенных фильтров в проекты из `projects` (выражение со столбцом id), которых у
 * проекта ещё нет.
 */
function insertBuiltins(projects: string): string {
  const json = JSON.stringify(BUILTIN_FILTERS).replaceAll("'", "''")
  return `
    insert into public.saved_filter (project_id, entity, name, visibility, builtin_key, filter)
    select p.id, 'deals', f.name, 'project', f.key, f.filter
    from ${projects} p
    cross join jsonb_to_recordset('${json}'::jsonb) as f(key text, name text, filter jsonb)
    on conflict (project_id, entity, builtin_key) where builtin_key is not null do nothing
  `
}

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql
    .raw(`
      create function public.project_builtin_filters()
        returns trigger
        language plpgsql
        set search_path = pg_catalog, pg_temp
      as $$
      begin
        ${insertBuiltins('(select new.id) ')};
        return null;
      end
      $$
    `)
    .execute(db)
  await sql`
    create trigger project_builtin_filters after insert on project
      for each row execute function public.project_builtin_filters()
  `.execute(db)

  await sql.raw(insertBuiltins('public.project')).execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop trigger project_builtin_filters on project`.execute(db)
  await sql`drop function public.project_builtin_filters()`.execute(db)
}
