import type { ContactTable, Database } from '@alpi/db'
import { type Kysely, type Selectable, sql } from 'kysely'

/**
 * День рождения контакта текстом ГГГГ-ММ-ДД (тикет crm-deals/23). Столбец `birthday`, прочитанный
 * как есть, драйвер сдвигает часовым поясом процесса.
 */
export const BIRTHDAY_DAY = sql<string | null>`to_char(contact.birthday, 'YYYY-MM-DD')`

/** Дни рождения контактов, строки которых прочитаны selectAll: из них — только то, что день есть. */
export async function birthdaysOf(
  db: Kysely<Database>,
  rows: readonly Pick<Selectable<ContactTable>, 'id' | 'birthday'>[],
): Promise<Map<string, string | null>> {
  const ids = rows.flatMap((row) => (row.birthday === null ? [] : [row.id]))
  if (ids.length === 0) return new Map()
  const days = await db
    .selectFrom('contact')
    .select(['id', BIRTHDAY_DAY.as('day')])
    .where('id', 'in', ids)
    .execute()
  return new Map(days.map((row) => [row.id, row.day]))
}
