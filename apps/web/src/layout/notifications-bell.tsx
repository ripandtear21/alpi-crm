import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { createContext, type ReactNode, use, useEffect, useId, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { projectQueryKey, useProjectCode } from '../components/project-switcher/current-project.tsx'
import { projectHeaders } from '../components/project-switcher/projects-api.ts'
import { TaskDialog } from '../components/task-form/task-dialog.tsx'
import { useFormat, useZones } from '../format/format-provider.tsx'
import { TaskZoneMark } from '../format/zone-mark.tsx'
import { startForViewer } from '../format/zones.ts'
import { Select } from '../ui/field.tsx'
import { usePopupInViewport } from '../ui/menu.tsx'
import './notifications-bell.css'

// Колокольчик в шапке (тикет crm-tasks/11): число непрочитанных (перечитывается раз в 30 с),
// выпадающий список своих уведомлений — текст, задача (клик открывает окно задачи TaskDialog),
// время; «Позначити все прочитаним»; выбор «Нагадувати за: 0 / 5 / 10 / 15 / 30 / 60 хв» прямо в
// списке — отдельной страницы личных настроек нет. Запросы — `/api/v1/notifications`
// (apps/api/src/notifications/routes.ts), по сессии, в контексте текущего проекта.
// «Повторна реєстрація» (тикет crm-intake/17) ведёт в сделку; сделка не видна — «Угода недоступна».
// «Ваш вхід скинуто» (тикет crm-build/31) — без ссылки: кто сбросил и когда.
// Утро (тикет crm-tasks/18): «Задача на сьогодні» ведёт в окно задачи, «На сьогодні N задач» — в список
// своих задач того дня, о котором напомнили. Час — второй выбор, рядом с «Нагадувати за»; можно выключить.
//
// Клиент — из контекста, как клиент задач (task-form/tasks-api-context.tsx): по умолчанию
// настоящий, тесты подставляют свой провайдером.

/** Виды уведомлений — NotificationKind в apps/api/src/notifications/notifications.ts. */
export type NotificationKind =
  | 'task_reminder'
  | 'task_assigned'
  | 'repeat_registration'
  | 'sign_in_reset'
  | 'task_morning'

/** За сколько минут напоминать — REMINDER_MINUTES там же. */
export const REMINDER_MINUTES = [0, 5, 10, 15, 30, 60] as const
export type ReminderMinutes = (typeof REMINDER_MINUTES)[number]

/** Как часто перечитывать число непрочитанных, мс. */
export const UNREAD_REFRESH_MS = 30_000

/** Уведомление — NotificationView в apps/api/src/notifications/routes.ts. */
export interface NotificationItem {
  id: string
  kind: NotificationKind
  /** Больше 1 — «вам передали N задач» или «на сьогодні N задач». */
  count: number
  /** null — задачи нет, она в корзине или не видна пользователю. */
  task: {
    id: string
    subject: string
    /** null — задача без даты. */
    startDate: string | null
    startTime: string | null
  } | null
  /** Сделка повторной регистрации; null — другой вид, или она удалена либо не видна пользователю. */
  deal: { id: string; title: string } | null
  /** Форма повторной регистрации. */
  form: string | null
  taskStartAt: string | null
  /** День утреннего напоминания, YYYY-MM-DD; у остальных — null. */
  taskDay: string | null
  actor: { type: 'user' | 'api_key'; id: string; name: string } | null
  createdAt: string
  readAt: string | null
}

export interface NotificationsPage {
  data: NotificationItem[]
  next_cursor: string | null
}

/** Настройки напоминаний — NotificationSettings там же. */
export interface NotificationSettings {
  reminderMinutes: ReminderMinutes
  /** Час утреннего напоминания о задачах без времени, 0–23; null — выключено. */
  morningHour: number | null
}

export interface NotificationsApi {
  list(projectId: string, cursor?: string | null): Promise<NotificationsPage>
  unreadCount(projectId: string): Promise<number>
  /** Отметить прочитанными: `ids` — эти, без них — все свои. */
  markRead(projectId: string, ids?: readonly string[]): Promise<void>
  settings(projectId: string): Promise<NotificationSettings>
  /** `PUT /v1/notifications/settings`: меняет только то, что передано. */
  saveSettings(
    projectId: string,
    change: Partial<NotificationSettings>,
  ): Promise<NotificationSettings>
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
    settings(projectId) {
      return send(projectId, 'GET', '/settings')
    },
    saveSettings(projectId, change) {
      return send(projectId, 'PUT', '/settings', change)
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

/** Ключ кэша колокольчика проекта: «прочитано» сбрасывает его целиком (число и список). */
export const notificationsQueryKey = (projectId: string) =>
  projectQueryKey(projectId, 'notifications')

const HOURS = Array.from({ length: 24 }, (_, hour) => hour)

type BellTask = NonNullable<NotificationItem['task']>

/** Дата задачи YYYY-MM-DD как ДД.ММ.РРРР и время, если оно есть; без даты — null. */
function taskStart(task: Pick<BellTask, 'startDate' | 'startTime'>): string | null {
  if (task.startDate === null) return null
  const [year, month, day] = task.startDate.split('-')
  const date = `${day}.${month}.${year}`
  return task.startTime ? `${date} ${task.startTime}` : date
}

/** Когда задача — часами смотрящего (тикет crm-build/35), с подписью его пояса. */
function TaskStart({ task }: { task: BellTask }) {
  const { t } = useTranslation('layout')
  const seen = startForViewer(task, useZones())
  return (
    <>
      {taskStart(seen) ?? t('notifications.undated')}
      <TaskZoneMark task={seen} />
    </>
  )
}

/** Колокольчик текущего проекта; `currentUserId` нужен окну задачи. */
export function NotificationsBell({
  projectId,
  currentUserId,
}: {
  projectId: string
  currentUserId: string
}) {
  const { t } = useTranslation('layout')
  const format = useFormat()
  const api = useNotificationsApi()
  const queryClient = useQueryClient()
  const [open, setOpen] = useState(false)
  const [taskId, setTaskId] = useState<string | null>(null)
  /** Какая правка не удалась: строка в списке до следующей правки или закрытия списка. */
  const [failure, setFailure] = useState<'readFailed' | 'settingsFailed' | null>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  // На телефоне список шире места слева от колокольчика: без сдвига его край уходил за экран.
  usePopupInViewport(open, panelRef)
  const panelId = useId()
  const badgeId = useId()
  const selectId = useId()
  const morningId = useId()
  const key = notificationsQueryKey(projectId)

  const unread = useQuery({
    queryKey: [...key, 'unread'],
    queryFn: () => api.unreadCount(projectId),
    retry: false,
    refetchInterval: UNREAD_REFRESH_MS,
  })
  const list = useInfiniteQuery({
    queryKey: [...key, 'list'],
    queryFn: ({ pageParam }) => api.list(projectId, pageParam),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.next_cursor,
    enabled: open,
    retry: false,
  })
  const settings = useQuery({
    queryKey: [...key, 'settings'],
    queryFn: () => api.settings(projectId),
    enabled: open,
    retry: false,
  })
  const markRead = useMutation({
    mutationFn: (ids?: readonly string[]) => api.markRead(projectId, ids),
    onMutate: () => setFailure(null),
    onError: () => setFailure('readFailed'),
    onSettled: () => queryClient.invalidateQueries({ queryKey: key }),
  })
  const saveSettings = useMutation({
    mutationFn: (change: Partial<NotificationSettings>) => api.saveSettings(projectId, change),
    onMutate: () => setFailure(null),
    onError: () => setFailure('settingsFailed'),
    onSuccess: (saved) => queryClient.setQueryData([...key, 'settings'], saved),
  })

  // Клик вне колокольчика и Esc закрывают список; Esc возвращает фокус на кнопку.
  useEffect(() => {
    if (!open) return
    const close = () => {
      setOpen(false)
      setFailure(null)
    }
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) close()
    }
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key !== 'Escape') return
      close()
      buttonRef.current?.focus()
    }
    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  const count = unread.data ?? 0
  const items = list.data?.pages.flatMap((page) => page.data) ?? []

  function openTask(item: NotificationItem) {
    if (!item.task) return
    setOpen(false)
    setTaskId(item.task.id)
    if (item.readAt === null) markRead.mutate([item.id])
  }

  /** Ссылка уведомления открыла другой экран. */
  function followed(item: NotificationItem) {
    setOpen(false)
    if (item.readAt === null) markRead.mutate([item.id])
  }

  function text(item: NotificationItem): string {
    if (item.kind === 'repeat_registration') return t('notifications.repeatRegistration')
    if (item.kind === 'task_reminder') return t('notifications.reminder')
    if (item.kind === 'sign_in_reset') return t('notifications.signInReset')
    if (item.kind === 'task_morning') {
      return item.count > 1
        ? t('notifications.morningTasks', { count: item.count })
        : t('notifications.morningTask')
    }
    return item.count > 1
      ? t('notifications.assignedMany', { count: item.count })
      : t('notifications.assigned')
  }

  return (
    <div className="notifications" ref={rootRef}>
      <button
        ref={buttonRef}
        type="button"
        className="ui-button ui-button--quiet ui-button--icon app-header__icon notifications__button"
        aria-label={t('notifications.label')}
        title={t('notifications.label')}
        aria-expanded={open}
        aria-controls={panelId}
        aria-describedby={count > 0 ? badgeId : undefined}
        onClick={() => {
          if (open) setFailure(null)
          setOpen(!open)
        }}
      >
        <BellIcon />
      </button>
      {/* Число — значок над углом кнопки, но вне её: видимый текст внутри кнопки, не входящий в
          её имя «Сповіщення», axe считает нарушением (label-content-name-mismatch, тикет
          crm-pipedrive-look/63). Для чтения с экрана — описание кнопки «Непрочитаних: N». */}
      {count > 0 && (
        <>
          <span className="notifications__count" aria-hidden="true">
            {count}
          </span>
          <span id={badgeId} className="notifications__sr">
            {t('notifications.unread', { count })}
          </span>
        </>
      )}
      {open && (
        <div
          ref={panelRef}
          id={panelId}
          role="dialog"
          aria-label={t('notifications.label')}
          className="notifications__panel"
        >
          <div className="notifications__head">
            <strong>{t('notifications.label')}</strong>
            <button
              type="button"
              className="ui-button ui-button--quiet ui-button--sm"
              disabled={count === 0 || markRead.isPending}
              onClick={() => markRead.mutate(undefined)}
            >
              {t('notifications.markAllRead')}
            </button>
          </div>
          {failure && (
            <p className="notifications__note" role="alert">
              {t(`notifications.${failure}`)}
            </p>
          )}
          {settings.data !== undefined && (
            <>
              <div className="notifications__settings">
                <label htmlFor={selectId}>{t('notifications.remindBefore')}</label>
                <Select
                  id={selectId}
                  size="sm"
                  value={String(settings.data.reminderMinutes)}
                  disabled={saveSettings.isPending}
                  onChange={(event) =>
                    saveSettings.mutate({
                      reminderMinutes: Number(event.target.value) as ReminderMinutes,
                    })
                  }
                >
                  {REMINDER_MINUTES.map((minutes) => (
                    <option key={minutes} value={minutes}>
                      {t('notifications.minutes', { count: minutes })}
                    </option>
                  ))}
                </Select>
              </div>
              <div className="notifications__settings">
                <label htmlFor={morningId}>{t('notifications.morningAt')}</label>
                <Select
                  id={morningId}
                  size="sm"
                  value={String(settings.data.morningHour ?? '')}
                  disabled={saveSettings.isPending}
                  onChange={({ target }) =>
                    saveSettings.mutate({
                      morningHour: target.value === '' ? null : Number(target.value),
                    })
                  }
                >
                  <option value="">{t('notifications.morningOff')}</option>
                  {HOURS.map((hour) => (
                    <option key={hour} value={hour}>
                      {format.formatTime(`${String(hour).padStart(2, '0')}:00`)}
                    </option>
                  ))}
                </Select>
              </div>
            </>
          )}
          {list.isError ? (
            <p className="notifications__note">{t('notifications.failed')}</p>
          ) : list.isSuccess && items.length === 0 ? (
            <p className="notifications__note">{t('notifications.empty')}</p>
          ) : (
            <ul className="notifications__list">
              {items.map((item) => (
                <li
                  key={item.id}
                  className="notifications__item"
                  data-unread={item.readAt === null}
                >
                  <span className="notifications__text">{text(item)}</span>
                  {item.actor && (
                    <span className="notifications__meta">
                      {t(
                        item.kind === 'sign_in_reset'
                          ? 'notifications.resetBy'
                          : 'notifications.by',
                        { name: item.actor.name },
                      )}
                    </span>
                  )}
                  {item.form && (
                    <span className="notifications__meta">
                      {t('notifications.form', { form: item.form })}
                    </span>
                  )}
                  {item.deal ? (
                    <DealLink deal={item.deal} onOpen={() => followed(item)} />
                  ) : item.kind === 'repeat_registration' ? (
                    <span className="notifications__meta">{t('notifications.dealHidden')}</span>
                  ) : item.taskDay !== null && item.count > 1 ? (
                    <>
                      <span className="notifications__meta">{t('notifications.untimed')}</span>
                      <DayLink day={item.taskDay} onOpen={() => followed(item)}>
                        {t('notifications.morningList', { date: format.formatDate(item.taskDay) })}
                      </DayLink>
                    </>
                  ) : item.task ? (
                    <button
                      type="button"
                      className="notifications__task"
                      onClick={() => openTask(item)}
                    >
                      {item.task.subject} · <TaskStart task={item.task} />
                    </button>
                  ) : (
                    item.count === 1 &&
                    item.kind !== 'sign_in_reset' && (
                      <span className="notifications__meta">{t('notifications.taskHidden')}</span>
                    )
                  )}
                  <time className="notifications__time" dateTime={item.createdAt}>
                    {format.formatDateTime(item.createdAt)}
                  </time>
                </li>
              ))}
            </ul>
          )}
          {list.hasNextPage && (
            <button
              type="button"
              className="ui-button ui-button--quiet ui-button--sm notifications__more"
              disabled={list.isFetchingNextPage}
              onClick={() => void list.fetchNextPage()}
            >
              {t('notifications.more')}
            </button>
          )}
        </div>
      )}
      <TaskDialog
        open={taskId !== null}
        onClose={() => setTaskId(null)}
        projectId={projectId}
        currentUserId={currentUserId}
        {...(taskId === null ? {} : { taskId })}
      />
    </div>
  )
}

function DealLink({ deal, onOpen }: { deal: { id: string; title: string }; onOpen: () => void }) {
  return (
    <Link
      to="/p/$code/deals/$dealId"
      params={{ code: useProjectCode(), dealId: deal.id }}
      className="notifications__task"
      onClick={onOpen}
    >
      {deal.title}
    </Link>
  )
}

/** Свои задачи дня `day` на экране «Задачі». */
function DayLink({
  day,
  onOpen,
  children,
}: {
  day: string
  onOpen: () => void
  children: ReactNode
}) {
  return (
    <Link
      to="/p/$code/tasks"
      params={{ code: useProjectCode() }}
      search={{ owner: 'me', day }}
      className="notifications__task"
      onClick={onOpen}
    >
      {children}
    </Link>
  )
}

function BellIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true" fill="none">
      <path
        d="M6 9a6 6 0 1 1 12 0c0 4 1.5 6 2.5 7h-17C4.5 15 6 13 6 9Zm4 10a2 2 0 0 0 4 0"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}
