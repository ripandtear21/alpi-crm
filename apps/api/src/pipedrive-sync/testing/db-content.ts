import { createHash } from 'node:crypto'
import type { Database } from '@alpi/db'
import { type Kysely, sql } from 'kysely'

// Только для тестов: содержимое всех таблиц проекта (схема public) в виде, который можно сравнить
// между двумя базами (тикет crm-pipedrive-sync/31): «та же выгрузка Pipedrive — та же база».
//
// - Случайные id заменяются именами: проект — кодом, пользователь — email, запись со ссылкой
//   external_link — типом и номерами Pipedrive, остальные строки — таблицей и отпечатком их
//   содержимого (без собственного id). Id, которому имени не нашлось, остаётся как есть, и
//   сравнение на нём падает: молча он не выпадает.
// - Время «сейчас» (момент записи в базу) заменяется словом только в столбцах NOW_COLUMNS и только
//   если оно не раньше `since` — начала теста: в тех же столбцах бывают даты из Pipedrive, и они,
//   как любое другое время, обязаны совпасть.

type Row = Record<string, unknown>

/** Столбцы, где бывает момент записи в базу. */
export const NOW_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  contact: ['created_at', 'updated_at', 'deleted_at'],
  contact_language: ['created_at', 'updated_at', 'first_used_at'],
  contact_email: ['created_at'],
  contact_phone: ['created_at'],
  deal: ['created_at', 'stage_changed_at', 'archived_at', 'deleted_at'],
  deal_label: ['created_at', 'updated_at'],
  deal_label_link: ['created_at'],
  deal_participant: ['created_at'],
  deal_stage_entry: ['entered_at'],
  external_link: ['created_at', 'updated_at'],
  field_definition: ['created_at', 'updated_at'],
  field_group: ['created_at', 'updated_at'],
  field_option: ['created_at', 'updated_at'],
  lost_reason: ['created_at', 'updated_at'],
  lost_reason_group: ['created_at', 'updated_at'],
  organization: ['deleted_at'],
  pipedrive_issue: ['first_seen_at', 'last_seen_at', 'resolved_at'],
  pipedrive_pipeline_skip: ['created_at'],
  pipedrive_route: ['created_at', 'updated_at'],
  pipedrive_unmapped: ['created_at', 'updated_at'],
  pipeline: ['created_at', 'updated_at'],
  product: ['created_at', 'updated_at'],
  project: ['created_at', 'updated_at'],
  project_currency: ['created_at', 'updated_at', 'first_used_at', 'archived_at'],
  project_member: ['created_at', 'updated_at', 'disabled_at'],
  role: ['created_at', 'updated_at'],
  saved_filter: ['created_at', 'updated_at'],
  stage: ['created_at', 'updated_at'],
  task: ['deleted_at'],
  task_result: ['created_at', 'updated_at', 'first_used_at'],
  task_type: ['created_at'],
  user: ['created_at', 'updated_at'],
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g

/** Таблица → её строки (JSON с именами вместо id), отсортированные. */
export async function dbContent(
  db: Kysely<Database>,
  since: Date,
): Promise<Record<string, string[]>> {
  const { rows: names } = await sql<{ name: string }>`
    select table_name as name from information_schema.tables
    where table_schema = 'public' and table_type = 'BASE TABLE'
      and table_name not like 'kysely_%'
    order by table_name
  `.execute(db)
  const tables = new Map<string, Row[]>()
  for (const { name } of names) {
    const { rows } = await sql<{ row: Row }>`
      select to_jsonb(t) as row from ${sql.table(name)} t
    `.execute(db)
    const now = NOW_COLUMNS[name] ?? []
    tables.set(
      name,
      rows.map(({ row }) => {
        for (const column of now) {
          const value = row[column]
          if (typeof value === 'string' && Date.parse(value) >= since.getTime()) {
            row[column] = 'сейчас'
          }
        }
        return row
      }),
    )
  }

  const ids = new Map<string, string>()
  for (const p of tables.get('project') ?? []) ids.set(String(p.id), `project:${p.code}`)
  for (const u of tables.get('user') ?? []) ids.set(String(u.id), `user:${u.email}`)
  // Состояние ждущих денег (waitingMoneyState, fields.ts) держит время базы — по нему видна валюта,
  // удалённая и добавленная снова, — а ключи jsonb стоят по случайным id проектов. Сравниваются проекты,
  // коды и поля; время — как в NOW_COLUMNS.
  for (const row of tables.get('pipedrive_cursor') ?? []) {
    const state = row.backfill_state as { currencies?: unknown } | null
    if (!state?.currencies) continue
    state.currencies = Object.entries(state.currencies)
      .map(([id, money]) => `${ids.get(id) ?? id} ${money}`)
      .map((line) =>
        line.replace(/\d+\.\d+/g, (at) => (Number(at) * 1000 >= since.getTime() ? 'сейчас' : at)),
      )
      .sort()
  }
  const numbers = new Map<string, string[]>()
  for (const l of tables.get('external_link') ?? []) {
    const known = numbers.get(String(l.entity_id)) ?? []
    known.push(`${l.entity_type}:${l.external_id}`)
    numbers.set(String(l.entity_id), known)
    // Номер лида Pipedrive — uuid: он не случайный, а из выгрузки.
    ids.set(String(l.external_id), String(l.external_id))
  }
  for (const [id, known] of numbers) {
    if (!ids.has(id)) ids.set(id, `<${known.sort().join(', ')}>`)
  }

  const named = (value: unknown) => JSON.stringify(value).replace(UUID, (id) => ids.get(id) ?? id)
  // Имя строки без ссылки — по её содержимому, когда все id в нём уже с именами: сначала строки,
  // которые ссылаются только на известное, затем те, что ссылаются на них.
  for (let progress = true; progress; ) {
    progress = false
    for (const [table, rows] of tables) {
      for (const { id, ...rest } of rows) {
        if (typeof id !== 'string' || ids.has(id)) continue
        if (
          JSON.stringify(rest)
            .match(UUID)
            ?.some((known) => !ids.has(known))
        )
          continue
        const hash = createHash('sha256').update(named(rest)).digest('hex').slice(0, 12)
        ids.set(id, `${table}#${hash}`)
        progress = true
      }
    }
  }
  return Object.fromEntries([...tables].map(([table, rows]) => [table, rows.map(named).sort()]))
}
