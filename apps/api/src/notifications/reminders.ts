import { type Database, withProject } from '@alpi/db'
import { can } from '@alpi/shared'
import { type Kysely, sql } from 'kysely'
import { effectivePermissions } from '../roles/access.ts'
import { storedZoneSql } from '../time-zone/zones.ts'
import {
  DEFAULT_MORNING_HOUR,
  DEFAULT_REMINDER_MINUTES,
  MORNING_SEPARATE_MAX,
  type NotificationKind,
} from './notifications.ts'

// Напоминания о задачах (тикет crm-tasks/11): фоновая задача task-reminders раз в минуту
// (apps/api/src/jobs/jobs.ts). По каждому проекту внутри withProject — невыполненные задачи
// не в корзине, со временем начала, у которых начало (дата и время в часовом поясе проекта)
// наступит через `reminder_minutes` ответственного или раньше: ответственному пишется
// `task_reminder` о этом начале, если его ещё нет (уникальность в 0038_notifications).
// Это момент: личный пояс человека его не сдвигает, и смена пояса второго напоминания не даёт.
// Перенос задачи на другое время даёт новое напоминание; отключённому участнику — нет. У задачи без
// даты (тикет crm-tasks/16) нет и времени: напоминания о ней нет, пока дату не поставят.
//
// Окно — [начало − минуты; начало + 1 минута): запуск раз в минуту приходит чуть позже
// начала, и без минуты запаса настройка 0 не напомнила бы никогда (решено без владельца —
// подтвердить; буква тикета — «и ещё не наступило»).
//
// Утреннее напоминание (тикет crm-tasks/18, решение владельца 2026-12-24, 13.0.5) — о задачах, которые
// начинаются сегодня и времени не имеют. Раз в день на человека: первый запуск, который застал его час
// (`morning_hour`), отмечает день в `morning_sent_on` и тем же запросом пишет уведомления. День и час —
// в личном поясе человека, без него — в поясе проекта (тикет crm-build/34); пояс, которого база не
// знает, — тоже пояс проекта: команда одна на проект, и чужая настройка не должна её ронять. День назад
// не идёт: человек сменил пояс на западный, где ещё вчера, — второго напоминания за тот же день нет; на
// восточный, где уже завтра, — приходит за новый день, а закончившийся не догоняется, как и при простое
// сервера.
// Отметка и держит «не больше одного»: второй сервер ждёт строку настройки и видит отмеченный день.
// День отмечается и без задач: задача, которая появилась позже, утреннего напоминания не даёт —
// человек поставил её сам или получил «вам призначили задачу».
// Сервер стоял в этот час — напоминание приходит после запуска, до конца того же дня. Часа нет из-за
// перехода на летнее время — в следующий; повторился осенью — день уже отмечен.

// Уведомления обоих видов вставляются по порядку id задачи: ссылка блокирует её строку, а передача
// сделки (tasks/deal-transfer.ts) блокирует задачи в этом же порядке — иначе они ждали бы друг друга.

/** Сколько после начала задачи напоминание ещё пишется. */
const GRACE = sql`interval '1 minute'`

/**
 * Пишет напоминания во всех проектах, по одному, каждый в своём withProject; возвращает их число.
 * Сбой одного проекта не останавливает остальные; после обхода он пробрасывается.
 */
async function eachProject(
  db: Kysely<Database>,
  write: (trx: Kysely<Database>, projectId: string) => Promise<{ numAffectedRows?: bigint }>,
): Promise<number> {
  const projects = await db.selectFrom('project').select('id').orderBy('id').execute()
  const failures: unknown[] = []
  let written = 0
  for (const { id } of projects) {
    try {
      const result = await withProject(db, id, (trx) => write(trx, id))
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

/** Пишет напоминания о задачах со временем, которым пора на момент `now`; возвращает их число. */
export async function sendTaskReminders(
  db: Kysely<Database>,
  now: Date = new Date(),
): Promise<number> {
  const at = now.toISOString()
  return eachProject(db, (trx, id) =>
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
      order by t.id
      on conflict (task_id, user_id, kind, task_start_at) do nothing
    `.execute(trx),
  )
}

/**
 * Пишет утренние напоминания о задачах дня без времени тем, чей час на момент `now` уже наступил;
 * возвращает число уведомлений. До MORNING_SEPARATE_MAX задач — по уведомлению на задачу, больше —
 * одно со счётчиком. Роль без права «задачи: смотреть» и заблокированный не получают ничего; свои
 * задачи остальным видны при любом охвате (tasks/scope.ts).
 */
export async function sendMorningReminders(
  db: Kysely<Database>,
  now: Date = new Date(),
): Promise<number> {
  const kind = 'task_morning' satisfies NotificationKind
  return eachProject(db, async (trx, id) => {
    const roles = await trx
      .selectFrom('role')
      .select(['id', 'is_admin', 'permissions'])
      .where('project_id', '=', id)
      .execute()
    const reading = roles.filter((role) => can(effectivePermissions(role), 'tasks', 'view'))
    return sql`
      with due as (
        select m.user_id, l.at::date as day
        from project p
        join project_member m on m.project_id = p.id and m.disabled_at is null
          and m.role_id = any(${reading.map((role) => role.id)}::uuid[])
        join "user" u on u.id = m.user_id and not u.banned
        left join notification_setting ns on ns.project_id = p.id and ns.user_id = m.user_id
        left join user_preference up on up.user_id = m.user_id
        cross join lateral (
          select ${now.toISOString()}::timestamptz
            at time zone coalesce(${storedZoneSql(sql.ref('up.time_zone'))}, p.timezone) as at
        ) l
        where p.id = ${id}
          -- Выключено (null) — сравнение не истинно.
          and extract(hour from l.at) >= case when ns.user_id is null
            then ${DEFAULT_MORNING_HOUR}::integer else ns.morning_hour end
          and (ns.morning_sent_on is null or ns.morning_sent_on < l.at::date)
        -- Участников уведомления блокируют ссылкой; порядок — как у lockTarget (members/service.ts),
        -- иначе запуск и правка двух участников ждали бы друг друга.
        order by m.user_id collate "C"
        for key share of m
      ), claimed as (
        insert into notification_setting as s (project_id, user_id, morning_sent_on)
        select ${id}::uuid, user_id, day from due
        on conflict (project_id, user_id) do update set morning_sent_on = excluded.morning_sent_on
          where s.morning_sent_on is null or s.morning_sent_on < excluded.morning_sent_on
        returning s.user_id, s.morning_sent_on as day
      ), today as (
        select t.id, t.owner_id, c.day, count(*) over (partition by t.owner_id)::integer as total
        from claimed c
        join task t on t.project_id = ${id} and t.owner_id = c.user_id and t.start_date = c.day
          and t.start_time is null and t.done_at is null and t.deleted_at is null
      )
      insert into notification (project_id, user_id, kind, task_id, count, task_day)
      select ${id}::uuid, owner_id, ${kind}::text, id, 1, day
      from today where total <= ${MORNING_SEPARATE_MAX}
      union all
      select distinct ${id}::uuid, owner_id, ${kind}::text, null::uuid, total, day
      from today where total > ${MORNING_SEPARATE_MAX}
      order by id
    `.execute(trx)
  })
}
