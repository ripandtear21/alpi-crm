import type { Database } from '@alpi/db'
import { type Kysely, sql } from 'kysely'

/**
 * Какие из контактов или организаций `ids` лежат в корзине из-за самих операций `operationIds`: их
 * последнее изменение корзины — этих операций, и отмена их вернёт (тикет crm-integrations-api/30).
 * Возвращаются они раньше сделок, которые на них ссылаются (engine.ts, orderedRecords), а
 * предпросмотр считает их уже возвращёнными.
 */
export async function returningFromTrash(
  db: Kysely<Database>,
  type: 'contact' | 'organization',
  ids: readonly string[],
  operationIds: readonly string[],
): Promise<Set<string>> {
  if (ids.length === 0) return new Set()
  const { rows } = await sql<{ id: string }>`
    select r.id from ${sql.table(type)} r
    where r.id = any(${[...ids]}::uuid[]) and r.deleted_at is not null
      and (
        select c.operation_id from change_log c
        where c.entity_type = ${type} and c.entity_id = r.id and c.field = 'deletedAt'
          and c.source is null
        order by coalesce(c.recorded_at, c.occurred_at) desc, c.id desc
        limit 1
      ) = any(${[...operationIds]}::uuid[])
  `.execute(db)
  return new Set(rows.map((row) => row.id))
}
