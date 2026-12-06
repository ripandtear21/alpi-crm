import { type Kysely, sql } from 'kysely'

// Закреплённые заметки (тикет crm-pipedrive-look/02; .scratch/crm-pipedrive-look/spec.md,
// «Модель данных» — закреплённые заметки; GLOSSARY.md — «Закреплённая заметка»).
//
// - note.pinned_at — когда заметку закрепили; null — не закреплена. Кто закрепил, не хранится:
//   это видно в журнале проекта (коды note.pinned и note.unpinned).
// - Частичные индексы (project_id, <запись>) where pinned_at is not null — отбор `?pinned=true`
//   и счёт закреплённых у записи (не больше 100 держит API, apps/api/src/notes: предел —
//   правило продукта, как в Pipedrive, не целостность данных).
// - Роль приложения задаёт pinned_at при вставке (`pinned: true` при создании) и меняет его
//   (закрепить, открепить). Других прав не добавляется.
// - Триггер deal_touch (0040_deal_touch) срабатывает только after insert on note: закрепление
//   и открепление — update и «Час оновлення» сделки не сдвигают.

const TARGETS = ['deal_id', 'contact_id', 'organization_id'] as const

const indexName = (target: (typeof TARGETS)[number]) =>
  `note_pinned_${target.replace(/_id$/, '')}_idx`

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`alter table note add column pinned_at timestamptz`.execute(db)
  for (const target of TARGETS) {
    await sql`
      create index ${sql.id(indexName(target))} on note (project_id, ${sql.id(target)})
        where pinned_at is not null
    `.execute(db)
  }
  await sql`grant insert (pinned_at), update (pinned_at) on note to alpi_app`.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  // Индексы и права на столбец уходят вместе со столбцом.
  await sql`alter table note drop column pinned_at`.execute(db)
}
