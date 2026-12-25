import type { Database } from '@alpi/db'
import { EXACT_COUNT_LIMIT, hasNul, type ListCount, type SortDirection } from '@alpi/shared'
import { type Kysely, type RawBuilder, type SelectQueryBuilder, type SqlBool, sql } from 'kysely'
import { isQueryTimeout } from '../http/query-limit.ts'
import { inSavepoint } from '../roles/roles.ts'

// Постраничная выдача списков с сортировкой по колонке (тикет crm-deals/12): курсор — значение
// колонки сортировки и id последней строки, следующая страница — строго после этой пары.
// Строки с равным значением (одинаковая сумма) упорядочены по id, поэтому каждая строка
// приходит ровно один раз. Колонки сортировки — непустые столбцы (SORTABLE_COLUMNS в
// packages/shared/src/filters), иначе пара «значение, id» была бы неоднозначной.

/**
 * Тип значения колонки сортировки в курсоре. `timestamp` — дата и время без часового пояса
 * (начало задачи в поясе проекта, deals/next-task.ts); пустое значение там — ±infinity.
 */
export type SortCast = 'timestamptz' | 'timestamp' | 'numeric' | 'text' | 'float8'

/** Колонка сортировки: выражение для ORDER BY и его значение строкой для курсора. */
export interface SortKey {
  order: RawBuilder<unknown>
  /** То же значение текстом: время — ISO 8601 UTC до микросекунд, число — как есть. */
  text: RawBuilder<string>
  cast: SortCast
}

/** Время столбца `column` строкой ISO 8601 UTC до микросекунд (курсор не теряет точность). */
export function isoMicros(column: string): RawBuilder<string> {
  return sql<string>`to_char(${sql.ref(column)} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`
}

export function timeKey(column: string): SortKey {
  return { order: sql.ref(column), text: isoMicros(column), cast: 'timestamptz' }
}

export function numericKey(column: string): SortKey {
  return { order: sql.ref(column), text: sql<string>`${sql.ref(column)}::text`, cast: 'numeric' }
}

export function textKey(column: string): SortKey {
  return { order: sql.ref(column), text: sql<string>`${sql.ref(column)}`, cast: 'text' }
}

/** Позиция в выдаче: значение колонки сортировки и id строки. */
export interface PagePosition {
  v: string
  id: string
  /** Личный пояс, в котором читается список (time-zone/zones.ts, cursorZone); нет — пояс проекта. */
  z?: string
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/
/** Время без пояса до микросекунд или бесконечность (замена пустого значения). */
const LOCAL_TIME = /^(?:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}|-?infinity)$/
const NUMBER = /^\d{1,14}(?:\.\d{1,2})?$/
/** float8 текстом PostgreSQL: пустое значение пользовательского поля в сортировке — -Infinity. */
const FLOAT = /^(?:-?Infinity|-?\d+(?:\.\d+)?(?:e[+-]\d+)?)$/
const MAX_TEXT = 400

/**
 * Время `value` (ISO 8601 UTC) существует и подходит PostgreSQL. Года 0000 у него нет: для Date
 * это обычный год, а база ответила бы ошибкой. Годы 0001–9999 он принимает все.
 */
function existingTime(value: string): boolean {
  if (value.startsWith('0000')) return false
  const date = new Date(value)
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 19) === value.slice(0, 19)
}

/** Значение курсора подходит к типу колонки (иначе база ответила бы ошибкой, а не 400). */
export function validCursorValue(cast: SortCast, value: string): boolean {
  switch (cast) {
    case 'timestamptz':
      return TIME.test(value) && existingTime(value)
    case 'timestamp':
      return LOCAL_TIME.test(value) && (value.endsWith('infinity') || existingTime(`${value}Z`))
    case 'numeric':
      return NUMBER.test(value)
    case 'text':
      return value.length <= MAX_TEXT && !hasNul(value)
    case 'float8':
      return FLOAT.test(value)
  }
}

/**
 * Курсор: непрозрачная строка base64url с колонкой и направлением сортировки, значением и id.
 * Курсор другой сортировки не подходит (400): страницы одной выдачи — с одной сортировкой.
 */
export function encodePageCursor(sort: string, position: PagePosition): string {
  const { v, id, z } = position
  return Buffer.from(JSON.stringify({ s: sort, v, id, z })).toString('base64url')
}

/** Курсор из строки запроса для сортировки `sort`; не тот — undefined. */
export function decodePageCursor(
  raw: string,
  sort: string,
  cast: SortCast,
): PagePosition | undefined {
  let value: unknown
  try {
    value = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
  } catch {
    return undefined
  }
  if (typeof value !== 'object' || value === null) return undefined
  const { s, v, id } = value as Record<string, unknown>
  if (s !== sort || typeof v !== 'string' || typeof id !== 'string' || !UUID.test(id)) {
    return undefined
  }
  return validCursorValue(cast, v) ? { v, id: id.toLowerCase() } : undefined
}

const CAST: Record<SortCast, (value: string) => RawBuilder<unknown>> = {
  timestamptz: (value) => sql`cast(${value} as timestamptz)`,
  timestamp: (value) => sql`cast(${value} as timestamp)`,
  numeric: (value) => sql`cast(${value} as numeric)`,
  text: (value) => sql`cast(${value} as text)`,
  float8: (value) => sql`cast(${value} as double precision)`,
}

/** Условие «строка после позиции» для сортировки `key` по `direction`, затем по `idColumn`. */
export function afterPosition(
  key: SortKey,
  direction: SortDirection,
  idColumn: string,
  position: PagePosition,
): RawBuilder<SqlBool> {
  const row = sql`(${key.order}, ${sql.ref(idColumn)})`
  const at = sql`(${CAST[key.cast](position.v)}, cast(${position.id} as uuid))`
  return direction === 'desc' ? sql<SqlBool>`${row} < ${at}` : sql<SqlBool>`${row} > ${at}`
}

/** Сколько может идти точный подсчёт всей выдачи, мс: цель экранов — до 1 с. */
export const EXACT_COUNT_MS = 1_000

/**
 * Выполняет чтение `fn` с пределом `ms` на команду; не успело — null, а транзакция запроса
 * остаётся рабочей. Предел запроса (http/query-limit.ts) потом тот же, что был.
 */
async function withinTime<T>(
  db: Kysely<Database>,
  ms: number,
  fn: () => Promise<T>,
): Promise<T | null> {
  const { rows } = await sql<{ ms: number }>`
    select setting::int as ms from pg_settings where name = 'statement_timeout'
  `.execute(db)
  const before = rows[0]?.ms ?? 0
  const limit = (value: number) =>
    sql`select set_config('statement_timeout', ${String(value)}, true)`.execute(db)
  try {
    return await inSavepoint(db, async () => {
      await limit(before === 0 ? ms : Math.min(before, ms))
      const result = await fn()
      await limit(before)
      return result
    })
  } catch (error) {
    if (isQueryTimeout(error)) return null
    throw error
  }
}

/**
 * Счётчик выдачи `query` (уже с условиями WHERE): точное число, если база считает его за
 * `exactMs`. Не успела — считает до EXACT_COUNT_LIMIT: меньше — число точное, набралось —
 * «не меньше 10 000» (`approximate`). Оценка планировщика не годится: в охвате менеджера она
 * расходилась с настоящим числом втрое (тикет crm-build/24).
 */
export async function countRows(
  db: Kysely<Database>,
  // biome-ignore lint/suspicious/noExplicitAny: запрос любой таблицы списка
  query: SelectQueryBuilder<any, any, any>,
  exactMs: number = EXACT_COUNT_MS,
): Promise<ListCount> {
  const rows = query.clearSelect().clearOrderBy().clearLimit().select(sql`1`.as('one'))
  const count = async (counted: typeof rows) => {
    const result = await sql<{ n: number }>`
      select count(*)::int as n from (${counted}) as counted
    `.execute(db)
    return result.rows[0]?.n ?? 0
  }
  const exact = await withinTime(db, exactMs, () => count(rows))
  if (exact !== null) return { count: exact, approximate: false }
  const capped = await count(rows.limit(EXACT_COUNT_LIMIT))
  return { count: capped, approximate: capped === EXACT_COUNT_LIMIT }
}
