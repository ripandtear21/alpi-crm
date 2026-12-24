import type { Database } from '@alpi/db'
import { type Kysely, sql } from 'kysely'

// Цепочки слитых контактов (тикет crm-deals/27): окончательное удаление контакта — вручную
// (contacts.ts, purgeContact) и ночной очисткой (trash/purgers.ts) — стирает и всех слитых в него
// (purge_from_trash, migrations/0027).

/** Контакты `ids` со всеми слитыми в них по цепочке: id → он сам и его цепочка. */
export async function contactChains(
  db: Kysely<Database>,
  ids: readonly string[],
): Promise<Map<string, string[]>> {
  const { rows } = await sql<{ root: string; ids: string[] }>`
    with recursive chain(root, id) as (
      select c.id, c.id from contact c where c.id = any (${ids}::uuid[])
      union
      select chain.root, c.id from contact c join chain on c.merged_into_id = chain.id
    )
    select root, array_agg(id::text order by id) as ids from chain group by root
  `.execute(db)
  return new Map(rows.map((row) => [row.root, row.ids]))
}

/**
 * Блокирует FOR UPDATE контакты `ids` и всех слитых в них — одним запросом по id, как слияние и его
 * откат (merge/contacts.ts), и до сделок этих контактов: иначе взаимоблокировка (40P01). Пока
 * ждали, цепочка могла измениться (откат слияния) — вызывающий читает её после.
 */
export async function lockContactChains(
  db: Kysely<Database>,
  ids: readonly string[],
): Promise<void> {
  const chained = [...new Set([...(await contactChains(db, ids)).values()].flat())]
  await sql`
    select id from contact where id = any (${chained}::uuid[]) order by id for update
  `.execute(db)
}
