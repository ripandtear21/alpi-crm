import type { Database } from '@alpi/db'
import type { Kysely } from 'kysely'

// Напоминания о задачах (тикет crm-tasks/11): фоновая задача task-reminders раз в минуту
// (apps/api/src/jobs/jobs.ts). По каждому проекту внутри withProject — невыполненные задачи
// не в корзине, со временем начала, у которых начало (дата и время в часовом поясе проекта)
// наступит через `reminder_minutes` ответственного или раньше: ответственному пишется
// `task_reminder` о этом начале, если его ещё нет (уникальность в 0038_notifications).
// Перенос задачи на другое время даёт новое напоминание; отключённому участнику — нет.

/**
 * Пишет напоминания, которым пора на момент `now`, во всех проектах; возвращает их число.
 * Сбой одного проекта не останавливает остальные; после обхода он пробрасывается.
 */
export async function sendTaskReminders(
  _db: Kysely<Database>,
  _now: Date = new Date(),
): Promise<number> {
  throw new Error('sendTaskReminders: не реализовано (тикет crm-tasks/11)')
}
