import { type Database, withProject } from '@alpi/db'
import type { Kysely } from 'kysely'
import { NOTIFICATION_RETENTION_DAYS } from './notifications.ts'

// Очистка колокольчика (тикет crm-tasks/11): ежедневно уведомления старше 30 дней
// (NOTIFICATION_RETENTION_DAYS) удаляются — прочитанные и нет. Проекты — по одному, каждый в
// своём withProject, как webhook-purge (apps/api/src/jobs/webhook-purge.ts). Сбой одного
// проекта не останавливает остальные; после обхода он пробрасывается, и задача повторится.

const DAY_MS = 24 * 60 * 60 * 1000

/** Удаляет уведомления старше 30 дней от `now` во всех проектах; возвращает их число. */
export async function purgeNotifications(
  db: Kysely<Database>,
  now: Date = new Date(),
): Promise<number> {
  const cutoff = new Date(now.getTime() - NOTIFICATION_RETENTION_DAYS * DAY_MS)
  const projects = await db.selectFrom('project').select('id').orderBy('id').execute()
  const failures: unknown[] = []
  let deleted = 0
  for (const { id } of projects) {
    try {
      const result = await withProject(db, id, (trx) =>
        trx.deleteFrom('notification').where('created_at', '<', cutoff).executeTakeFirst(),
      )
      deleted += Number(result.numDeletedRows)
    } catch (error) {
      console.error(`уведомления проекта ${id} не очищены`, error)
      failures.push(error)
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, `уведомления не очищены в ${failures.length} проектах`)
  }
  return deleted
}
