import type { ContactTable, Database } from '@alpi/db'
import { type Kysely, type Selectable, sql } from 'kysely'

/**
 * Дни рождения контактов `rows` текстом ГГГГ-ММ-ДД (тикет crm-deals/23). В строке, прочитанной
 * selectAll, драйвер уже сдвинул `birthday` часовым поясом процесса: из неё берётся только то, что
 * день есть.
 */
export async function birthdaysOf(
  db: Kysely<Database>,
  rows: readonly Pick<Selectable<ContactTable>, 'id' | 'birthday'>[],
): Promise<Map<string, string>> {
  const ids = rows.flatMap((row) => (row.birthday === null ? [] : [row.id]))
  if (ids.length === 0) return new Map()
  const days = await db
    .selectFrom('contact')
    .select(['id', sql<string>`to_char(birthday, 'YYYY-MM-DD')`.as('day')])
    .where('id', 'in', ids)
    .where('birthday', 'is not', null)
    .execute()
  return new Map(days.map((row) => [row.id, row.day]))
}
