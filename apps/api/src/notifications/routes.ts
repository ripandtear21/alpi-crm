import { can, PAGE_LIMIT_DEFAULT, PAGE_LIMIT_MAX, type PipelineAccess } from '@alpi/shared'
import { Hono } from 'hono'
import { sql } from 'kysely'
import { type Ctx, fail, type Outcome, ok, readBody, refuse, UUID } from '../contacts/http.ts'
import {
  type DealColumns,
  dealColumns,
  dealInClosedPipeline,
  dealInScope,
  pipelineInAccess,
} from '../deals/scope.ts'
import { validCursorValue } from '../filters/page.ts'
import { type PermissionsEnv, requestAccess, requestPipelines } from '../middleware/permissions.ts'
import { requestViewer } from '../roles/scope.ts'
import { taskReadPredicate } from '../tasks/scope.ts'
import {
  DEFAULT_MORNING_HOUR,
  DEFAULT_REMINDER_MINUTES,
  type NotificationKind,
  REMINDER_MINUTES,
  type ReminderMinutes,
} from './notifications.ts'

// Колокольчик (тикет crm-tasks/11): `/v1/notifications` (снаружи — /api/v1/notifications).
//
// - GET / ?cursor=&limit= — свои уведомления, новые сверху, курсор (created_at, id);
// - GET /unread-count — число своих непрочитанных: колокольчик перечитывает его раз в 30 с;
// - POST /read { ids? } — отметить прочитанными свои: `ids` — эти, без `ids` — все; чужие и
//   несуществующие id молча пропускаются — ответ не выдаёт, есть ли такое уведомление;
// - GET /settings, PUT /settings { reminderMinutes?, morningHour? } — за сколько минут напоминать и в
//   котором часу — о задачах дня без времени (0–23, null — не напоминать; тикет crm-tasks/18). Чего нет
//   в теле, то не меняется.
// - Каждый запрос — с условием `user_id = текущий` (кроме RLS проекта): участник видит и
//   отмечает только свои уведомления. Задача уведомления показывается, только если она не в
//   корзине и в охвате чтения задач пользователя (tasks/scope.ts), иначе `task: null`. Так же сделка
//   и форма «повторной заявки» (тикет crm-intake/17): нужны право «сделки: смотреть», охват чтения и
//   живая сделка, иначе `deal: null` и `form: null`. Заявка создала новую сделку, а получатель её не
//   видит — `deal` ведёт на его открытую сделку, без формы и всего другого о новой (тикет
//   crm-intake/18). Так же, когда заявка легла в сделку другого ответственного (тикет crm-build/41).
//   Имени, телефона и email в ответе нет.
// - Только по сессии: маршрутов с отметкой apiKeyRoute здесь нет, ключ API получает 403
//   API_KEY_NOT_ALLOWED (middleware/api-key.ts).

/** Коды отказов API уведомлений. */
export type NotificationsErrorCode =
  /** Тело или строка запроса не той формы: `details.path` — какое поле. */
  | 'INVALID_NOTIFICATION'
  /** Участие пропало в этой же транзакции. */
  | 'PERMISSION_DENIED'

/** Задача уведомления — то, что нужно строке колокольчика. */
export interface NotificationTask {
  id: string
  subject: string
  /** null — задача без даты. */
  startDate: string | null
  /** HH:MM; null — задача на день или без даты. */
  startTime: string | null
}

/** Кто передал задачу. */
export interface NotificationActor {
  type: 'user' | 'api_key'
  id: string
  name: string
}

/** Уведомление в ответах API. */
export interface NotificationView {
  id: string
  kind: NotificationKind
  /** Больше 1 — «вам передали N задач» или «на сегодня N задач» (тогда `task` — null). */
  count: number
  /**
   * Сделка повторной заявки; она удалена или вне охвата чтения — открытая сделка получателя, если
   * заявка создала новую. Заявка легла в сделку другого ответственного — всегда своя. null — другой
   * вид, или не видна ни одна.
   */
  deal: { id: string; title: string } | null
  /** Форма повторной заявки; null — не прислана или сделка не видна. */
  form: string | null
  /** null — задачи нет (массовая передача), она в корзине или вне охвата чтения. */
  task: NotificationTask | null
  /** Начало задачи, о котором напомнили (ISO); у «призначили» — null. */
  taskStartAt: string | null
  /** День утреннего напоминания (YYYY-MM-DD); у остальных — null. */
  taskDay: string | null
  /** Автор «призначили»; у напоминания — null. */
  actor: NotificationActor | null
  createdAt: string
  readAt: string | null
}

export interface NotificationsPage {
  data: NotificationView[]
  next_cursor: string | null
}

export interface UnreadCount {
  count: number
}

export interface MarkReadResult {
  /** Сколько своих уведомлений стало прочитанными. */
  updated: number
}

export interface NotificationSettings {
  reminderMinutes: ReminderMinutes
  /** Час утреннего напоминания о задачах без времени, 0–23; null — выключено. */
  morningHour: number | null
}

type Result<T> = Outcome<T, NotificationsErrorCode>

const invalid = (path: string) => refuse(400, 'INVALID_NOTIFICATION', { path })

/** Сколько id можно отметить одним запросом. */
const MAX_READ_IDS = 500

/** Курсор — (created_at с микросекундами, id) последней строки страницы. */
interface Cursor {
  at: string
  id: string
}

const CURSOR_AT_SQL = sql<string>`to_char(n.created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`

const encodeCursor = (cursor: Cursor) =>
  Buffer.from(`${cursor.at}|${cursor.id}`).toString('base64url')

function decodeCursor(value: string): Cursor | null {
  const [at = '', id = ''] = Buffer.from(value, 'base64url').toString().split('|')
  return validCursorValue('timestamptz', at) && UUID.test(id) ? { at, id } : null
}

/**
 * Получатель — пользователь сессии. Ключ API сюда не доходит (403 API_KEY_NOT_ALLOWED в
 * middleware/api-key.ts); если дошёл бы — ошибка, а не чужие уведомления.
 */
function recipientOf(c: Ctx): string {
  const actor = c.get('actor')
  if (actor.type !== 'user') throw new Error('уведомления — только по сессии пользователя')
  return actor.userId
}

/** Строка уведомления с задачей (если видна) и автором. */
interface Row {
  id: string
  kind: NotificationKind
  count: number
  task_start_at: Date | null
  task_day: string | null
  created_at: Date
  read_at: Date | null
  cursor_at: string
  task_id: string | null
  task_subject: string | null
  task_start_date: string | null
  task_start_time: string | null
  deal_id: string | null
  deal_title: string | null
  form: string | null
  actor_user_id: string | null
  actor_user_name: string | null
  actor_api_key_id: string | null
  actor_api_key_name: string | null
}

const isoOrNull = (value: Date | null) => (value === null ? null : new Date(value).toISOString())

function view(row: Row): NotificationView {
  return {
    id: row.id,
    kind: row.kind,
    count: row.count,
    deal: row.deal_id === null ? null : { id: row.deal_id, title: row.deal_title ?? '' },
    form: row.form,
    task:
      row.task_id !== null && row.task_subject !== null
        ? {
            id: row.task_id,
            subject: row.task_subject,
            startDate: row.task_start_date,
            startTime: row.task_start_time,
          }
        : null,
    taskStartAt: isoOrNull(row.task_start_at),
    taskDay: row.task_day,
    actor:
      row.actor_user_id !== null
        ? { type: 'user', id: row.actor_user_id, name: row.actor_user_name ?? '' }
        : row.actor_api_key_id !== null
          ? { type: 'api_key', id: row.actor_api_key_id, name: row.actor_api_key_name ?? '' }
          : null,
    createdAt: new Date(row.created_at).toISOString(),
    readAt: isoOrNull(row.read_at),
  }
}

/** Параметры страницы: ?cursor=&limit= */
function pageQuery(c: Ctx): Result<{ cursor: Cursor | null; limit: number }> {
  const rawCursor = c.req.query('cursor')
  const cursor = rawCursor ? decodeCursor(rawCursor) : null
  if (rawCursor && !cursor) return invalid('cursor')
  const rawLimit = c.req.query('limit')
  const limit = rawLimit === undefined ? PAGE_LIMIT_DEFAULT : Number(rawLimit)
  if (!Number.isInteger(limit) || limit < 1 || limit > PAGE_LIMIT_MAX) return invalid('limit')
  return ok({ cursor, limit })
}

/** Открытая сделка получателя сейчас: её могли слить — тогда та, в которую слили, по цепочке. */
const openDealNow = (alias: 'n' | 'notification') => sql`(
  with recursive chain(id, next) as (
    select x.id, x.merged_into_id from deal x where x.id = ${sql.ref(`${alias}.open_deal_id`)}
    union
    select x.id, x.merged_into_id from deal x join chain on x.id = chain.next
  )
  select chain.id from chain where chain.next is null
)`

/**
 * Заявка легла в прежнюю открытую сделку другого ответственного, а получателю говорят о его собственной
 * (тикет crm-build/41): уведомление — только о ней. Сделку, которую завела заявка, отличает время: у них
 * оно одно, `now()` их общей транзакции. Слияние переносит заявку в оставшуюся, поэтому заведённая ею
 * сделка ищется и среди слитых; осталась своя сделка получателя — она не чужая.
 */
const landedInOther = (alias: 'n' | 'notification') => sql<boolean>`(
  ${sql.ref(`${alias}.open_deal_id`)} is not null and exists (
    select 1 from registration lr
    where lr.id = ${sql.ref(`${alias}.registration_id`)} and lr.deal_id is not null
      and lr.deal_id is distinct from ${openDealNow(alias)}
      and not exists (
        with recursive part(id, created_at) as (
          select x.id, x.created_at from deal x where x.id = lr.deal_id
          union
          select x.id, x.created_at from deal x
          join part on x.project_id = lr.project_id and x.merged_into_id = part.id
        )
        select 1 from part where part.created_at = lr.created_at
      )
  )
)`

/**
 * Уведомление не о сделке воронки, закрытой роли: иначе список и число непрочитанных говорили бы о
 * сделке, которой человек не видит (тикет crm-build/33). Открыли воронку — уведомления вернулись.
 * Новая сделка — в закрытой, но у получателя есть своя открытая, и её воронка открыта, — уведомление
 * остаётся и ведёт в неё (тикет crm-intake/18). Заявка легла в чужую сделку — решает только своя.
 */
const aboutOpenDeal = (alias: 'n' | 'notification', access: PipelineAccess) =>
  access === 'all'
    ? sql<boolean>`true`
    : sql<boolean>`(
        not (${landedInOther(alias)} or ${dealInClosedPipeline(
          sql`(select r.deal_id from registration r where r.id = ${sql.ref(`${alias}.registration_id`)})`,
          access,
        )})
        or exists (
          select 1 from deal own where own.id = ${openDealNow(alias)} and own.deleted_at is null
            and ${pipelineInAccess(sql.ref('own.pipeline_id'), access)}
        )
      )`

/** Свои уведомления, новые сверху. Задача и сделка — только не в корзине и в охвате чтения. */
async function listNotifications(c: Ctx): Promise<Result<NotificationsPage>> {
  const page = pageQuery(c)
  if (!page.ok) return page
  const { cursor, limit } = page.value
  const db = c.get('db')
  const access = await requestAccess(c)
  if (!access) return refuse(403, 'PERMISSION_DENIED')
  const { permissions } = access
  const viewer = await requestViewer(db, c.get('actor'), permissions.pipelines)
  const scope = { permissions, viewer }
  const visible = (deal: DealColumns) =>
    can(permissions, 'deals', 'view')
      ? dealInScope(deal, permissions.scopes.deals.read, viewer)
      : sql`false`
  const { rows } = await sql<Row>`
    select n.id, n.kind, n.count, n.task_start_at, n.created_at, n.read_at,
      to_char(n.task_day, 'YYYY-MM-DD') as task_day,
      ${CURSOR_AT_SQL} as cursor_at,
      t.id as task_id, t.subject as task_subject,
      to_char(t.start_date, 'YYYY-MM-DD') as task_start_date,
      to_char(t.start_time, 'HH24:MI') as task_start_time,
      coalesce(d.id, o.id) as deal_id, coalesce(d.title, o.title) as deal_title,
      case when d.id is not null then r.form end as form,
      n.actor_user_id, u.name as actor_user_name,
      n.actor_api_key_id, k.name as actor_api_key_name
    from notification n
    left join task t on t.project_id = n.project_id and t.id = n.task_id
      and t.deleted_at is null
      and ${taskReadPredicate(scope, sql.ref('t.owner_id'))}
    left join registration r on r.project_id = n.project_id and r.id = n.registration_id
    left join deal d on d.project_id = n.project_id and d.id = r.deal_id
      and d.deleted_at is null and d.merged_into_id is null
      and not ${landedInOther('n')}
      and ${visible(dealColumns('d'))}
    left join deal o on n.open_deal_id is not null and d.id is null
      and o.project_id = n.project_id and o.id = ${openDealNow('n')} and o.deleted_at is null
      and ${visible({ owner: sql.ref('o.owner_id'), pipeline: sql.ref('o.pipeline_id') })}
    left join "user" u on u.id = n.actor_user_id
    left join api_key k on k.project_id = n.project_id and k.id = n.actor_api_key_id
    where n.project_id = ${c.get('projectId')}
      and n.user_id = ${recipientOf(c)}
      and ${aboutOpenDeal('n', permissions.pipelines)}
      and (${cursor === null}
        or (n.created_at, n.id) < (${cursor?.at ?? null}::timestamptz, ${cursor?.id ?? null}::uuid))
    order by n.created_at desc, n.id desc
    limit ${limit + 1}
  `.execute(db)
  const shown = rows.slice(0, limit)
  const last = shown.at(-1)
  return ok({
    data: shown.map(view),
    next_cursor:
      rows.length > limit && last ? encodeCursor({ at: last.cursor_at, id: last.id }) : null,
  })
}

async function unreadCount(c: Ctx): Promise<UnreadCount> {
  const pipelines = await requestPipelines(c)
  const row = await c
    .get('db')
    .selectFrom('notification')
    .select((eb) => eb.fn.countAll<string>().as('n'))
    .where('project_id', '=', c.get('projectId'))
    .where('user_id', '=', recipientOf(c))
    .where('read_at', 'is', null)
    .where(aboutOpenDeal('notification', pipelines))
    .executeTakeFirstOrThrow()
  return { count: Number(row.n) }
}

/**
 * `{ ids }` — эти свои, `{}` — все свои непрочитанные. Чужие и несуществующие id пропускаются, и
 * уведомления о сделке закрытой воронки тоже: `updated` о них не говорит, и откроют воронку — они
 * останутся непрочитанными (тикет crm-build/33).
 */
async function markRead(c: Ctx): Promise<Result<MarkReadResult>> {
  const body = await readBody(c)
  if (!body) return invalid('ids')
  const ids = body.ids
  if (
    ids !== undefined &&
    (!Array.isArray(ids) ||
      ids.length === 0 ||
      ids.length > MAX_READ_IDS ||
      !ids.every((id) => typeof id === 'string' && UUID.test(id)))
  ) {
    return invalid('ids')
  }
  const pipelines = await requestPipelines(c)
  let query = c
    .get('db')
    .updateTable('notification')
    .set({ read_at: sql`now()` })
    .where('project_id', '=', c.get('projectId'))
    .where('user_id', '=', recipientOf(c))
    .where('read_at', 'is', null)
    .where(aboutOpenDeal('notification', pipelines))
  if (ids !== undefined) query = query.where('id', 'in', ids as string[])
  const result = await query.executeTakeFirst()
  return ok({ updated: Number(result.numUpdatedRows) })
}

/** Строка настройки → ответ; строки нет — умолчания. */
const settingsView = (
  row: { reminder_minutes: number; morning_hour: number | null } | undefined,
): NotificationSettings => ({
  reminderMinutes: (row?.reminder_minutes ?? DEFAULT_REMINDER_MINUTES) as ReminderMinutes,
  morningHour: row === undefined ? DEFAULT_MORNING_HOUR : row.morning_hour,
})

async function readSettings(c: Ctx): Promise<NotificationSettings> {
  const row = await c
    .get('db')
    .selectFrom('notification_setting')
    .select(['reminder_minutes', 'morning_hour'])
    .where('project_id', '=', c.get('projectId'))
    .where('user_id', '=', recipientOf(c))
    .executeTakeFirst()
  return settingsView(row)
}

const isHour = (value: unknown): value is number =>
  Number.isInteger(value) && Number(value) >= 0 && Number(value) <= 23

async function saveSettings(c: Ctx): Promise<Result<NotificationSettings>> {
  const { reminderMinutes: minutes, morningHour: hour } = (await readBody(c)) ?? {}
  if (hour !== undefined && hour !== null && !isHour(hour)) return invalid('morningHour')
  // Пустое тело — отказ о прежнем поле, как до morningHour.
  if (minutes === undefined ? hour === undefined : !REMINDER_MINUTES.includes(minutes as never)) {
    return invalid('reminderMinutes')
  }
  const change = {
    ...(minutes === undefined ? {} : { reminder_minutes: minutes as ReminderMinutes }),
    ...(hour === undefined ? {} : { morning_hour: hour }),
  }
  const row = await c
    .get('db')
    .insertInto('notification_setting')
    .values({ project_id: c.get('projectId'), user_id: recipientOf(c), ...change })
    .onConflict((oc) =>
      oc.columns(['project_id', 'user_id']).doUpdateSet({ ...change, updated_at: sql`now()` }),
    )
    .returning(['reminder_minutes', 'morning_hour'])
    .executeTakeFirstOrThrow()
  return ok(settingsView(row))
}

const respond = <T>(c: Ctx, outcome: Result<T>) =>
  outcome.ok ? c.json(outcome.value as object) : fail(c, outcome)

/** Маршруты колокольчика: `/v1/notifications`, только по сессии. */
export function notificationsRoutes() {
  return new Hono<PermissionsEnv>()
    .get('/', async (c) => respond(c, await listNotifications(c)))
    .get('/unread-count', async (c) => c.json(await unreadCount(c)))
    .post('/read', async (c) => respond(c, await markRead(c)))
    .get('/settings', async (c) => c.json(await readSettings(c)))
    .put('/settings', async (c) => respond(c, await saveSettings(c)))
}
