import type { Database } from '@alpi/db'
import { type Kysely, type RawBuilder, sql } from 'kysely'
import { isoOrNull } from '../../pipelines/directory.ts'
import { type UndoneRows, undoneRows } from './undone.ts'

// Записи, которые лежат в корзине из-за самих отменяемых операций (тикет crm-integrations-api/30).
// Операция, которая вернула их, но сама потом отменена, не считается (undone.ts).

type TrashedType = 'deal' | 'contact' | 'organization'

const at = (alias: string) => sql.raw(`coalesce(${alias}.recorded_at, ${alias}.occurred_at)`)

const idList = (ids: Iterable<string>) => sql`${[...ids]}::uuid[]`

/** Строки истории корзины записи `r`, кроме `undone`. */
const trashRows = (type: TrashedType, alias: string, undone: UndoneRows) => sql`
  ${sql.ref(`${alias}.entity_type`)} = ${type} and ${sql.ref(`${alias}.entity_id`)} = r.id
    and ${sql.ref(`${alias}.field`)} = 'deletedAt' and ${sql.ref(`${alias}.source`)} is null
    and ${sql.ref(`${alias}.id`)} <> all(${idList(undone)})`

/** Строки, которые отмене не мешают (undone.ts), уже найденные вызывающим у записей `ids`. */
export interface FoundUndone {
  ids: ReadonlySet<string>
  undone: UndoneRows
}

interface TrashSearch {
  found?: FoundUndone | undefined
  /** Ещё одно условие на запись `r`. */
  also?: (undone: UndoneRows) => RawBuilder<unknown>
}

/** Какие из записей `ids` последними убрали в корзину операции `operationIds`. */
export async function trashedByOperations(
  db: Kysely<Database>,
  type: TrashedType,
  ids: readonly string[],
  operationIds: readonly string[],
  { found, also }: TrashSearch = {},
): Promise<Set<string>> {
  if (ids.length === 0) return new Set()
  const inTrash = await sql<{ id: string; deleted_at: Date }>`
    select id, deleted_at from ${sql.table(type)}
    where id = any(${idList(ids)}) and deleted_at is not null
  `.execute(db)
  if (inTrash.rows.length === 0) return new Set()
  const trashedIds = inTrash.rows.map((row) => row.id)
  const { rows: sought } = await undoneRows(db, {
    type,
    ids: trashedIds.filter((id) => !found?.ids.has(id)),
    operationIds,
    fields: ['deletedAt'],
    async current() {
      return new Map(
        inTrash.rows.map((row) => [
          row.id,
          new Map<string, unknown>([['deletedAt', isoOrNull(row.deleted_at)]]),
        ]),
      )
    },
  })
  const undone = new Set([...(found?.undone ?? []), ...sought])
  const { rows } = await sql<{ id: string }>`
    select r.id from ${sql.table(type)} r
    where r.id = any(${idList(trashedIds)}) and r.deleted_at is not null
      and (
        select c.operation_id from change_log c
        where ${trashRows(type, 'c', undone)} order by ${at('c')} desc, c.id desc limit 1
      ) = any(${idList(operationIds)}) and ${also ? also(undone) : sql`true`}
  `.execute(db)
  return new Set(rows.map((row) => row.id))
}

/**
 * Какие из контактов или организаций `ids` отмена операций `operationIds` вернёт из корзины — по
 * тем же правилам, что движок (engine.ts, planGroup): убрали их эти операции, а не создали сами,
 * до операций запись была живой, и чужая правка между ними её в корзину не клала. Возвращаются
 * они раньше сделок, которые на них ссылаются (engine.ts, orderedRecords), а предпросмотр считает
 * их уже возвращёнными. `found` — что вызывающий уже нашёл для своей порции.
 */
export function returningFromTrash(
  db: Kysely<Database>,
  type: 'contact' | 'organization',
  ids: readonly string[],
  operationIds: readonly string[],
  found?: FoundUndone,
): Promise<Set<string>> {
  const ops = idList(operationIds)
  return trashedByOperations(db, type, ids, operationIds, {
    found,
    also: (undone) => sql`not exists (
        select 1 from history_operation_created h
        where h.entity_type = ${type} and h.entity_id = r.id and h.operation_id = any(${ops})
      ) and (
        select f.before = 'null'::jsonb and coalesce((
            select c.after = 'null'::jsonb from change_log c
            where ${trashRows(type, 'c', undone)} and ${at('c')} >= ${at('f')}
              and (c.operation_id is null or not c.operation_id = any(${ops}))
            order by ${at('c')} desc, c.id desc limit 1
          ), true)
        from change_log f
        where ${trashRows(type, 'f', undone)} and f.operation_id = any(${ops})
        order by ${at('f')}, f.id limit 1
      )`,
  })
}
