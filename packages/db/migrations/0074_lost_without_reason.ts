import { type Kysely, sql } from 'kysely'

// Проигрыш без причины (тикет crm-deals/25; решение владельца 2026-12-24,
// .scratch/crm-mvp/spec.md, 13.0.5, пункт 12).
//
// - Проверка deal_lost_reason (0048_deal_lost_comment): у проигранной сделки не больше одной
//   причины — из справочника, свободным вводом или никакой. У открытой и выигранной причины и
//   комментария по-прежнему нет.
// - project_setting — настройки проекта, строка на проект; строки нет — значения по умолчанию.
//   `lost_reason_required` — «Требовать причину проигрыша», по умолчанию выключена. Требует API
//   (apps/api/src/deals/deals.ts, lose), а не база: загрузка из Pipedrive пишет мимо настройки, а
//   уже проигранные сделки остаются как есть.
// - Отдельная таблица, а не столбец project: на project нет RLS, роль приложения её только читает
//   (0001_project_isolation). Здесь — обычная изоляция project_isolation.
// - Откат: пока есть проигранные сделки без причины, отказ с их числом, данные не меняются. Сама
//   настройка уходит вместе с таблицей: прежняя проверка требует причину у всех.

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    alter table deal
      drop constraint deal_lost_reason,
      add constraint deal_lost_reason check (
        case
          when status = 'lost' then num_nonnulls(lost_reason_id, lost_reason_text) <= 1
          else lost_reason_id is null and lost_reason_text is null and lost_comment is null
        end
      )
  `.execute(db)

  await sql`
    create table project_setting (
      project_id uuid primary key references project (id) on delete cascade,
      lost_reason_required boolean not null default false,
      updated_at timestamptz not null default now()
    )
  `.execute(db)
  await sql`alter table project_setting enable row level security`.execute(db)
  await sql`
    create policy project_isolation on project_setting
      using (project_id = nullif(current_setting('app.project_id', true), '')::uuid)
      with check (project_id = nullif(current_setting('app.project_id', true), '')::uuid)
  `.execute(db)
  await sql`grant select on project_setting to alpi_app`.execute(db)
  await sql`
    grant insert (project_id, lost_reason_required) on project_setting to alpi_app
  `.execute(db)
  await sql`
    grant update (lost_reason_required, updated_at) on project_setting to alpi_app
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  // Без записи в сделки до конца миграции: иначе сделка без причины могла бы появиться после
  // подсчёта.
  await sql`lock table deal in share row exclusive mode`.execute(db)
  const { rows } = await sql<{ n: number }>`
    select count(*)::int as n from deal
      where status = 'lost' and lost_reason_id is null and lost_reason_text is null
  `.execute(db)
  const without = rows[0]?.n ?? 0
  if (without > 0) {
    throw new Error(
      `откат 0074_lost_without_reason невозможен: проигранных сделок без причины — ${without}. Укажите им причину или откройте их заново; данные не изменены.`,
    )
  }
  await sql`drop table project_setting`.execute(db)
  await sql`
    alter table deal
      drop constraint deal_lost_reason,
      add constraint deal_lost_reason check (
        case
          when status = 'lost' then num_nonnulls(lost_reason_id, lost_reason_text) = 1
          else lost_reason_id is null and lost_reason_text is null and lost_comment is null
        end
      )
  `.execute(db)
}
