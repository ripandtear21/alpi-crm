import { Hono } from 'hono'
import type { PermissionsEnv } from '../middleware/permissions.ts'
import type { NotificationKind, ReminderMinutes } from './notifications.ts'

// Колокольчик (тикет crm-tasks/11): `/v1/notifications` (снаружи — /api/v1/notifications).
//
// - GET / ?cursor=&limit= — свои уведомления, новые сверху, курсор (created_at, id);
// - GET /unread-count — число своих непрочитанных: колокольчик перечитывает его раз в 30 с;
// - POST /read { ids? } — отметить прочитанными свои: `ids` — эти, без `ids` — все; чужие и
//   несуществующие id молча пропускаются — ответ не выдаёт, есть ли такое уведомление;
// - GET /settings, PUT /settings { reminderMinutes } — за сколько минут напоминать.
// - Каждый запрос — с условием `user_id = текущий` (кроме RLS проекта): участник видит и
//   отмечает только свои уведомления. Задача уведомления показывается, только если она не в
//   корзине и в охвате чтения задач пользователя (tasks/scope.ts), иначе `task: null`.
// - Только по сессии: маршрутов с отметкой apiKeyRoute здесь нет, ключ API получает 403
//   API_KEY_NOT_ALLOWED (middleware/api-key.ts).

/** Коды отказов API уведомлений. */
export type NotificationsErrorCode =
  /** Тело или строка запроса не той формы: `details.path` — какое поле. */
  'INVALID_NOTIFICATION'

/** Задача уведомления — то, что нужно строке колокольчика. */
export interface NotificationTask {
  id: string
  subject: string
  startDate: string
  /** HH:MM; null — задача на день. */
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
  /** Больше 1 — «вам передали N задач» (тогда `task` — null). */
  count: number
  /** null — задачи нет (массовая передача), она в корзине или вне охвата чтения. */
  task: NotificationTask | null
  /** Начало задачи, о котором напомнили (ISO); у «призначили» — null. */
  taskStartAt: string | null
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
}

/** Маршруты колокольчика: `/v1/notifications`, только по сессии. */
export function notificationsRoutes() {
  const app = new Hono<PermissionsEnv>()
  const notImplemented = () => {
    throw new Error('notificationsRoutes: не реализовано (тикет crm-tasks/11)')
  }
  app.get('/', notImplemented)
  app.get('/unread-count', notImplemented)
  app.post('/read', notImplemented)
  app.get('/settings', notImplemented)
  app.put('/settings', notImplemented)
  return app
}
