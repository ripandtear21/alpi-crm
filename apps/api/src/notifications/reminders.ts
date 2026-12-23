import { type Database, withProject } from '@alpi/db'
import { type Kysely, sql } from 'kysely'
import { DEFAULT_REMINDER_MINUTES, type NotificationKind } from './notifications.ts'

// Напоминания о задачах (тикет crm-tasks/11): фоновая задача task-reminders раз в минуту
// (apps/api/src/jobs/jobs.ts). По каждому проекту внутри withProject — невыполненные задачи
// не в корзине, со временем начала, у которых начало (дата и время в часовом поясе проекта)
// наступит через `reminder_minutes` ответственного или раньше: ответственному пишется
// `task_reminder` о этом начале, если его ещё нет (уникальность в 0038_notifications).
// Перенос задачи на другое время даёт новое напоминание; отключённому участнику — нет. У задачи без
// даты (тикет crm-tasks/16) нет и времени: напоминания о ней нет, пока дату не поставят.
//
// Окно — [начало − минуты; начало + 1 минута): запуск раз в минуту приходит чуть позже
// начала, и без минуты запаса настройка 0 не напомнила бы никогда (решено без владельца —
// подтвердить; буква тикета — «и ещё не наступило»).

/** Сколько после начала задачи напоминание ещё пишется. */
const GRACE = sql`interval '1 minute'`

/**
 * Пишет напоминания, которым пора на момент `now`, во всех проектах; возвращает их число.
 * Сбой одного проекта не останавливает остальные; после обхода он пробрасывается.
 */
export async function sendTaskReminders(
  db: Kysely<Database>,
  now: Date = new Date(),
): Promise<number> {
  const at = now.toISOString()
  const projects = await db.selectFrom('project').select('id').orderBy('id').execute()
  const failures: unknown[] = []
  let written = 0
  for (const { id } of projects) {
    try {
      const result = await withProject(db, id, (trx) =>
        sql`
          insert into notification (project_id, user_id, kind, task_id, task_start_at)
          select t.project_id, t.owner_id, ${'task_reminder' satisfies NotificationKind}, t.id,
            s.start_at
          from task t
          join project p on p.id = t.project_id
          join project_member m on m.project_id = t.project_id and m.user_id = t.owner_id
            and m.disabled_at is null
          left join notification_setting ns on ns.project_id = t.project_id
            and ns.user_id = t.owner_id
          cross join lateral (
            select (t.start_date + t.start_time) at time zone p.timezone as start_at
          ) s
          where t.project_id = ${id}
            and t.done_at is null
            and t.deleted_at is null
            and t.start_time is not null
            -- Сужение по дате (окно — не больше часа): день начала — вчера, сегодня или завтра.
            and t.start_date between (${at}::timestamptz at time zone p.timezone)::date - 1
              and (${at}::timestamptz at time zone p.timezone)::date + 1
            and s.start_at - make_interval(mins => coalesce(
              ns.reminder_minutes, ${DEFAULT_REMINDER_MINUTES})) <= ${at}::timestamptz
            and s.start_at > ${at}::timestamptz - ${GRACE}
          on conflict (task_id, user_id, kind, task_start_at) do nothing
        `.execute(trx),
      )
      written += Number(result.numAffectedRows ?? 0)
    } catch (error) {
      console.error(`напоминания о задачах проекта ${id} не записаны`, error)
      failures.push(error)
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, `напоминания не записаны в ${failures.length} проектах`)
  }
  return written
}
