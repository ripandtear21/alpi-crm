import { type Kysely, sql } from 'kysely'

// Заметка задачи до 100 000 символов (тикет crm-deals/24; решение владельца 2026-12-24,
// .scratch/crm-mvp/spec.md, 13.0.5, пункт 10): прежний предел task_note_valid (0036_tasks) —
// 20 000. Заметки записей (note.text) база принимает до 100 000 с миграции 0057.
//
// down возвращает 20 000, только если все заметки задач в него влезают (и у задач в корзине),
// иначе отказывает: обрезать заметку нельзя.

const PREVIOUS_LIMIT = 20_000

async function setLengthLimit(db: Kysely<unknown>, limit: number): Promise<void> {
  await sql`
    alter table task
      drop constraint task_note_valid,
      add constraint task_note_valid check (char_length(note) <= ${sql.lit(limit)})
  `.execute(db)
}

export async function up(db: Kysely<unknown>): Promise<void> {
  await setLengthLimit(db, 100_000)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  const { rows } = await sql<{ count: string }>`
    select count(*) as count from task where char_length(note) > ${sql.lit(PREVIOUS_LIMIT)}
  `.execute(db)
  const over = Number(rows[0]?.count ?? 0)
  if (over > 0) {
    throw new Error(
      `0071_task_note_length down: ${over} заметок задач длиннее 20 000 символов — предел ` +
        '20 000 не вернуть; сократите их и повторите откат',
    )
  }
  await setLengthLimit(db, PREVIOUS_LIMIT)
}
