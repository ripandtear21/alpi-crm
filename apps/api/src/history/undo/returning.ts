import type { Database } from '@alpi/db'
import { type Kysely, type RawBuilder, sql } from 'kysely'

// Записи, которые лежат в корзине из-за самих отменяемых операций (тикет crm-integrations-api/30).

type TrashedType = 'deal' | 'contact' | 'organization'

const at = (alias: string) => sql.raw(`coalesce(${alias}.recorded_at, ${alias}.occurred_at)`)

/** Строки истории корзины записи `r`. */
const trashRows = (type: TrashedType, alias: string) => sql`
  ${sql.ref(`${alias}.entity_type`)} = ${type} and ${sql.ref(`${alias}.entity_id`)} = r.id
    and ${sql.ref(`${alias}.field`)} = 'deletedAt' and ${sql.ref(`${alias}.source`)} is null`

async function trashed(
  db: Kysely<Database>,
  type: TrashedType,
  ids: readonly string[],
  ops: RawBuilder<unknown>,
  also: RawBuilder<unknown> = sql`true`,
): Promise<Set<string>> {
  if (ids.length === 0) return new Set()
  const { rows } = await sql<{ id: string }>`
    select r.id from ${sql.table(type)} r
    where r.id = any(${[...ids]}::uuid[]) and r.deleted_at is not null
      and (
        select c.operation_id from change_log c
        where ${trashRows(type, 'c')} order by ${at('c')} desc, c.id desc limit 1
      ) = any(${ops}) and ${also}
  `.execute(db)
  return new Set(rows.map((row) => row.id))
}

const idList = (ids: readonly string[]) => sql`${[...ids]}::uuid[]`

/** Какие из записей `ids` последними убрали в корзину операции `operationIds`. */
export const trashedByOperations = (
  db: Kysely<Database>,
  type: TrashedType,
  ids: readonly string[],
  operationIds: readonly string[],
) => trashed(db, type, ids, idList(operationIds))

/**
 * Какие из контактов или организаций `ids` отмена операций `operationIds` вернёт из корзины — по тем
 * же правилам, что движок (engine.ts, planGroup): убрали их эти операции, а не создали сами, до
 * операций запись была живой, и чужая правка между ними её в корзину не клала. Возвращаются они
 * раньше сделок, которые на них ссылаются (engine.ts, orderedRecords), а предпросмотр считает их уже
 * возвращёнными.
 */
export function returningFromTrash(
  db: Kysely<Database>,
  type: 'contact' | 'organization',
  ids: readonly string[],
  operationIds: readonly string[],
): Promise<Set<string>> {
  const ops = idList(operationIds)
  return trashed(
    db,
    type,
    ids,
    ops,
    sql`not exists (
        select 1 from history_operation_created h
        where h.entity_type = ${type} and h.entity_id = r.id and h.operation_id = any(${ops})
      ) and (
        select f.before = 'null'::jsonb and coalesce((
            select c.after = 'null'::jsonb from change_log c
            where ${trashRows(type, 'c')} and ${at('c')} >= ${at('f')}
              and (c.operation_id is null or not c.operation_id = any(${ops}))
            order by ${at('c')} desc, c.id desc limit 1
          ), true)
        from change_log f
        where ${trashRows(type, 'f')} and f.operation_id = any(${ops})
        order by ${at('f')}, f.id limit 1
      )`,
  )
}
