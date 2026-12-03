import { createContext, type ReactNode, use } from 'react'
import { useTranslation } from 'react-i18next'
import { projectHeaders } from '../components/project-switcher/projects-api.ts'

// Колокольчик в шапке (тикет crm-tasks/11): число непрочитанных (перечитывается раз в 30 с),
// выпадающий список своих уведомлений — текст, задача (клик открывает окно задачи TaskDialog),
// время; «Позначити все прочитаним»; выбор «Нагадувати за: 0 / 5 / 10 / 15 / 30 / 60 хв» прямо в
// списке — отдельной страницы личных настроек нет. Запросы — `/api/v1/notifications`
// (apps/api/src/notifications/routes.ts), по сессии, в контексте текущего проекта.
//
// Клиент — из контекста, как клиент задач (task-form/tasks-api-context.tsx): по умолчанию
// настоящий, тесты подставляют свой провайдером.

/** Виды уведомлений — NotificationKind в apps/api/src/notifications/notifications.ts. */
export type NotificationKind = 'task_reminder' | 'task_assigned'

/** За сколько минут напоминать — REMINDER_MINUTES там же. */
export const REMINDER_MINUTES = [0, 5, 10, 15, 30, 60] as const
export type ReminderMinutes = (typeof REMINDER_MINUTES)[number]

/** Как часто перечитывать число непрочитанных, мс. */
export const UNREAD_REFRESH_MS = 30_000

/** Уведомление — NotificationView в apps/api/src/notifications/routes.ts. */
export interface NotificationItem {
  id: string
  kind: NotificationKind
  /** Больше 1 — «вам передали N задач». */
  count: number
  /** null — задачи нет, она в корзине или не видна пользователю. */
  task: { id: string; subject: string; startDate: string; startTime: string | null } | null
  taskStartAt: string | null
  actor: { type: 'user' | 'api_key'; id: string; name: string } | null
  createdAt: string
  readAt: string | null
}

export interface NotificationsPage {
  data: NotificationItem[]
  next_cursor: string | null
}

export interface NotificationsApi {
  list(projectId: string, cursor?: string | null): Promise<NotificationsPage>
  unreadCount(projectId: string): Promise<number>
  /** Отметить прочитанными: `ids` — эти, без них — все свои. */
  markRead(projectId: string, ids?: readonly string[]): Promise<void>
  reminderMinutes(projectId: string): Promise<ReminderMinutes>
  /** `PUT /v1/notifications/settings`. */
  saveReminderMinutes(projectId: string, minutes: ReminderMinutes): Promise<ReminderMinutes>
}

export class NotificationsApiError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code: string) {
    super(`API уведомлений ответил ${status} ${code}`)
    this.name = 'NotificationsApiError'
    this.status = status
    this.code = code
  }
}

export function createNotificationsApi(
  fetchImpl: typeof fetch = (...args) => fetch(...args),
): NotificationsApi {
  async function send<T>(projectId: string, method: string, path: string, body?: unknown) {
    // projectHeaders возвращает Headers: разворот `...` потерял бы X-Project-Id.
    const headers = projectHeaders(projectId)
    if (body !== undefined) headers.set('content-type', 'application/json')
    const res = await fetchImpl(`/api/v1/notifications${path}`, {
      method,
      headers,
      credentials: 'same-origin',
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const payload = (await res.json().catch(() => null)) as unknown
    if (!res.ok) {
      const code = (payload as { code?: unknown } | null)?.code
      throw new NotificationsApiError(res.status, typeof code === 'string' ? code : '')
    }
    return payload as T
  }

  return {
    list(projectId, cursor) {
      return send(projectId, 'GET', cursor ? `?cursor=${encodeURIComponent(cursor)}` : '')
    },
    async unreadCount(projectId) {
      return (await send<{ count: number }>(projectId, 'GET', '/unread-count')).count
    },
    async markRead(projectId, ids) {
      await send(projectId, 'POST', '/read', ids === undefined ? {} : { ids })
    },
    async reminderMinutes(projectId) {
      const settings = await send<{ reminderMinutes: ReminderMinutes }>(
        projectId,
        'GET',
        '/settings',
      )
      return settings.reminderMinutes
    },
    async saveReminderMinutes(projectId, minutes) {
      const settings = await send<{ reminderMinutes: ReminderMinutes }>(
        projectId,
        'PUT',
        '/settings',
        { reminderMinutes: minutes },
      )
      return settings.reminderMinutes
    },
  }
}

const NotificationsApiContext = createContext<NotificationsApi>(createNotificationsApi())

export function NotificationsApiProvider({
  api,
  children,
}: {
  api: NotificationsApi
  children: ReactNode
}) {
  return <NotificationsApiContext value={api}>{children}</NotificationsApiContext>
}

export function useNotificationsApi(): NotificationsApi {
  return use(NotificationsApiContext)
}

/** Колокольчик текущего проекта; `currentUserId` нужен окну задачи. */
export function NotificationsBell(_props: { projectId: string; currentUserId: string }) {
  const { t } = useTranslation('layout')
  // Заглушка до реализации (тикет crm-tasks/11): кнопка, как была в шапке.
  return (
    <button
      type="button"
      className="ui-button ui-button--quiet ui-button--icon app-header__icon"
      aria-label={t('notifications.label')}
      title={t('notifications.label')}
      disabled
    />
  )
}
