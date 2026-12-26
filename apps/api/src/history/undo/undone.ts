import { isDeepStrictEqual } from 'node:util'
import type { Database } from '@alpi/db'
import { type Kysely, sql, type Transaction } from 'kysely'
import { isConcurrencyFailure } from '../../bulk/registry.ts'
import type { RecordRef } from './engine.ts'
import type { UndoContext, UndoEntityHandler, UndoInspectRecord, UndoRegistry } from './registry.ts'

// Операции, отменённые после отменяемых (тикет crm-history/17). А сменила этап 1 → 2, Б — 2 → 3, Б
// отменили: строки Б и её отмены есть в истории, но сделка снова там, где её оставила А, и отмене А
// они не мешают. Остальные чужие строки — человека, ключа, заявки, другой операции — мешают, как
// прежде.
//
// Строки пары «операция и её отмена» не считаются чужой правкой поля записи, только если верно всё:
// - операция помечена этой отменой (`undone_by`): остановленная отмена пометку снимает, и операция
//   снова мешает — даже там, где отмена успела вернуть запись;
// - отчёт отмены говорит «повернуто» именно об этой записи и этом поле: пропущенное и то, о чём
//   отчёт молчит (задачи, перешедшие со сделкой; строки товаров в истории сделки), мешает;
// - между строками пары нет строк самих отменяемых операций по этому полю: иначе отмена вернула
//   значение, которое было до них, а не то, что оставили они. У полей, которые возвращаются только
//   вместе (сумма и валюта), это видно и по другому полю группы (placesAround; тикет crm-history/18);
// - значение сейчас — то, что оставили отменяемые операции (или уже прежнее, до них). Разошлось —
//   его записали мимо истории (синхронизация Pipedrive), и оно остаётся: CHANGED_AFTER. Поле, которого
//   отменяемые операции не меняли (валюта, когда они меняли сумму), при них было таким, каким его
//   оставила последняя строка истории до них, а нет её — каким его застала первая после.
//
// Пара, которая целиком записана до начала отменяемых операций, им и так не мешает: её отчёт не
// читается. У сделки, которую много раз меняли и отменяли, иначе читались бы все прежние отчёты.
//
// Поле, значение которого прочитать нечем, считается разошедшимся. Отчёт отмены — без индекса по
// записи, поэтому читается один раз на порцию записей, а не на каждую (action.ts, engine.ts). Ошибка
// базы при этом отмену не останавливает ни в предпросмотре, ни в работе: ничего не найдено — всё чужое
// мешает.

/** id строк истории (`change_log`), которые отменяемым операциям не мешают. */
export type UndoneRows = ReadonlySet<string>

/** Поля-состояния: значение — время, но важно только, есть ли оно (в корзине, в архиве). */
export const STATE_FIELDS: readonly string[] = ['deletedAt', 'archivedAt']

/** Списки, у которых порядок ничего не значит: возвращённый участник встаёт в конец. */
const SET_FIELDS: readonly string[] = ['labels', 'participants']

/** id записи → поле → значение сейчас, в том же виде, что в истории. */
export type CurrentValues = ReadonlyMap<string, ReadonlyMap<string, unknown>>

export interface UndoneQuery {
  type: string
  ids: readonly string[]
  /** Отменяемые операции. */
  operationIds: readonly string[]
  /** Только эти поля; не названы — все. */
  fields?: readonly string[]
  /** Поля, которые возвращаются вместе: поле → имя группы (registry.ts, `linked` и `bulkLinked`). */
  groups?: ReadonlyMap<string, string>
  /** Из них те, что вместе возвращает любая отмена, и ключа тоже (registry.ts, `linked`). */
  linked?: ReadonlyMap<string, string>
  /** Значения сейчас полей записей; `value` — то, что оставили отменяемые операции. */
  current: (records: readonly UndoInspectRecord[]) => Promise<CurrentValues>
}

interface HistoryRow {
  id: string
  entity_id: string
  field: string
  before: unknown
  after: unknown
  /** Значения в истории нет (SQL NULL, а не null в JSON). */
  no_before: boolean
  no_after: boolean
  /** Отмена, которой принадлежит строка: сама отмена или та, что отменила операцию строки. */
  undo_id: string
  /** Строка отменённой операции, а не самой отмены. */
  undone: boolean
  /** Строка отменяемых операций. */
  own: boolean
  /** Строка уже идущей отмены этих операций. */
  self: boolean
  /** Записана не раньше, чем началась первая из отменяемых операций. */
  late: boolean
}

/** Поле записи, чужие строки которого не мешают, если значение сейчас — одно из `expected`. */
interface Claim {
  entityId: string
  field: string
  rowIds: string[]
  /** null — отменяемые операции поля не меняли: каким оно было при них, говорит valuesLeft. */
  expected: unknown[] | null
  /** Первая строка идущей отмены: значение, каким она его нашла, — «было» этой строки. */
  self: HistoryRow | undefined
}

const placeOf = (undoId: string, entityId: string, field: string) =>
  `${undoId}/${entityId}/${field}`

/** Время вставки строки истории `c` — как в движке отката (engine.ts). */
const AT = sql.raw('coalesce(c.recorded_at, c.occurred_at)')

/** Строки истории записей `ids`, которые не мешают отмене `operationIds`; `db` — транзакция. */
export async function undoneRows(db: Kysely<Database>, query: UndoneQuery): Promise<Set<string>> {
  if (query.ids.length === 0 || query.operationIds.length === 0) return new Set()
  await sql`savepoint undo_undone`.execute(db)
  try {
    const undone = await findUndone(db, query)
    await sql`release savepoint undo_undone`.execute(db)
    return undone
  } catch (error) {
    if (isConcurrencyFailure(error)) throw error
    await sql`rollback to savepoint undo_undone`.execute(db)
    await sql`release savepoint undo_undone`.execute(db)
    console.error(`откат: операции, отменённые позже (${query.type})`, error)
    return new Set()
  }
}

async function findUndone(db: Kysely<Database>, query: UndoneQuery): Promise<Set<string>> {
  const { type, ids, operationIds, fields, groups, linked = new Map(), current } = query
  const ops = sql`${[...operationIds]}::uuid[]`
  const { rows } = await sql<HistoryRow>`
    select c.id, c.entity_id, c.field, c.before, c.after,
      c.before is null as no_before, c.after is null as no_after,
      coalesce(o.undone_by, o.id) as undo_id, o.undone_by is not null as undone,
      o.id = any(${ops}) as own,
      o.id = any(array(
        select s.undone_by from history_operation s
        where s.id = any(${ops}) and s.undone_by is not null
      )) as self,
      ${AT} >= (select min(s.started_at) from history_operation s where s.id = any(${ops})) as late
    from change_log c
    join history_operation o on o.project_id = c.project_id and o.id = c.operation_id
    where c.entity_type = ${type} and c.entity_id = any(${[...ids]}::uuid[]) and c.source is null
      and ${fields ? sql`c.field = any(${[...fields]}::text[])` : sql`true`}
      and (o.id = any(${ops}) or o.undone_by is not null or o.kind = 'undo')
    order by ${AT}, c.id
  `.execute(db)

  const pairOf = (row: HistoryRow) => placeOf(row.undo_id, row.entity_id, row.field)
  const late = new Set(rows.flatMap((row) => (row.late && !row.own ? [pairOf(row)] : [])))
  const reverted = await revertedPlaces(
    db,
    type,
    rows.filter((row) => row.undone && !row.own && late.has(pairOf(row))),
  )
  if (reverted.size === 0) return new Set()

  const places = new Map<string, HistoryRow[]>()
  for (const row of rows) {
    const place = `${row.entity_id}/${row.field}`
    const history = places.get(place)
    if (history) history.push(row)
    else places.set(place, [row])
  }
  for (const place of placesAround(rows, linked)) reverted.delete(place)
  const claims = [...places.values()].flatMap((history) => claimOf(history, reverted) ?? [])
  const untouched = claims.filter(({ expected }) => expected === null)
  const left = await valuesLeft(db, type, untouched, operationIds, groups)
  const expectedOf = (claim: Claim) =>
    claim.expected ?? left.get(`${claim.entityId}/${claim.field}`) ?? []

  const values = new Map<string, { field: string; value: unknown }[]>()
  for (const claim of claims) {
    const [value] = expectedOf(claim)
    if (claim.self || value === undefined) continue
    const { entityId, field } = claim
    const own = values.get(entityId)
    if (own) own.push({ field, value })
    else values.set(entityId, [{ field, value }])
  }
  const now: CurrentValues =
    values.size > 0
      ? await current([...values].map(([id, own]) => ({ id, values: own })))
      : new Map()

  const undone = new Set<string>()
  for (const claim of claims) {
    const { entityId, field, rowIds, self } = claim
    const expected = expectedOf(claim)
    const found = self ? self.before : now.get(entityId)?.get(field)
    if (found === undefined || !expected.some((value) => sameValue(field, value, found))) continue
    for (const id of rowIds) undone.add(id)
  }
  return undone
}

/** Поля записей, о которых отчёты отмен строк `rows` говорят «повернуто» (placeOf). */
async function revertedPlaces(
  db: Kysely<Database>,
  type: string,
  rows: readonly HistoryRow[],
): Promise<Set<string>> {
  if (rows.length === 0) return new Set()
  const undoIds = [...new Set(rows.map((row) => row.undo_id))]
  const entityIds = [...new Set(rows.map((row) => row.entity_id))]
  const items = await sql<{ undo_id: string; entity_id: string; field: string }>`
    select undo_id, entity_id, field from history_undo_item
    where undo_id = any(${undoIds}::uuid[]) and entity_type = ${type}
      and entity_id = any(${entityIds}::uuid[]) and field is not null and outcome = 'reverted'
  `.execute(db)
  return new Set(items.rows.map((item) => placeOf(item.undo_id, item.entity_id, item.field)))
}

/**
 * Поля групп `linked`, у которых пара «операция и её отмена» (placeOf) окружила отменяемые операции:
 * первая их правка поля застала в нём значение операции этой пары, а позже пара меняла любое поле той
 * же группы. Отмена вернула бы значение операции, которую уже отменили. В самом поле строки пары после
 * них может и не быть: ключ сменил сумму, они её вернули, ключ сменил валюту — отмена ключа меняет одну
 * валюту, сумма уже прежняя. Пару с обеих сторон в одном поле находит claimOf.
 */
function placesAround(
  rows: readonly HistoryRow[],
  linked: ReadonlyMap<string, string>,
): Set<string> {
  /** Поле записи → последняя строка пар в нём. */
  const latest = new Map<string, HistoryRow>()
  const changed = new Set<string>()
  const entered = new Set<string>()
  const around = new Set<string>()
  for (const row of rows) {
    const group = linked.get(row.field)
    if (group === undefined) continue
    const field = `${row.entity_id}/${row.field}`
    if (row.own) {
      const last = changed.has(field) ? undefined : latest.get(field)
      changed.add(field)
      if (last && sameValue(row.field, last.after, row.before)) {
        entered.add(placeOf(last.undo_id, row.entity_id, group))
      }
      continue
    }
    latest.set(field, row)
    if (!entered.has(placeOf(row.undo_id, row.entity_id, group))) continue
    around.add(placeOf(row.undo_id, row.entity_id, row.field))
  }
  return around
}

/** Что из истории одного поля записи (по порядку) отменено после отменяемых операций; null — ничего. */
function claimOf(history: readonly HistoryRow[], reverted: ReadonlySet<string>): Claim | null {
  const others = history.filter((row) => !row.own && !row.self)
  const ignored = new Set<HistoryRow>()
  for (const undoId of new Set(others.flatMap((row) => (row.undone ? [row.undo_id] : [])))) {
    const pair = others.filter((row) => row.undo_id === undoId)
    const [first] = pair
    const last = pair.at(-1)
    if (!first || !last || !reverted.has(placeOf(undoId, first.entity_id, first.field))) continue
    const between = history.slice(history.indexOf(first), history.indexOf(last))
    if (between.some((row) => row.own)) continue
    for (const row of pair) ignored.add(row)
  }
  const first = history.find((row) => ignored.has(row))
  if (!first) return null

  const own = history.filter((row) => row.own)
  const [firstOwn] = own
  const lastOwn = own.at(-1)
  if (lastOwn?.no_after) return null
  const before = firstOwn && !firstOwn.no_before ? [firstOwn.before] : []
  return {
    entityId: first.entity_id,
    field: first.field,
    rowIds: [...ignored].map((row) => row.id),
    expected: lastOwn ? [lastOwn.after, ...before] : null,
    self: history.find((row) => row.self),
  }
}

/**
 * Поля, которых отменяемые операции не меняли (второе поле пары, созданная запись): «запись/поле» →
 * каким оно было при них. Говорит последняя строка истории до первой строки этих операций, от любого
 * автора; нет её — «было» первой строки после. Первая строка операций — в той же группе полей
 * (`groups`), а группы они не меняли — у записи: ключ мог сначала сменить название, потом человек —
 * валюту, и только потом ключ — сумму. Значение до самой отменённой операции не годится: между ними
 * поле могли записать мимо истории, а отменить могли и операцию, которая была раньше.
 */
async function valuesLeft(
  db: Kysely<Database>,
  type: string,
  fields: readonly Pick<Claim, 'entityId' | 'field'>[],
  operationIds: readonly string[],
  groups: ReadonlyMap<string, string> = new Map(),
): Promise<Map<string, unknown[]>> {
  if (fields.length === 0) return new Map()
  const rowsOf = sql`change_log c
    where c.entity_type = ${type} and c.entity_id = p.entity_id and c.source is null`
  const { rows } = await sql<{ entity_id: string; field: string; value: unknown }>`
    with grp as (
      select g.field, g.name
      from unnest(${[...groups.keys()]}::text[], ${[...groups.values()]}::text[]) as g (field, name)
    )
    select p.entity_id, p.field, v.value
    from unnest(
      ${fields.map(({ entityId }) => entityId)}::uuid[], ${fields.map(({ field }) => field)}::text[],
      ${fields.map(({ field }) => groups.get(field) ?? field)}::text[]
    ) as p (entity_id, field, name)
    cross join lateral (
      select coalesce(
        min(${AT}) filter (where coalesce(g.name, c.field) = p.name), min(${AT})
      ) as first_at
      from change_log c
      left join grp g on g.field = c.field
      where c.entity_type = ${type} and c.entity_id = p.entity_id and c.source is null
        and c.operation_id = any(${[...operationIds]}::uuid[])
    ) o
    cross join lateral (
      select value from (
        (select 1 as place, c.after as value from ${rowsOf}
          and c.field = p.field and ${AT} < o.first_at
          order by ${AT} desc, c.id desc limit 1)
        union all
        (select 2, c.before from ${rowsOf}
          and c.field = p.field and (o.first_at is null or ${AT} >= o.first_at)
          order by ${AT}, c.id limit 1)
      ) known
      order by place limit 1
    ) v
    where v.value is not null
  `.execute(db)
  return new Map(rows.map((row) => [`${row.entity_id}/${row.field}`, [row.value]]))
}

/**
 * Одно ли это значение поля: у корзины и архива — одно ли состояние, у меток и участников порядок не
 * важен. У остальных — точно то же, вместе с порядком: у телефонов и email первый — основной.
 */
export function sameValue(field: string, a: unknown, b: unknown): boolean {
  if (STATE_FIELDS.includes(field)) return (a === null) === (b === null)
  if (SET_FIELDS.includes(field) && Array.isArray(a) && Array.isArray(b)) {
    const within = (some: unknown[], all: unknown[]) =>
      some.every((x) => all.some((y) => isDeepStrictEqual(x, y)))
    return a.length === b.length && within(a, b) && within(b, a)
  }
  return isDeepStrictEqual(a, b)
}

/**
 * То же для записей `refs` всех видов: значения сейчас дают обработчики `registry`. Считается один
 * раз на порцию — и в предпросмотре, и в отмене (под блокировками порции).
 */
export async function undoneEdits(
  trx: Transaction<Database>,
  registry: UndoRegistry,
  ctx: UndoContext,
  operationIds: readonly string[],
  refs: readonly RecordRef[],
): Promise<Set<string>> {
  const undone = new Set<string>()
  for (const type of new Set(refs.map((ref) => ref.entityType))) {
    const handler = registry.get(type)
    if (!handler) continue
    const ids = refs.flatMap((ref) => (ref.entityType === type ? [ref.entityId] : []))
    const rows = await undoneRows(trx, {
      type,
      ids,
      operationIds,
      groups: new Map([...handler.linked, ...handler.bulkLinked]),
      linked: handler.linked,
      current: (records) => valuesNow(trx, handler, ctx, operationIds, records),
    })
    for (const id of rows) undone.add(id)
  }
  return undone
}

/** Значения сейчас: сверяемые поля читает `inspect`, остальные — `current` обработчика. */
async function valuesNow(
  trx: Transaction<Database>,
  handler: UndoEntityHandler,
  ctx: UndoContext,
  operationIds: readonly string[],
  records: readonly UndoInspectRecord[],
): Promise<CurrentValues> {
  const inspected = await handler.inspect?.(trx, records, ctx, operationIds, { lock: false })
  const others = await handler.current?.(
    trx,
    records.map((record) => record.id),
  )
  return new Map(
    records.map(({ id }): [string, Map<string, unknown>] => {
      const own = new Map<string, unknown>(others?.get(id) ?? [])
      for (const [field, { current }] of inspected?.get(id) ?? []) own.set(field, current)
      return [id, own]
    }),
  )
}
