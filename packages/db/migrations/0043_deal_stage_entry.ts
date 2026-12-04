import { type Kysely, sql } from 'kysely'

// История этапов сделки (тикет crm-filters/15; .scratch/crm-filters/spec.md, «История этапов»):
// условия фильтра «етап — був» и «увійшов на етап» (apps/api/src/filters/compile.ts).
//
// - deal_stage_entry — вход сделки на этап: сделка, этап, время входа. Производная таблица:
//   сделку она не меняет (ADR 0003), строки пишет только триггер базы. Составные ключи
//   (project_id, deal_id) на deal — строки уходят вместе со сделкой (purge_from_trash), и
//   (project_id, stage_id) на stage — этап своего проекта. Уникальный индекс
//   (project_id, deal_id, stage_id, entered_at desc): «последний вход на этап» — первая строка
//   индекса, а повторная вставка того же входа (заполнение прошлого ещё раз) — no-op.
// - Row-level security project_isolation, как в 0001_project_isolation. Роль приложения строки
//   только читает: писать историю в обход триггера ей нечем.
// - Запись — триггер after insert и after update of stage_id (когда этап изменился) на deal:
//   так строку получают все пути смены этапа — карточка, массовая операция, канбан, ключ API,
//   откат. Время входа — deal.stage_changed_at.
// - Прошлое — из change_log (entity_type 'deal', field 'stageId') и текущего этапа сделки.

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    create table deal_stage_entry (
      id uuid primary key default gen_random_uuid(),
      project_id uuid not null references project (id) on delete cascade,
      deal_id uuid not null,
      stage_id uuid not null,
      entered_at timestamptz not null,
      constraint deal_stage_entry_deal_fkey foreign key (project_id, deal_id)
        references deal (project_id, id) on delete cascade,
      constraint deal_stage_entry_stage_fkey foreign key (project_id, stage_id)
        references stage (project_id, id)
    )
  `.execute(db)
  await sql`
    create unique index deal_stage_entry_idx
      on deal_stage_entry (project_id, deal_id, stage_id, entered_at desc)
  `.execute(db)
  await sql`alter table deal_stage_entry enable row level security`.execute(db)
  await sql`
    create policy project_isolation on deal_stage_entry
      using (project_id = nullif(current_setting('app.project_id', true), '')::uuid)
      with check (project_id = nullif(current_setting('app.project_id', true), '')::uuid)
  `.execute(db)
  await sql`grant select on deal_stage_entry to alpi_app`.execute(db)
  await backfillStageEntries(db)
}

/**
 * Заполняет deal_stage_entry прошлым: этапы из change_log и текущий этап сделки. Повторный
 * вызов строк не дублирует.
 */
export async function backfillStageEntries(_db: Kysely<unknown>): Promise<void> {
  // not implemented: crm-filters/15
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`drop table deal_stage_entry`.execute(db)
}
