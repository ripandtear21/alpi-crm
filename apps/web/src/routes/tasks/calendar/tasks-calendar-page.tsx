import { can } from '@alpi/shared'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { type CSSProperties, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
  projectHref,
  projectQueryKey,
} from '../../../components/project-switcher/current-project.tsx'
import {
  DayAllDay,
  type DayColumnActions,
  type DayColumnTask,
  DayHours,
} from '../../../components/task-calendar/day-column.tsx'
import { MonthGrid } from '../../../components/task-calendar/month-grid.tsx'
import {
  addDays,
  coversDay,
  daysFrom,
  formatDay,
  mondayOf,
  type TaskDropTarget,
  taskMove,
} from '../../../components/task-calendar/task-move.ts'
import { TaskDialog } from '../../../components/task-form/task-dialog.tsx'
import { addMonths, todayIso } from '../../../components/task-form/task-draft.ts'
import { useTaskErrorText } from '../../../components/task-form/task-errors.ts'
import type { TaskDefaults } from '../../../components/task-form/task-form.tsx'
import type { TaskChange } from '../../../components/task-form/tasks-api.ts'
import { tasksQueryKey, useTasksApi } from '../../../components/task-form/tasks-api-context.tsx'
import { Button, buttonClass } from '../../../ui/button.tsx'
import { Notice } from '../../../ui/feedback.tsx'
import { MultiFilter } from '../tasks-page-parts.tsx'
import type { TasksScreenQuery } from '../tasks-screen-api.ts'
import type { TaskCalendarApi } from './calendar-api.ts'
import '../../deals/list/lists.css'
import '../tasks-page.css'
import './tasks-calendar-page.css'

// Календарь «Задачі» (тикет crm-tasks/10; .scratch/crm-tasks/spec.md, пункт 8): виды «День»,
// «Тиждень», «Місяць», кнопка «Сьогодні» и стрелки; фильтры по типу и ответственному — как в
// списке; перетаскивание задачи на другое время или день — `PATCH /v1/tasks/:id`.
//
// - Задачи периода — `GET /v1/tasks?from&to` вместе с выполненными (они приглушены); неделя — с
//   понедельника, месяц — полными неделями.
// - Тащить можно только задачу, которую роль может менять: право «задачі: змінювати» и
//   ответственный в охвате записи (`GET /v1/tasks/owners?for=write` — тот же taskOwnerAllowed,
//   что проверяет API). Решает всё равно сервер: отказ показывается сообщением.
// - Клик по пустому месту — TaskDialog с этим днём и временем (при праве «створювати»).
// - shortcut: «Сьогодні» — по часам браузера (todayIso, как в форме и «Фокусе»): часового пояса
//   проекта у клиента нет; переделать, когда API отдаст пояс проекта или «сегодня».

/** Вид календаря. */
export type CalendarView = 'day' | 'week' | 'month'

export interface TasksCalendarPageProps {
  api: TaskCalendarApi
  projectId: string
  /** Код проекта — для ссылки «Список» (`/p/<код>/tasks`). */
  projectCode: string
  /** Вошедший пользователь: фильтр «Відповідальний» по умолчанию и ответственный новой задачи. */
  userId: string
  /** «Сегодня», YYYY-MM-DD; по умолчанию — по часам браузера. Тесты задают свою дату. */
  today?: string
}

const VIEWS: readonly CalendarView[] = ['day', 'week', 'month']
/** Высота часа сетки (day-column.css) — сетка открывается с 8:00. */
const HOUR_PX = 40
const FIRST_VISIBLE_HOUR = 8

/**
 * Сетка дня и недели открывается с начала рабочего дня. В прокрутке — только часы: шапка дней и
 * строки «без часу» стоят над ней и не уезжают. Функция ссылки — одна на модуль, поэтому React
 * вызывает её только при появлении прокрутки; новый вид или период — новая прокрутка (key).
 */
function scrollToWorkday(element: HTMLDivElement | null) {
  if (element) element.scrollTop = HOUR_PX * FIRST_VISIBLE_HOUR
}

/** Первая буква — заглавная: Intl пишет месяц и день недели со строчной («30 листопада»). */
function upperFirst(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1)
}

/** Первый и последний день вида вокруг даты `anchor`. */
function periodOf(view: CalendarView, anchor: string): { from: string; to: string } {
  if (view === 'day') return { from: anchor, to: anchor }
  if (view === 'week') return { from: mondayOf(anchor), to: addDays(mondayOf(anchor), 6) }
  const first = `${anchor.slice(0, 7)}-01`
  const last = addDays(addMonths(first, 1), -1)
  return { from: mondayOf(first), to: addDays(mondayOf(last), 6) }
}

/** Дата вида на шаг вперёд (1) или назад (-1). */
function step(view: CalendarView, anchor: string, direction: 1 | -1): string {
  if (view === 'month') return addMonths(anchor, direction)
  return addDays(anchor, direction * (view === 'week' ? 7 : 1))
}

/** Новая задача с клика по пустому месту: этот день, время — если кликнули по сетке. */
function newTaskDefaults(date: string, time: string | null, ownerId: string): TaskDefaults {
  if (time === null) {
    return { ownerId, startDate: date, startTime: null, endDate: date, endTime: null }
  }
  // Задача на день, поставленная на время, получает длительность новой задачи формы.
  const change = taskMove(
    {
      id: '',
      subject: '',
      startDate: date,
      startTime: null,
      endDate: date,
      endTime: null,
      busy: 'busy',
      doneAt: null,
    },
    { date, time },
  )
  return {
    ownerId,
    startDate: date,
    startTime: time,
    endDate: change.endDate ?? date,
    endTime: change.endTime ?? null,
  }
}

export function TasksCalendarPage({
  api,
  projectId,
  projectCode,
  userId,
  today = todayIso(),
}: TasksCalendarPageProps) {
  const { t, i18n } = useTranslation('calendar')
  const { t: tt } = useTranslation('tasks')
  const tasksApi = useTasksApi()
  const queryClient = useQueryClient()
  const errorText = useTaskErrorText()

  const [view, setView] = useState<CalendarView>('week')
  const [anchor, setAnchor] = useState(today)
  const [owners, setOwners] = useState<string[]>([userId])
  const [types, setTypes] = useState<string[]>([])
  const [openTaskId, setOpenTaskId] = useState<string | null>(null)
  const [draft, setDraft] = useState<TaskDefaults | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const { from, to } = periodOf(view, anchor)
  const query: TasksScreenQuery = { from, to, owners, types, withDone: true }
  const list = useQuery({
    queryKey: tasksQueryKey(projectId, 'calendar', query),
    queryFn: () => api.list(projectId, query),
    placeholderData: keepPreviousData,
  })
  const filterOwners = useQuery({
    queryKey: tasksQueryKey(projectId, 'owners', 'filter'),
    queryFn: () => api.filterOwners(projectId),
  })
  const taskTypes = useQuery({
    queryKey: tasksQueryKey(projectId, 'types'),
    queryFn: () => tasksApi.types(projectId),
  })
  const access = useQuery({
    queryKey: projectQueryKey(projectId, 'access'),
    queryFn: () => api.access(projectId),
  })
  // Кого роль может менять — тот же список и ключ кэша, что у формы задачи.
  const writeOwners = useQuery({
    queryKey: tasksQueryKey(projectId, 'owners'),
    queryFn: () => tasksApi.owners(projectId),
  })

  const tasks = list.data?.tasks ?? []
  const loading = list.isPending || list.isPlaceholderData
  const permissions = access.data?.permissions
  const writable = new Set((writeOwners.data ?? []).map((owner) => owner.id))
  const ownerOf = new Map(tasks.map((task) => [task.id, task.ownerId] as const))
  const canEdit = permissions !== undefined && can(permissions, 'tasks', 'edit')
  const canCreate = permissions !== undefined && can(permissions, 'tasks', 'create')
  /** Право записи задачи: «задачі: змінювати» и ответственный в охвате записи. */
  const canWrite = (task: DayColumnTask) => {
    const ownerId = ownerOf.get(task.id)
    return canEdit && ownerId !== undefined && writable.has(ownerId)
  }

  const move = useMutation({
    mutationFn: ({ taskId, change }: { taskId: string; change: TaskChange }) =>
      tasksApi.update(projectId, taskId, change),
    onSuccess: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: tasksQueryKey(projectId) }),
        queryClient.invalidateQueries({ queryKey: projectQueryKey(projectId, 'timeline') }),
      ]),
    onError: (error) => setNotice(t('moveFailed', { reason: errorText(error) })),
  })

  /** Перенос: только задачи с правом записи; без изменений — без запроса. */
  const drop = (taskId: string, target: TaskDropTarget) => {
    const task = tasks.find((row) => row.id === taskId)
    if (!task || !canWrite(task)) return
    const change = taskMove(task, target)
    const same = (Object.keys(change) as (keyof TaskChange)[]).every(
      (key) => change[key] === task[key as keyof typeof task],
    )
    if (same) return
    setNotice(null)
    move.mutate({ taskId, change })
  }

  const actions: DayColumnActions = {
    canDrag: canWrite,
    onDrop: (taskId, date, time) => drop(taskId, { date, time }),
    onOpen: setOpenTaskId,
    onCreate: canCreate ? (date, time) => setDraft(newTaskDefaults(date, time, userId)) : undefined,
  }

  const title =
    view === 'day'
      ? formatDay(anchor, i18n.language, {
          weekday: 'long',
          day: 'numeric',
          month: 'long',
          year: 'numeric',
        })
      : view === 'week'
        ? new Intl.DateTimeFormat(i18n.language, {
            day: 'numeric',
            month: 'long',
            year: 'numeric',
            timeZone: 'UTC',
          }).formatRange(Date.parse(`${from}T00:00:00Z`), Date.parse(`${to}T00:00:00Z`))
        : formatDay(anchor, i18n.language, { month: 'long', year: 'numeric' })

  const ownerNames = new Map((filterOwners.data ?? []).map((o) => [o.id, o.name] as const))
  const typeNames = new Map((taskTypes.data ?? []).map((type) => [type.id, type.name] as const))
  const days = daysFrom(from, to)
  const tasksOn = (date: string) => tasks.filter((task) => coversDay(task, date))

  return (
    <section className="tasks-calendar">
      <div className="list-head">
        <h1>{t('title')}</h1>
        <fieldset className="tasks-view">
          <legend className="visually-hidden">{t('screen.label')}</legend>
          <a className={buttonClass({ size: 'sm' })} href={projectHref(projectCode, '/tasks')}>
            {t('screen.list')}
          </a>
          <Button size="sm" variant="primary" aria-pressed="true">
            {t('screen.calendar')}
          </Button>
        </fieldset>
      </div>

      <div className="list-toolbar">
        <fieldset className="tasks-view">
          <legend className="visually-hidden">{t('view.label')}</legend>
          {VIEWS.map((item) => (
            <Button
              key={item}
              size="sm"
              variant={view === item ? 'primary' : 'secondary'}
              aria-pressed={view === item}
              onClick={() => setView(item)}
            >
              {t(`view.${item}`)}
            </Button>
          ))}
        </fieldset>
        <fieldset className="tasks-view">
          <legend className="visually-hidden">{t('nav.label')}</legend>
          <Button size="sm" onClick={() => setAnchor(today)}>
            {t('nav.today')}
          </Button>
          <Button
            size="sm"
            icon
            aria-label={t('nav.previous')}
            onClick={() => setAnchor(step(view, anchor, -1))}
          >
            ‹
          </Button>
          <Button
            size="sm"
            icon
            aria-label={t('nav.next')}
            onClick={() => setAnchor(step(view, anchor, 1))}
          >
            ›
          </Button>
        </fieldset>
        <h2 className="tasks-calendar__title" aria-live="polite">
          {upperFirst(title)}
        </h2>
        <MultiFilter
          label={
            types.length === 0
              ? tt('screen.typeAll')
              : types.length === 1
                ? `${tt('screen.column.type')}: ${typeNames.get(types[0] ?? '') ?? ''}`
                : tt('screen.typeSome', { count: types.length })
          }
          legend={tt('screen.typeLegend')}
          options={(taskTypes.data ?? []).map((type) => ({ id: type.id, label: type.name }))}
          value={types}
          onChange={setTypes}
        />
        <MultiFilter
          label={
            owners.length === 0
              ? tt('screen.ownerAll')
              : tt('screen.ownerSome', {
                  names: owners.map((id) => ownerNames.get(id) ?? '…').join(', '),
                })
          }
          legend={tt('screen.ownerLegend')}
          options={(filterOwners.data ?? []).map((owner) => ({ id: owner.id, label: owner.name }))}
          value={owners}
          onChange={setOwners}
        />
        {canCreate && (
          <Button size="sm" onClick={() => setDraft(newTaskDefaults(anchor, null, userId))}>
            {t('newTask')}
          </Button>
        )}
      </div>

      {notice && <Notice kind="alert">{notice}</Notice>}
      {list.isError && <Notice kind="alert">{t('loadFailed')}</Notice>}
      {list.data?.truncated && (
        <Notice kind="status">{t('truncated', { count: tasks.length })}</Notice>
      )}
      {loading && <p className="tasks-calendar__loading">{t('loading')}</p>}

      {view === 'month' ? (
        <MonthGrid
          from={from}
          to={to}
          month={anchor.slice(0, 7)}
          tasks={tasks}
          loading={loading}
          actions={{ ...actions, onDrop: (taskId, date) => drop(taskId, { date }) }}
          onOpenDay={(date) => {
            setAnchor(date)
            setView('day')
          }}
        />
      ) : (
        <div className="tasks-calendar__week" style={{ '--days': days.length } as CSSProperties}>
          {/* Шапка дней и строки «без часу» стоят над прокруткой: прокручиваются только часы. */}
          <div className="tasks-calendar__head">
            {days.map((date) => (
              <section
                key={date}
                className="tasks-calendar__day"
                aria-label={formatDay(date, i18n.language)}
                aria-busy={loading}
              >
                <div className="tasks-calendar__day-name">
                  {upperFirst(formatDay(date, i18n.language, { weekday: 'short', day: 'numeric' }))}
                </div>
                <DayAllDay date={date} tasks={tasksOn(date)} actions={actions} />
              </section>
            ))}
          </div>
          <div className="tasks-calendar__scroll" key={`${view}:${from}`} ref={scrollToWorkday}>
            {days.map((date, index) => (
              <section
                key={date}
                className="tasks-calendar__hours"
                aria-label={t('hours', { date: formatDay(date, i18n.language) })}
                aria-busy={loading}
              >
                <DayHours
                  date={date}
                  tasks={tasksOn(date)}
                  actions={actions}
                  label={formatDay(date, i18n.language)}
                  showHours={index === 0}
                />
              </section>
            ))}
          </div>
        </div>
      )}

      <TaskDialog
        open={openTaskId !== null || draft !== null}
        onClose={() => {
          setOpenTaskId(null)
          setDraft(null)
        }}
        projectId={projectId}
        currentUserId={userId}
        {...(openTaskId === null ? {} : { taskId: openTaskId })}
        {...(draft === null ? {} : { defaults: draft })}
      />
    </section>
  )
}
