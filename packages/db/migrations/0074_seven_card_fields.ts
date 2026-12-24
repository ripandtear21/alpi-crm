import { type Kysely, sql } from 'kysely'

// На карточке канбана — до 7 полей сделки вместо 3 (тикет crm-fields/10, решение владельца
// 2026-12-24): место поля в pipeline_card_field — 1…7. Таблица, её RLS и права — прежние
// (0018_field_filters); меняется только проверка места. Предел API — KANBAN_CARD_FIELDS_LIMIT
// (packages/shared/src/filters/index.ts): миграция не импортирует packages/shared.
//
// Откат возвращает 1…3, только пока места выше третьего пусты: заняты — отказ с числом воронок,
// выбранные поля не удаляются.

export async function up(db: Kysely<unknown>): Promise<void> {
  // Имя ограничения 0018_field_filters дала база: на столбец.
  await sql`
    alter table pipeline_card_field
      drop constraint pipeline_card_field_position_check,
      add constraint pipeline_card_field_position_check check (position between 1 and 7)
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  // Без записи в таблицу до конца миграции: иначе четвёртое поле могло бы появиться после проверки.
  await sql`lock table pipeline_card_field in share row exclusive mode`.execute(db)
  const { rows } = await sql<{ pipelines: number }>`
    select count(distinct pipeline_id)::int as pipelines from pipeline_card_field where position > 3
  `.execute(db)
  const pipelines = rows[0]?.pipelines ?? 0
  if (pipelines > 0) {
    throw new Error(
      `откат 0074_seven_card_fields невозможен: на карточке канбана больше трёх полей (таких воронок — ${pipelines}). Сначала оставьте в настройках этих воронок не больше трёх полей; данные не изменены.`,
    )
  }
  await sql`
    alter table pipeline_card_field
      drop constraint pipeline_card_field_position_check,
      add constraint pipeline_card_field_position_check check (position between 1 and 3)
  `.execute(db)
}
