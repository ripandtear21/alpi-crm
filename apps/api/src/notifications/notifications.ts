import type { Database } from '@alpi/db'
import { type Kysely, sql } from 'kysely'

// Уведомления колокольчика (тикет crm-tasks/11; .scratch/crm-tasks/spec.md, «Решено без
// владельца — подтвердить», «Напоминание»): виды, минуты напоминания и запись «вам призначили
// задачу». Таблицы — migrations/0038_notifications.ts.
//
// - Получатель — всегда один пользователь проекта; «только свои строки» держит условие
//   `user_id = текущий` в каждом запросе (routes.ts), RLS отделяет только проекты.
// - «Вам призначили задачу» пишет notifyTaskAssignment в той же транзакции, что меняет
//   ответственного: создание и изменение задачи (tasks/tasks.ts) и массовая передача (тикет 09)
//   — одним уведомлением «вам передали N задач». Себе — никогда. Задачи, которые перешли вместе со
//   сделкой (тикет crm-pipedrive-look/85), — так же: одно на передачу сделки и одно на массовую
//   операцию (tasks/deal-transfer.ts).
// - «Повторная заявка» (тикеты crm-intake/17, 18 и crm-build/41) — ответственным всех открытых сделок
//   клиента, каждому одна, той же транзакцией, что заявка (intake/process.ts), легла она в открытую
//   сделку или создала новую. Ничего из заявки и сделки в строке нет: что показать получателю, решает
//   чтение (routes.ts).
// - «Ваш вхід скинуто» (тикет crm-build/31) — тому, чей вход сбросили (members/service.ts), той же
//   транзакцией: кто сбросил. Временного пароля в нём нет.
// - «Задача на сьогодні» и «На сьогодні N задач» (тикет crm-tasks/18) — утром ответственному о его
//   задачах этого дня без времени (reminders.ts).
// - Напоминания пишет фоновая задача task-reminders (reminders.ts), очистку старше 30 дней —
//   notification-purge (purge.ts); обе ставит apps/api/src/jobs/jobs.ts.

/** Виды уведомлений; тот же список — проверка notification_kind_values (0038, 0083–0085). */
export const NOTIFICATION_KINDS = [
  'task_reminder',
  'task_assigned',
  'repeat_registration',
  'sign_in_reset',
  'task_morning',
] as const
export type NotificationKind = (typeof NOTIFICATION_KINDS)[number]

/** За сколько минут до начала задачи напоминать; тот же список — проверка в 0038. */
export const REMINDER_MINUTES = [0, 5, 10, 15, 30, 60] as const
export type ReminderMinutes = (typeof REMINDER_MINUTES)[number]

/** Минуты напоминания, пока пользователь их не менял (строки notification_setting нет). */
export const DEFAULT_REMINDER_MINUTES: ReminderMinutes = 15

/**
 * Час утреннего напоминания о задачах без времени, пока пользователь его не менял; то же умолчание —
 * у столбца notification_setting.morning_hour (0085).
 */
export const DEFAULT_MORNING_HOUR = 9

/** До скольких задач утром — отдельные уведомления; больше — одно на все. */
export const MORNING_SEPARATE_MAX = 5

/** Сколько дней хранятся уведомления. */
export const NOTIFICATION_RETENTION_DAYS = 30

/** Передача задач получателю: кому, какие и кто передал. */
export interface TaskAssignment {
  projectId: string
  /** Новый ответственный — получатель уведомления. */
  recipientId: string
  /**
   * Переданные задачи: одна — уведомление со ссылкой на неё; больше одной — одно уведомление
   * «вам передали N задач» без ссылки; пусто — ничего.
   */
  taskIds: readonly string[]
  /** Кто передал: пользователь… */
  actorId: string | null
  /** …или ключ API (ровно одно из двух). */
  actorApiKeyId: string | null
}

/**
 * Пишет «вам призначили задачу» (`task_assigned`) получателю `recipientId` той же транзакцией
 * проекта `db`. Ничего не пишет, если задач нет или получатель — сам автор (себе не
 * уведомляем).
 */
export async function notifyTaskAssignment(
  db: Kysely<Database>,
  assignment: TaskAssignment,
): Promise<void> {
  const taskIds = [...new Set(assignment.taskIds)]
  const [first] = taskIds
  if (first === undefined || assignment.recipientId === assignment.actorId) return
  await db
    .insertInto('notification')
    .values({
      project_id: assignment.projectId,
      user_id: assignment.recipientId,
      kind: 'task_assigned' satisfies NotificationKind,
      task_id: taskIds.length === 1 ? first : null,
      count: taskIds.length,
      actor_user_id: assignment.actorId,
      actor_api_key_id: assignment.actorApiKeyId,
    })
    .execute()
}

/** Кому сказать о повторной заявке: ответственный и его открытая сделка; null — заявка легла в неё. */
export interface RepeatNotice {
  ownerId: string
  openDealId: string | null
}

/**
 * Пишет «повторная заявка» о регистрации `registrationId` каждому из `notices` — одним запросом, сколько
 * бы их ни было; отключённому в проекте — ничего.
 */
export async function notifyRepeatRegistration(
  db: Kysely<Database>,
  projectId: string,
  registrationId: string,
  notices: readonly RepeatNotice[],
): Promise<void> {
  if (notices.length === 0) return
  await sql`
    insert into notification (project_id, user_id, kind, registration_id, open_deal_id)
    select m.project_id, m.user_id, ${'repeat_registration' satisfies NotificationKind},
      ${registrationId}::uuid, v.deal
    from project_member m
    join unnest(
      ${notices.map(({ ownerId }) => ownerId)}::text[],
      ${notices.map(({ openDealId }) => openDealId)}::uuid[]
    ) as v(owner, deal) on v.owner = m.user_id
    where m.project_id = ${projectId} and m.disabled_at is null
  `.execute(db)
}

/** Пишет «ваш вхід скинуто» участнику `recipientId`; отключённому в проекте — ничего. */
export async function notifySignInReset(
  db: Kysely<Database>,
  notice: { projectId: string; recipientId: string; actorId: string },
): Promise<void> {
  await db
    .insertInto('notification')
    .columns(['project_id', 'user_id', 'kind', 'actor_user_id'])
    .expression((eb) =>
      eb
        .selectFrom('project_member')
        .select((s) => [
          'project_id',
          'user_id',
          s.val('sign_in_reset' satisfies NotificationKind).as('kind'),
          s.val(notice.actorId).as('actor_user_id'),
        ])
        .where('project_id', '=', notice.projectId)
        .where('user_id', '=', notice.recipientId)
        .where('disabled_at', 'is', null),
    )
    .execute()
}
