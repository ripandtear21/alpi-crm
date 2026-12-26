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
//   значение, которое было до них, а не то, что оставили они;
// - значение сейчас — то, что оставили отменяемые операции (или уже прежнее, до них). Разошлось —
//   его записали мимо истории (синхронизация Pipedrive), и оно остаётся: CHANGED_AFTER. Поле, которого
//   отменяемые операции не меняли (валюта, когда они меняли сумму), при них было таким, каким его
//   оставила последняя строка истории до них, а нет её — каким его застала первая после.
//
// Поля, которые возвращаются только вместе (сумма и валюта), отмена не вернёт и тогда, когда строки
// ничему не мешают, но вернулось бы значение операции, которую уже отменили (staleFields; тикет
// crm-history/18).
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

/** Что операции, отменённые позже, значат для отмены. */
export interface UndoneEdits {
  rows: UndoneRows
  /** «запись/поле», которым отмена вернула бы значение уже отменённой операции (staleFields). */
  stale: ReadonlySet<string>
}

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
  /** Из них те, что вместе возвращает и отмена изменений ключа (registry.ts, `linked`). */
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
  /**
   * Отмена, которой принадлежит строка: сама отмена или та, что отменила операцию строки. У остальных —
   * их операция, а у правки без операции — сама строка.
   */
  undo_id: string
  /** Строка пары «операция и её отмена». */
  paired: boolean
  /** Строка отменённой операции, а не самой отмены. */
  undone: boolean
  /** Строка отменяемых операций. */
  own: boolean
  /** Строка массовой операции. */
  bulk: boolean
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

const pairOf = (row: HistoryRow) => placeOf(row.undo_id, row.entity_id, row.field)

/** Отчёт отмены об одной записи. */
const reportOf = (undoId: string, entityId: string) => `${undoId}/${entityId}`

/** Прочитанные отчёты отмен. */
interface Reports {
  /** О каких записях прочитаны (reportOf). */
  read: ReadonlySet<string>
  /** Поля, о которых они говорят «повернуто» (placeOf). */
  reverted: ReadonlySet<string>
}

/** Строки (по порядку) по записям и именам полей `nameOf`; поле без имени пропускается. */
function historiesOf(
  rows: readonly HistoryRow[],
  nameOf: (field: string) => string | undefined,
): Map<string, HistoryRow[]> {
  const histories = new Map<string, HistoryRow[]>()
  for (const row of rows) {
    const name = nameOf(row.field)
    if (name === undefined) continue
    const place = `${row.entity_id}/${name}`
    const history = histories.get(place)
    if (history) history.push(row)
    else histories.set(place, [row])
  }
  return histories
}

/** Время вставки строки истории `c` — как в движке отката (engine.ts). */
const AT = sql.raw('coalesce(c.recorded_at, c.occurred_at)')

const nothingUndone = (): UndoneEdits => ({ rows: new Set(), stale: new Set() })

/** Операции, отменённые позже `operationIds`, у записей `ids`; `db` — транзакция. */
export async function undoneRows(db: Kysely<Database>, query: UndoneQuery): Promise<UndoneEdits> {
  if (query.ids.length === 0 || query.operationIds.length === 0) return nothingUndone()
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
    return nothingUndone()
  }
}

async function findUndone(db: Kysely<Database>, query: UndoneQuery): Promise<UndoneEdits> {
  const { type, ids, operationIds, fields, current } = query
  const { groups = new Map<string, string>(), linked = groups } = query
  const ops = sql`${[...operationIds]}::uuid[]`
  const { rows } = await sql<HistoryRow>`
    select c.id, c.entity_id, c.field, c.before, c.after,
      c.before is null as no_before, c.after is null as no_after,
      coalesce(o.undone_by, o.id, c.id) as undo_id, o.undone_by is not null as undone,
      coalesce(o.undone_by is not null or o.kind = 'undo', false) as paired,
      coalesce(o.id = any(${ops}), false) as own, coalesce(o.kind = 'bulk', false) as bulk,
      coalesce(o.id = any(array(
        select s.undone_by from history_operation s
        where s.id = any(${ops}) and s.undone_by is not null
      )), false) as self,
      ${AT} >= (select min(s.started_at) from history_operation s where s.id = any(${ops})) as late
    from change_log c
    left join history_operation o on o.project_id = c.project_id and o.id = c.operation_id
    where c.entity_type = ${type} and c.entity_id = any(${[...ids]}::uuid[]) and c.source is null
      and ${fields ? sql`c.field = any(${[...fields]}::text[])` : sql`true`}
      and (o.id = any(${ops}) or o.undone_by is not null or o.kind = 'undo'
        or c.field = any(${[...groups.keys()]}::text[]))
    order by ${AT}, c.id
  `.execute(db)

  const late = new Set(rows.flatMap((row) => (row.late && !row.own ? [pairOf(row)] : [])))
  const reports = await readReports(
    db,
    type,
    rows.filter((row) => row.undone && !row.own && late.has(pairOf(row))),
  )
  const { reverted } = reports
  if (reverted.size === 0) return nothingUndone()

  const places = historiesOf(rows, (field) => field)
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
  // Группы — те же, что у движка в этой отмене (planGroup).
  const bulk = rows.some((row) => row.own && row.bulk)
  return { rows: undone, stale: staleFields(rows, reports, bulk ? groups : linked) }
}

/**
 * Отчёты отмен строк `rows`. Запрос читает все эти отмены у всех этих записей, а в ответе — только
 * отмены строк самой записи: иначе он зависел бы от того, какие записи попали в порцию вместе с ней.
 */
async function readReports(
  db: Kysely<Database>,
  type: string,
  rows: readonly HistoryRow[],
): Promise<Reports> {
  const read = new Set(rows.map((row) => reportOf(row.undo_id, row.entity_id)))
  if (rows.length === 0) return { read, reverted: new Set() }
  const undoIds = [...new Set(rows.map((row) => row.undo_id))]
  const entityIds = [...new Set(rows.map((row) => row.entity_id))]
  const items = await sql<{ undo_id: string; entity_id: string; field: string }>`
    select undo_id, entity_id, field from history_undo_item
    where undo_id = any(${undoIds}::uuid[]) and entity_type = ${type}
      and entity_id = any(${entityIds}::uuid[]) and field is not null and outcome = 'reverted'
  `.execute(db)
  const own = items.rows.filter((item) => read.has(reportOf(item.undo_id, item.entity_id)))
  return {
    read,
    reverted: new Set(own.map((item) => placeOf(item.undo_id, item.entity_id, item.field))),
  }
}

/** Вернула ли отмена `undoId` поле, у которого до отменяемых операций строки `earlier`. */
function isReturned(
  undoId: string,
  earlier: readonly HistoryRow[],
  { read, reverted }: Reports,
): boolean {
  const pair = earlier.filter((row) => row.undo_id === undoId)
  const [first] = pair
  const last = pair.at(-1)
  if (!first || !last) return false
  if (read.has(reportOf(undoId, first.entity_id))) return reverted.has(pairOf(first))
  // Отчёт отмены, законченной до отменяемых операций, не читается: о ней говорит её строка. Строки
  // нет, если операция вернула значение сама; правил поле между её строками кто-то ещё — отмена его
  // пропустила.
  if (pair.some((row) => !row.undone)) return true
  const between = earlier.slice(earlier.indexOf(first), earlier.indexOf(last))
  return sameValue(first.field, last.after, first.before) && between.every((row) => row.paired)
}

/**
 * Поля групп (`groups`), которым отмена вернула бы значение операции, которую саму уже отменили: «запись/
 * поле». Сравниваются два значения на момент первой правки группы отменяемыми операциями (как `base` в
 * engine.ts): каким поле было и каким было бы без операций, которые отменили и вернули. Второе — в
 * последней оставшейся строке, а нет её — «было» самой первой. Разошлись или совпали случайно, и нынешнее
 * последней поставила операция, о которой отчёт отмены говорит «повернуто», — возвращать его нельзя. Не
 * она — значение записали мимо истории или вернула остановленная отмена, и оно возвращается.
 */
function staleFields(
  rows: readonly HistoryRow[],
  reports: Reports,
  groups: ReadonlyMap<string, string>,
): Set<string> {
  const stale = new Set<string>()
  for (const history of historiesOf(rows, (field) => groups.get(field)).values()) {
    const start = history.findIndex((row) => row.own)
    if (start === -1) continue
    const since = history.slice(start)
    for (const field of new Set(since.flatMap((row) => (row.own ? [row.field] : [])))) {
      const base = since.find((row) => row.field === field && !row.self)
      const earlier = history.slice(0, start).filter((row) => row.field === field)
      const [first] = earlier
      if (!base || !first) continue
      const undoIds = new Set(earlier.flatMap((row) => (row.paired ? [row.undo_id] : [])))
      const returned = new Set([...undoIds].filter((id) => isReturned(id, earlier, reports)))
      const left = earlier.filter((row) => !returned.has(row.undo_id))
      const last = left.at(-1)
      const expected = last ? last.after : first.before
      const isStale = (row: HistoryRow) => row.undone && reports.reverted.has(pairOf(row))
      const source = earlier.findLast(
        (row) => sameValue(field, row.after, base.before) && (left.includes(row) || isStale(row)),
      )
      if (!source || !isStale(source)) continue
      // То же значение могла оставить и другая строка, а поле до отменённой операции уже сменилось: её
      // первая правка после той строки застала другое.
      const rest = last ? earlier.slice(earlier.indexOf(last)) : earlier
      const found = rest.find((row) => row.undo_id === source.undo_id)?.before
      if (sameValue(field, base.before, expected) && sameValue(field, base.before, found)) continue
      stale.add(`${base.entity_id}/${field}`)
    }
  }
  return stale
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
): Promise<UndoneEdits> {
  const undone = new Set<string>()
  const stale = new Set<string>()
  for (const type of new Set(refs.map((ref) => ref.entityType))) {
    const handler = registry.get(type)
    if (!handler) continue
    const ids = refs.flatMap((ref) => (ref.entityType === type ? [ref.entityId] : []))
    const found = await undoneRows(trx, {
      type,
      ids,
      operationIds,
      groups: new Map([...handler.linked, ...handler.bulkLinked]),
      linked: handler.linked,
      current: (records) => valuesNow(trx, handler, ctx, operationIds, records),
    })
    for (const id of found.rows) undone.add(id)
    for (const place of found.stale) stale.add(place)
  }
  return { rows: undone, stale }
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
