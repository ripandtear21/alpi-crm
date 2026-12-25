import { can, dayStart, todayIn } from '@alpi/shared'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { type CSSProperties, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useOwnerOptions } from '../../../components/filter-menu/filter-owners.ts'
import { PageToolbar, ToolbarRow } from '../../../components/page-toolbar/page-toolbar.tsx'
import { projectQueryKey } from '../../../components/project-switcher/current-project.tsx'
import {
  DayAllDay,
  type DayColumnActions,
  type DayColumnTask,
  DayHours,
  isAllDay,
} from '../../../components/task-calendar/day-column.tsx'
import { MonthGrid } from '../../../components/task-calendar/month-grid.tsx'
import {
  addDays,
  coversDay,
  daysFrom,
  mondayOf,
  type TaskDropTarget,
  taskMove,
} from '../../../components/task-calendar/task-move.ts'
import { UndatedTasks } from '../../../components/task-calendar/undated-tasks.tsx'
import { TaskDialog } from '../../../components/task-form/task-dialog.tsx'
import { addMonths } from '../../../components/task-form/task-draft.ts'
import { useTaskErrorText } from '../../../components/task-form/task-errors.ts'
import type { TaskDefaults } from '../../../components/task-form/task-form.tsx'
import type { TaskChange } from '../../../components/task-form/tasks-api.ts'
import { tasksQueryKey, useTasksApi } from '../../../components/task-form/tasks-api-context.tsx'
import { TaskTypeChips } from '../../../components/task-type-chips/task-type-chips.tsx'
import { useTaskTypeChoice } from '../../../components/task-type-chips/task-type-choice.ts'
import { useFormat, useZones } from '../../../format/format-provider.tsx'
import { ZoneMark } from '../../../format/zone-mark.tsx'
import { toProject, toViewer } from '../../../format/zones.ts'
import { MOBILE_MEDIA_QUERY, useMediaQuery } from '../../../layout/use-media-query.ts'
import { Button } from '../../../ui/button.tsx'
import { cx } from '../../../ui/cx.ts'
import { Notice } from '../../../ui/feedback.tsx'
import { MultiFilter, TasksToolbarStart } from '../tasks-page-parts.tsx'
import type { TasksScreenQuery } from '../tasks-screen-api.ts'
import type { TaskCalendarApi } from './calendar-api.ts'
import '../tasks-page.css'
import './tasks-calendar-page.css'

// Календарь «Задачі» (тикет crm-tasks/10; .scratch/crm-tasks/spec.md, пункт 8): виды «День»,
// «Тиждень», «Місяць», кнопка «Сьогодні» и стрелки; фильтры по типу и ответственному — как в
// списке; перетаскивание задачи на другое время или день — `PATCH /v1/tasks/:id`. Тип —
// ряд чипов, как в списке и в Pipedrive (тикет crm-pipedrive-look/35).
//
// - Задачи периода — `GET /v1/tasks?from&to` вместе с выполненными (они приглушены); неделя — с
//   понедельника, месяц — полными неделями.
// - Невыполненные задачи без даты (тикет crm-tasks/16) — списком «Без дати» сбоку, с теми же
//   фильтрами (`period=undated`); перетащили на день или час — получили дату. На телефоне список
//   открывает кнопка над сеткой.
// - Тащить можно только задачу, которую роль может менять: право «задачі: змінювати» и
//   ответственный в охвате записи (`GET /v1/tasks/owners?for=write` — тот же taskOwnerAllowed,
//   что проверяет API). Решает всё равно сервер: отказ показывается сообщением.
// - Клик по пустому месту — TaskDialog с этим днём и временем (при праве «створювати»).
// - «Сьогодні», дни и часы сетки — смотрящего (тикет crm-build/35): задачи переводятся из часов проекта
//   при показе, а перенос — обратно при отправке. Часы другие — у периода подпись пояса.

/** Вид календаря. */
export type CalendarView = 'day' | 'week' | 'month'

export interface TasksCalendarPageProps {
  api: TaskCalendarApi
  projectId: string
  /** Код проекта — для ссылок «Список | Календар» (`/p/<код>/tasks`). */
  projectCode: string
  /** Вошедший пользователь: фильтр «Відповідальний» по умолчанию и ответственный новой задачи. */
  userId: string
  /** «Сегодня», YYYY-MM-DD; по умолчанию — день смотрящего. Тесты задают свою дату. */
  today?: string
}

const VIEWS: readonly CalendarView[] = ['day', 'week', 'month']
/** Высота часа сетки (day-column.css) — сетка открывается с 8:00. */
const HOUR_PX = 40
const FIRST_VISIBLE_HOUR = 8
/**
 * Полоса «Весь день» недели — не выше трёх строк (тикет crm-pipedrive-look/62; «ЕЩЕ N ▾» в
 * Pipedrive §5.2): до трёх задач дня видны все, больше — первые две и «ще N ▾».
 */
const ALL_DAY_LIMIT = 3

/**
 * Сетка дня и недели открывается с начала рабочего дня. В прокрутке — только часы: шапка дней и
 * строки «без часу» стоят над ней и не уезжают. Функция ссылки — одна на модуль, поэтому React
 * вызывает её только при появлении прокрутки; новый вид или период — новая прокрутка (key).
 */
function scrollToWorkday(element: HTMLDivElement | null) {
  if (element) element.scrollTop = HOUR_PX * FIRST_VISIBLE_HOUR
}

/**
 * Неделя на телефоне прокручивается целиком (tasks-calendar-page.css): к началу рабочего дня и так,
 * чтобы день `date` стоял первым после колонки часов.
 */
function scrollToDay(week: HTMLDivElement | null, date: string) {
  const day = week?.querySelector(`[data-date="${date}"]`)
  const hours = week?.querySelector('.tasks-calendar__all-day-label')
  if (!week || !day || !hours) return
  week.scrollTop = HOUR_PX * FIRST_VISIBLE_HOUR
  week.scrollLeft +=
    day.getBoundingClientRect().left -
    week.getBoundingClientRect().left -
    week.clientLeft -
    hours.getBoundingClientRect().width
}

/** Первая буква — заглавная: модуль формата пишет месяц и день недели со строчной («грудень»). */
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
    endDate: change.endDate,
    endTime: change.endTime,
  }
}

export function TasksCalendarPage({
  api,
  projectId,
  projectCode,
  userId,
  today: fixedToday,
}: TasksCalendarPageProps) {
  const { t } = useTranslation('calendar')
  const format = useFormat()
  const zones = useZones()
  const today = fixedToday ?? todayIn(zones.viewer)
  const { t: tt } = useTranslation('tasks')
  const tasksApi = useTasksApi()
  const queryClient = useQueryClient()
  const errorText = useTaskErrorText()

  // Телефон открывает календарь днём: семь дней на его ширине не прочитать (тикет
  // crm-pipedrive-look/74). Неделя остаётся кнопкой — дни шире и листаются вбок.
  const phone = useMediaQuery(MOBILE_MEDIA_QUERY)
  const [view, setView] = useState<CalendarView>(phone ? 'day' : 'week')
  const [anchor, setAnchor] = useState(today)
  const [owners, setOwners] = useState<string[]>([userId])
  const [openTaskId, setOpenTaskId] = useState<string | null>(null)
  const [draft, setDraft] = useState<TaskDefaults | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  /** Полоса «Весь день» недели развёрнута: видны все задачи без времени. */
  const [allDayOpen, setAllDayOpen] = useState(false)

  const taskTypes = useQuery({
    queryKey: tasksQueryKey(projectId, 'types'),
    queryFn: () => tasksApi.types(projectId),
  })
  // Чипы типов — тот же выбор, что в списке задач (тикет crm-pipedrive-look/67).
  const { types, choose: chooseTypes } = useTaskTypeChoice(userId, projectId, taskTypes.data)

  const { from, to } = periodOf(view, anchor)
  /** Неделя на телефоне: дни листаются вбок. */
  const sideways = phone && view === 'week'
  const weekRef = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    if (sideways) scrollToDay(weekRef.current, anchor)
  }, [sideways, anchor])
  /**
   * Стрелка. Неделя на телефоне открывается с дня `anchor`, поэтому соседняя — с понедельника, а
   * текущая — с сегодня (тикет crm-pipedrive-look/86).
   */
  const turn = (direction: 1 | -1) => {
    const next = step(view, anchor, direction)
    if (!sideways) setAnchor(next)
    else setAnchor(mondayOf(next) === mondayOf(today) ? today : mondayOf(next))
  }
  const query: TasksScreenQuery = { from, to, owners, types, withDone: true }
  const list = useQuery({
    queryKey: tasksQueryKey(projectId, 'calendar', query),
    queryFn: () => api.list(projectId, query),
    placeholderData: keepPreviousData,
  })
  const undatedQuery: TasksScreenQuery = { period: 'undated', owners, types, withDone: false }
  const undatedList = useQuery({
    queryKey: tasksQueryKey(projectId, 'calendar', undatedQuery),
    queryFn: () => api.list(projectId, undatedQuery),
    placeholderData: keepPreviousData,
  })
  const filterOwners = useQuery({
    queryKey: tasksQueryKey(projectId, 'owners', 'filter'),
    queryFn: () => api.filterOwners(projectId),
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

  const tasks = (list.data?.tasks ?? []).map((task) => toViewer(task, zones))
  const undated = undatedList.data?.tasks ?? []
  const allTasks = [...tasks, ...undated]
  const loading = list.isPending || list.isPlaceholderData
  const permissions = access.data?.permissions
  const writable = new Set((writeOwners.data ?? []).map((owner) => owner.id))
  const ownerOf = new Map(allTasks.map((task) => [task.id, task.ownerId] as const))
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
    const task = allTasks.find((row) => row.id === taskId)
    if (!task || !canWrite(task)) return
    const change = taskMove(task, target)
    const same = (Object.keys(change) as (keyof typeof change)[]).every(
      (key) => change[key] === task[key],
    )
    if (same) return
    setNotice(null)
    move.mutate({ taskId, change: toProject(change, zones) })
  }

  const actions: DayColumnActions = {
    canDrag: canWrite,
    onDrop: (taskId, date, time) => drop(taskId, { date, time }),
    onOpen: setOpenTaskId,
    onCreate: canCreate ? (date, time) => setDraft(newTaskDefaults(date, time, userId)) : undefined,
  }

  // Даты — модулем формата по личным настройкам (тикет crm-pipedrive-look/39): «четвер, 10 грудня
  // 2026» / «Thursday, December 10, 2026», «7 – 13 груд. 2026» / «Dec 7 – 13, 2026», «грудень
  // 2026» / «December 2026».
  const title =
    view === 'day'
      ? format.formatDateLong(anchor)
      : view === 'week'
        ? format.formatDateRange(from, to)
        : format.formatMonthYear(anchor)

  const ownerOptions = useOwnerOptions(filterOwners.data ?? [])
  const ownerNames = new Map(ownerOptions.map((o) => [o.id, o.name] as const))
  const days = daysFrom(from, to)
  const tasksOn = (date: string) => tasks.filter((task) => coversDay(task, date))
  // Сворачивается только неделя: «День» — один день целиком, его открывает и «ще N» месяца.
  const foldable =
    view === 'week' && days.some((date) => tasksOn(date).filter(isAllDay).length > ALL_DAY_LIMIT)
  /** Задачи полосы «Весь день» и сколько из них скрыто за «ще N ▾». */
  const allDayOf = (date: string) => {
    const allDay = tasksOn(date).filter(isAllDay)
    if (!foldable || allDayOpen || allDay.length <= ALL_DAY_LIMIT)
      return { tasks: allDay, hidden: 0 }
    const shown = allDay.slice(0, ALL_DAY_LIMIT - 1)
    return { tasks: shown, hidden: allDay.length - shown.length }
  }

  return (
    <section className="tasks-calendar">
      {/*
       * Панель — та же, что над списком задач (тикет crm-pipedrive-look/52; Pipedrive §5.2): виды,
       * заголовок и «+ Задача» | счётчик и фильтр ответственного; типы | вид календаря, «Сьогодні»,
       * стрелки и период. <h1> — только для чтения с экрана: название раздела — в верхней
       * панели (тикет 63).
       */}
      <PageToolbar className="tasks-toolbar">
        <ToolbarRow
          start={
            <TasksToolbarStart
              current="calendar"
              projectCode={projectCode}
              heading={<h1 className="visually-hidden">{t('title')}</h1>}
              onCreate={
                canCreate ? () => setDraft(newTaskDefaults(anchor, null, userId)) : undefined
              }
            />
          }
          end={
            <>
              {list.data && (
                <span className="tasks-count" aria-live="polite">
                  {tt('screen.count', { count: tasks.length })}
                </span>
              )}
              <div className="tasks-filters">
                <MultiFilter
                  label={
                    owners.length === 0
                      ? tt('screen.ownerAll')
                      : tt('screen.ownerSome', {
                          names: owners.map((id) => ownerNames.get(id) ?? '…').join(', '),
                        })
                  }
                  legend={tt('screen.ownerLegend')}
                  options={ownerOptions.map((owner) => ({
                    id: owner.id,
                    label: owner.name,
                  }))}
                  value={owners}
                  onChange={setOwners}
                />
              </div>
            </>
          }
        />
        <ToolbarRow
          start={
            <TaskTypeChips types={taskTypes.data ?? []} value={types} onChange={chooseTypes} />
          }
          end={
            <div className="tasks-period">
              <fieldset className="tasks-quick">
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
              <fieldset className="tasks-quick">
                <legend className="visually-hidden">{t('nav.label')}</legend>
                <Button
                  size="sm"
                  onClick={() => {
                    setAnchor(today)
                    // Неделя та же, но её пролистали вбок: «Сьогодні» возвращает к сегодня.
                    if (sideways) scrollToDay(weekRef.current, today)
                  }}
                >
                  {t('nav.today')}
                </Button>
                <Button size="sm" icon aria-label={t('nav.previous')} onClick={() => turn(-1)}>
                  ‹
                </Button>
                <Button size="sm" icon aria-label={t('nav.next')} onClick={() => turn(1)}>
                  ›
                </Button>
              </fieldset>
              <h2 className="tasks-calendar__title" aria-live="polite">
                {upperFirst(title)}
              </h2>
              <ZoneMark whose="viewer" at={dayStart(anchor, zones.viewer)} />
            </div>
          }
        />
      </PageToolbar>

      {notice && <Notice kind="alert">{notice}</Notice>}
      {(list.isError || undatedList.isError) && <Notice kind="alert">{t('loadFailed')}</Notice>}
      {list.data?.truncated && (
        <Notice kind="status">{t('truncated', { count: tasks.length })}</Notice>
      )}
      {loading && <p className="tasks-calendar__loading">{t('loading')}</p>}

      <div
        className={cx('tasks-calendar__body', undated.length > 0 && 'tasks-calendar__body--aside')}
      >
        <UndatedTasks
          tasks={undated}
          truncated={undatedList.data?.truncated ?? false}
          phone={phone}
          actions={actions}
        />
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
          <div
            className={cx(
              'tasks-calendar__week',
              format.settings.timeFormat === '12h' && 'tasks-calendar__week--12h',
              sideways && 'tasks-calendar__week--sideways',
            )}
            ref={weekRef}
            style={{ '--days': days.length } as CSSProperties}
          >
            {/*
             * Шапка дней и строки «без часу» стоят над прокруткой: прокручиваются только часы.
             * Слева от полосы задач без времени — подпись «Весь день» и кнопка свернуть или
             * развернуть полосу, когда в ней есть что скрыть (тикет crm-pipedrive-look/62).
             */}
            <div className="tasks-calendar__head">
              <div className="tasks-calendar__all-day-label">
                {t('allDay.label')}
                {foldable && (
                  <button
                    type="button"
                    className="tasks-calendar__fold"
                    aria-expanded={allDayOpen}
                    aria-label={t(allDayOpen ? 'allDay.collapse' : 'allDay.expand')}
                    onClick={() => setAllDayOpen(!allDayOpen)}
                  >
                    {allDayOpen ? '▴' : '▾'}
                  </button>
                )}
              </div>
              {days.map((date) => {
                const label = format.formatDateLong(date)
                const allDay = allDayOf(date)
                return (
                  <section
                    key={date}
                    className="tasks-calendar__day"
                    data-date={date}
                    aria-label={label}
                    aria-busy={loading}
                  >
                    <div className="tasks-calendar__day-name">
                      {`${upperFirst(format.formatWeekday(date, 'short'))} ${Number(date.slice(8))}`}
                    </div>
                    <div className="tasks-calendar__all-day">
                      <DayAllDay date={date} tasks={allDay.tasks} actions={actions} />
                      {allDay.hidden > 0 && (
                        <button
                          type="button"
                          className="tasks-calendar__more"
                          aria-expanded={false}
                          aria-label={t('allDay.moreLabel', { count: allDay.hidden, date: label })}
                          onClick={() => setAllDayOpen(true)}
                        >
                          {t('allDay.more', { count: allDay.hidden })} ▾
                        </button>
                      )}
                    </div>
                  </section>
                )
              })}
            </div>
            {/* Телефон повернули: прокрутка переходит от недели к часам — открыть её с 8:00 заново. */}
            <div
              className="tasks-calendar__scroll"
              key={`${view}:${from}:${sideways}`}
              ref={scrollToWorkday}
            >
              {days.map((date, index) => (
                <section
                  key={date}
                  className="tasks-calendar__hours"
                  aria-label={t('hours', { date: format.formatDateLong(date) })}
                  aria-busy={loading}
                >
                  <DayHours
                    date={date}
                    tasks={tasksOn(date)}
                    actions={actions}
                    label={format.formatDateLong(date)}
                    showHours={index === 0}
                  />
                </section>
              ))}
            </div>
          </div>
        )}
      </div>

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
