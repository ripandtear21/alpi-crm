import type { Database } from '@alpi/db'
import {
  type ConditionEntity,
  type CurrencyCode,
  FILTER_FIELDS,
  type FilterFieldSpec,
  type FilterNode,
  groupParts,
  isFilterGroup,
  type ProjectCurrencies,
} from '@alpi/shared'
import { type Kysely, type SqlBool, sql } from 'kysely'
import type { FilterParam } from '../filters/compile.ts'

// Валюты проекта в базе (тикет crm-build/38): чем проверяются сделки, деньги своих полей, фильтры,
// заявки и загрузка из Pipedrive. Экран и маршруты — currencies.ts.
//
// - Проект — из контекста транзакции (withProject), как у политик row-level security: вызывающий не
//   передаёт его и не может перепутать.
// - Новой сумме ставится только действующая валюта списка. Архивная остаётся у записей, которые её уже
//   хранят: читается, отбирается, копируется, сливается и возвращается отменой.

const OWN_PROJECT = sql<SqlBool>`project_id = nullif(current_setting('app.project_id', true), '')::uuid`

/**
 * Все валюты проекта, вместе с архивными. `lock` — перед записью денег своего поля: внешнего ключа у
 * них нет, поэтому удаление валюты ждёт конца транзакции и видит отметку использования. `archivedUsable`
 * — архивная валюта годится, как действующая: значение не выбирают, а повторяют (отмена, Pipedrive).
 */
export async function projectCurrencies(
  db: Kysely<Database>,
  { lock = false, archivedUsable = false }: { lock?: boolean; archivedUsable?: boolean } = {},
): Promise<ProjectCurrencies> {
  const query = db
    .selectFrom('project_currency')
    .select(['code', 'archived_at'])
    .where(OWN_PROJECT)
    .orderBy('code')
  const rows = await (lock ? query.forKeyShare() : query).execute()
  return new Map(
    rows.map((row) => [row.code, { archived: row.archived_at !== null && !archivedUsable }]),
  )
}

/** Валюта, которую получает сумма без названной валюты: новая сделка, заявка, лид Pipedrive. */
export async function defaultCurrency(db: Kysely<Database>): Promise<CurrencyCode> {
  const { code } = await db
    .selectFrom('project_currency')
    .select('code')
    .where(OWN_PROJECT)
    .where('is_default', '=', true)
    .executeTakeFirstOrThrow()
  return code
}

/**
 * Можно ли записать валюту `code` вместо `current`: 'unknown' — такой нет в списке проекта, 'archived' —
 * есть, но в архиве; прежнюю валюту записи — всегда можно. Строка списка держится до конца
 * транзакции: удаление и архив подождут и увидят, что валюта использована.
 */
export async function checkCurrency(
  db: Kysely<Database>,
  code: CurrencyCode | undefined,
  current?: CurrencyCode,
): Promise<'unknown' | 'archived' | null> {
  if (code === undefined || code === current) return null
  const row = await db
    .selectFrom('project_currency')
    .select('archived_at')
    .where(OWN_PROJECT)
    .where('code', '=', code)
    .forKeyShare()
    .executeTakeFirst()
  if (!row) return 'unknown'
  return row.archived_at === null ? null : 'archived'
}

/**
 * Валюты `codes` записи, которая переезжает сюда из другого проекта (pipedrive-sync/deals.ts): каких в
 * списке нет, те встают в него архивными. Так сумма и валюта записи не меняются, внешний ключ цел, а
 * выбрать такую валюту в этом проекте по-прежнему нельзя.
 */
export async function keepMovedCurrencies(
  db: Kysely<Database>,
  codes: readonly CurrencyCode[],
): Promise<void> {
  if (codes.length === 0) return
  await sql`
    insert into project_currency (project_id, code, position, archived_at)
    select p.id, c.code, p.last + c.ord, now()
    from unnest(${[...new Set(codes)]}::text[]) with ordinality as c (code, ord)
    cross join (
      select nullif(current_setting('app.project_id', true), '')::uuid as id,
        coalesce(max(position), 0) as last
      from project_currency where ${OWN_PROJECT}
    ) p
    on conflict (project_id, code) do nothing
  `.execute(db)
}

/** Валюты денежных полей записи (`custom`): значения полей типа «деньги» — `{ amount, currency }`. */
export function moneyCurrencies(custom: unknown): CurrencyCode[] {
  if (typeof custom !== 'object' || custom === null) return []
  return Object.values(custom).flatMap((value: unknown) =>
    typeof value === 'object' && value !== null && 'amount' in value && 'currency' in value
      ? [String(value.currency)]
      : [],
  )
}

/** Условия на валюту в дереве: путь значения (`.and.0.value`) и сами коды. */
function currencyConditions(
  entity: ConditionEntity,
  node: FilterNode,
  path = '',
): { path: string; codes: unknown[] }[] {
  if (isFilterGroup(node)) {
    const { op, items } = groupParts(node)
    return items.flatMap((item, index) =>
      currencyConditions(entity, item, `${path}.${op}.${index}`),
    )
  }
  const fields: Record<string, FilterFieldSpec> = FILTER_FIELDS[entity]
  if (fields[node.field]?.list !== 'currencies') return []
  const { value } = node
  return [
    {
      path: `${path}.value`,
      codes: Array.isArray(value) ? value : value === undefined ? [] : [value],
    },
  ]
}

/**
 * Путь первого условия с валютой, которой в проекте нет; null — таких нет. Архивная — годится: старые
 * сделки в ней ищут. Условия без валюты базу не читают.
 */
export async function unknownFilterCurrency(
  db: Kysely<Database>,
  entity: ConditionEntity,
  filter: FilterNode,
): Promise<string | null> {
  const conditions = currencyConditions(entity, filter)
  if (conditions.length === 0) return null
  const known = await projectCurrencies(db)
  return (
    conditions.find(({ codes }) => codes.some((code) => !known.has(String(code))))?.path ?? null
  )
}

/** Текст отказа по условию с валютой, которой в проекте нет. */
export const UNKNOWN_FILTER_CURRENCY = 'такой валюты в проекте нет'

/**
 * Разобранный параметр `filter` (readFilterParam) — с проверкой валют по списку проекта. Сохранённый
 * фильтр проверен при сохранении и читается без неё: удалённую с тех пор валюту он просто не найдёт.
 */
export async function withKnownCurrencies(
  db: Kysely<Database>,
  entity: ConditionEntity,
  param: FilterParam,
): Promise<FilterParam> {
  if (!param.ok || param.filter === undefined) return param
  const path = await unknownFilterCurrency(db, entity, param.filter)
  return path === null
    ? param
    : { ok: false, path: `filter${path}`, message: UNKNOWN_FILTER_CURRENCY }
}
