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
// - «Повторная заявка» (тикет crm-intake/17) — ответственному открытой сделки, в которую легла новая
//   заявка (intake/process.ts), той же транзакцией; заявка создала новую сделку — ответственным
//   остальных открытых сделок клиента, по одному (тикет crm-intake/18). Ничего из заявки и сделки в
//   строке нет: что показать получателю, решает чтение (routes.ts).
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

/** Пишет уведомление участнику `recipientId`; отключённому в проекте — ничего. */
async function notifyActiveMember(
  db: Kysely<Database>,
  notice: {
    projectId: string
    recipientId: string
    kind: NotificationKind
    registrationId?: string
    openDealId?: string
    actorId?: string
  },
): Promise<void> {
  await db
    .insertInto('notification')
    .columns(['project_id', 'user_id', 'kind', 'registration_id', 'open_deal_id', 'actor_user_id'])
    .expression((eb) =>
      eb
        .selectFrom('project_member')
        .select((s) => [
          'project_id',
          'user_id',
          s.val(notice.kind).as('kind'),
          sql<string | null>`${notice.registrationId ?? null}::uuid`.as('registration_id'),
          sql<string | null>`${notice.openDealId ?? null}::uuid`.as('open_deal_id'),
          s.val(notice.actorId ?? null).as('actor_user_id'),
        ])
        .where('project_id', '=', notice.projectId)
        .where('user_id', '=', notice.recipientId)
        .where('disabled_at', 'is', null),
    )
    .execute()
}

/**
 * Пишет «повторная заявка» о регистрации `registrationId` ответственному `recipientId`. `openDealId` —
 * его открытая сделка, если заявка легла не в неё, а создала новую.
 */
export const notifyRepeatRegistration = (
  db: Kysely<Database>,
  input: { projectId: string; recipientId: string; registrationId: string; openDealId?: string },
) => notifyActiveMember(db, { ...input, kind: 'repeat_registration' })

/** Пишет «ваш вхід скинуто» участнику `recipientId`. */
export const notifySignInReset = (
  db: Kysely<Database>,
  input: { projectId: string; recipientId: string; actorId: string },
) => notifyActiveMember(db, { ...input, kind: 'sign_in_reset' })
