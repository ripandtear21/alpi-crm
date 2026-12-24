import { type ChangeAuthor, recordChangeOfEach } from '../change-log/record.ts'

/**
 * Контакты и сделки организации `id`, которую сейчас сотрут из корзины, остаются без неё — с
 * строкой в истории каждой: саму связь обнуляет внешний ключ (ON DELETE SET NULL), без следа и
 * события (тикет crm-integrations-api/32). Общее для стирания вручную (organizations.ts) и очистки
 * по сроку (trash/purgers.ts): у неё автора нет, и событий тоже (events/record-events.ts).
 *
 * Организация заблокирована вызывающим: новая связь с ней ждёт. Порядок блокировок — организация,
 * её контакты, потом сделки, по id (history/undo/locks.ts).
 */
export async function detachOrganization(author: ChangeAuthor, id: string): Promise<void> {
  for (const type of ['contact', 'deal'] as const) {
    const linked = await author.db
      .selectFrom(type)
      .select('id')
      .where('organization_id', '=', id)
      .orderBy('id')
      .forUpdate()
      .execute()
    await recordChangeOfEach(
      author,
      type,
      linked.map((row) => row.id),
      { field: 'organizationId', before: id, after: null },
    )
  }
}
