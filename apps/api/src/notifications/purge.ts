import type { Database } from '@alpi/db'
import type { Kysely } from 'kysely'

// Очистка колокольчика (тикет crm-tasks/11): ежедневно уведомления старше 30 дней
// (NOTIFICATION_RETENTION_DAYS) удаляются — прочитанные и нет. Проекты — по одному, каждый в
// своём withProject, как webhook-purge (apps/api/src/jobs/webhook-purge.ts).

/** Удаляет уведомления старше 30 дней от `now` во всех проектах; возвращает их число. */
export async function purgeNotifications(
  _db: Kysely<Database>,
  _now: Date = new Date(),
): Promise<number> {
  throw new Error('purgeNotifications: не реализовано (тикет crm-tasks/11)')
}
