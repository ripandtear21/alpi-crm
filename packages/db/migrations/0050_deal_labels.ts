import { type Kysely, sql } from 'kysely'

// Метки сделок (тикет crm-pipedrive-look/41; .scratch/crm-pipedrive-look/spec.md, «Модель
// данных» — метки, «Подтверждено владельцем 2026-12-04»; GLOSSARY.md — «Метка сделки»).
//
// - deal_label — справочник проекта: название (1–50 символов, уникально в проекте без учёта
//   регистра — индекс deal_label_name_key), цвет — ключ из DEAL_LABEL_COLORS
//   (packages/shared/src/deal-labels.ts), порядок. Удаление настоящее, не в архив. Не больше
//   100 меток в проекте держит API (apps/api/src/deal-labels): предел — правило продукта, не
//   целостность данных. created_by — кто завёл; null — не пользователь (перенос из Pipedrive,
//   crm-pipedrive-sync/24).
// - deal_label_link — метка на сделке: первичный ключ (deal_id, label_id); сделка и метка — того
//   же проекта (составные внешние ключи (project_id, …), как у задачи в 0036_tasks). Удаление
//   метки и окончательное удаление сделки уносят её строки (каскад). Автор — ровно один:
//   пользователь (created_by) или ключ API того же проекта (created_by_api_key_id).
// - RLS project_isolation на обеих таблицах, как в 0001_project_isolation.
// - Роль приложения: deal_label — чтение, удаление, вставка и правка по списку столбцов (не id,
//   не проект, не автор); deal_label_link — чтение, удаление, вставка по списку столбцов, без
//   правки: метку на сделке не меняют, а снимают и ставят.
//
// Список цветов повторяет DEAL_LABEL_COLORS из @alpi/shared: миграция не импортирует
// packages/shared; новый цвет — новой миграцией.

const projectTables = ['deal_label', 'deal_label_link'] as const

const COLORS = ['green', 'blue', 'red', 'yellow', 'orange', 'purple', 'pink', 'gray']

/** Столбцы метки, которые роль приложения задаёт при вставке. */
const LABEL_INSERTABLE = ['project_id', 'name', 'color', 'position', 'created_by']
/** Столбцы метки, которые роль приложения может менять. */
const LABEL_UPDATABLE = ['name', 'color', 'position', 'updated_at']
/** Столбцы метки на сделке, которые роль приложения задаёт при вставке. */
const LINK_INSERTABLE = ['project_id', 'deal_id', 'label_id', 'created_by', 'created_by_api_key_id']

/** `'a', 'b'` — литералы списка для проверки `in (...)`. */
const literals = (values: readonly string[]) => sql.join(values.map((v) => sql.lit(v)))

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table deal_label (
      id uuid primary key default gen_random_uuid(),
      project_id uuid not null references project (id) on delete cascade,
      name text not null,
      color text not null,
      position integer not null default 0,
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now(),
      created_by text references "user" (id),
      unique (project_id, id),
      constraint deal_label_name_valid check (
        btrim(name) <> '' and name = btrim(name) and char_length(name) <= 50
      ),
      constraint deal_label_color_values check (color in (${literals(COLORS)}))
    )
  `.execute(db)
  await sql`
    create unique index deal_label_name_key on deal_label (project_id, lower(name))
  `.execute(db)

  await sql`
    create table deal_label_link (
      project_id uuid not null references project (id) on delete cascade,
      deal_id uuid not null,
      label_id uuid not null,
      created_at timestamptz not null default now(),
      created_by text references "user" (id),
      created_by_api_key_id uuid,
      primary key (deal_id, label_id),
      constraint deal_label_link_one_author check (
        num_nonnulls(created_by, created_by_api_key_id) = 1
      ),
      constraint deal_label_link_deal_fkey foreign key (project_id, deal_id)
        references deal (project_id, id) on delete cascade,
      constraint deal_label_link_label_fkey foreign key (project_id, label_id)
        references deal_label (project_id, id) on delete cascade,
      constraint deal_label_link_api_key_fkey foreign key (project_id, created_by_api_key_id)
        references api_key (project_id, id)
    )
  `.execute(db)
  // Каскад при удалении метки, счёт сделок метки и условие фильтра «Мітки» (тикет 44).
  await sql`
    create index deal_label_link_label_idx on deal_label_link (project_id, label_id)
  `.execute(db)

  for (const table of projectTables) {
    await sql`alter table ${sql.table(table)} enable row level security`.execute(db)
    await sql`
      create policy project_isolation on ${sql.table(table)}
        using (project_id = nullif(current_setting('app.project_id', true), '')::uuid)
        with check (project_id = nullif(current_setting('app.project_id', true), '')::uuid)
    `.execute(db)
  }
  await sql`grant select, delete on deal_label to alpi_app`.execute(db)
  await sql
    .raw(`grant insert (${LABEL_INSERTABLE.join(', ')}) on deal_label to alpi_app`)
    .execute(db)
  await sql
    .raw(`grant update (${LABEL_UPDATABLE.join(', ')}) on deal_label to alpi_app`)
    .execute(db)
  await sql`grant select, delete on deal_label_link to alpi_app`.execute(db)
  await sql
    .raw(`grant insert (${LINK_INSERTABLE.join(', ')}) on deal_label_link to alpi_app`)
    .execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  for (const table of [...projectTables].reverse()) {
    await sql`drop table ${sql.table(table)}`.execute(db)
  }
}
