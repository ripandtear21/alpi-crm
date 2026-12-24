import { type Database, withProject } from '@alpi/db'
import { INBOUND_RETENTION_DAYS, UNLINKED_VIEW_RETENTION_DAYS } from '@alpi/shared'
import type { Kysely } from 'kysely'

// Ночная очистка журнала входящих (тикет crm-intake/06; пункт 38, ADR 0006): строки старше
// 30 дней удаляются вместе с сырыми телами. Проекты — по одному, каждый в своём withProject
// (row-level security показывает только его строки). Сбой одного проекта не останавливает
// остальные; после обхода он пробрасывается, и задача повторится. Регистрации и пары
// «источник, event_id» очистка не трогает.
//
// Той же задачей — просмотры вебинара старше года, для которых клиент так и не нашёлся (тикет
// crm-intake/17). Просмотры клиентов остаются.

const DAY_MS = 24 * 60 * 60 * 1000

/** Удаляет старое от `now` во всех проектах: строки журнала и просмотры без клиента; их число. */
export async function purgeInbound(
  db: Kysely<Database>,
  now: Date = new Date(),
): Promise<{ requests: number; views: number }> {
  const before = (days: number) => new Date(now.getTime() - days * DAY_MS)
  const projects = await db.selectFrom('project').select('id').orderBy('id').execute()
  const failures: unknown[] = []
  const deleted = { requests: 0, views: 0 }
  for (const { id } of projects) {
    try {
      const result = await withProject(db, id, async (trx) => ({
        requests: await trx
          .deleteFrom('inbound_request')
          .where('received_at', '<', before(INBOUND_RETENTION_DAYS))
          .executeTakeFirst(),
        views: await trx
          .deleteFrom('webinar_view')
          .where('contact_id', 'is', null)
          .where('created_at', '<', before(UNLINKED_VIEW_RETENTION_DAYS))
          .executeTakeFirst(),
      }))
      deleted.requests += Number(result.requests.numDeletedRows)
      deleted.views += Number(result.views.numDeletedRows)
    } catch (error) {
      console.error(`журнал входящих проекта ${id} не очищен`, error)
      failures.push(error)
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, `журнал входящих не очищен в ${failures.length} проектах`)
  }
  return deleted
}
