import type { TaskBusy } from '@alpi/shared'
import {
  type CSSProperties,
  type DragEvent,
  type ReactNode,
  type Ref,
  useEffect,
  useRef,
} from 'react'
import { useTranslation } from 'react-i18next'
import type { Format } from '../../format/format.ts'
import { useFormat } from '../../format/format-provider.tsx'
import { cx } from '../../ui/cx.ts'
import { type BlockLane, blockLanes, type TimedBlock } from './block-layout.ts'
import './day-column.css'

// Колонка дня календаря задач (тикет crm-tasks/05): задачи без времени и на несколько дней —
// строкой сверху, задачи со временем — блоками на сетке часов по длительности. Её показывает
// форма задачи справа (день ответственного) и возьмёт календарь «Задачі» (тикет crm-tasks/10).
// Колонка только рисует: какие задачи — решает тот, кто её показывает. Календарю она ещё
// отдаёт перетаскивание и клики (`actions`); форме они не нужны.

/** Задача в колонке: время — в часовом поясе проекта, как в API. */
export interface DayColumnTask {
  id: string
  subject: string
  /** null — задача без даты: в колонках дней её нет, она в списке «Без дати» календаря. */
  startDate: string | null
  startTime: string | null
  endDate: string | null
  endTime: string | null
  busy: TaskBusy
  doneAt: string | null
}

export interface DayColumnProps {
  /** День колонки, YYYY-MM-DD. */
  date: string
  /** Задачи, чей период задевает этот день. */
  tasks: readonly DayColumnTask[]
  /** Подсвеченная задача — та, что сейчас ставят или меняют в форме. */
  highlightId?: string | null
  /** Доступное имя колонки («День Олени, 10 грудня»). */
  label: string
  /** День ещё загружается. */
  loading?: boolean
  /** Календарь «Задачі»: перетаскивание и клики. Без них колонка только рисует. */
  actions?: DayColumnActions
}

/** Что календарь делает с задачами колонки. */
export interface DayColumnActions {
  /** Можно ли тащить задачу; без права записи — нельзя. */
  canDrag: (task: DayColumnTask) => boolean
  /** Задачу бросили: `time` — новое начало HH:MM, `null` — строка «без часу». */
  onDrop: (taskId: string, date: string, time: string | null) => void
  /** Клик по задаче — открыть её. */
  onOpen: (taskId: string) => void
  /** Клик по пустому месту — новая задача с этим временем; нет — пустое место не нажимается. */
  onCreate?: ((date: string, time: string | null) => void) | undefined
}

/** Тип данных перетаскивания: id задачи. */
export const TASK_DRAG_TYPE = 'application/x-alpi-task'

const HOURS = Array.from({ length: 24 }, (_, hour) => hour)
/** Сетка открывается с 8:00 — начало рабочего дня. */
const FIRST_VISIBLE_HOUR = 8
/**
 * Блок не короче одной строки текста (тикет crm-tasks/15): 30 минут — 20 px сетки (40 px в час,
 * day-column.css), а строка блока — 18 px текста и 2 px рамки. Задача на 15 минут — не полоска.
 */
const MIN_BLOCK_MINUTES = 30
/** Короче часа — время и название в одну строку с обрезкой, как в Pipedrive. */
const SHORT_BLOCK_MINUTES = 60
const DAY_MINUTES = 24 * 60

/** Без времени или на несколько дней — строкой сверху дня. */
export function isAllDay(task: DayColumnTask): boolean {
  return task.startTime === null || task.startDate !== task.endDate
}

function minutesOf(time: string): number {
  const [hours = 0, minutes = 0] = time.split(':').map(Number)
  return hours * 60 + minutes
}

/** Блок задачи на сетке в минутах суток: конец — как его рисуют (не короче MIN_BLOCK_MINUTES). */
function timedBlock(task: DayColumnTask): TimedBlock {
  const start = minutesOf(task.startTime ?? '00:00')
  const end = task.endTime === null ? start : minutesOf(task.endTime)
  return {
    id: task.id,
    start,
    end: Math.min(start + Math.max(end - start, MIN_BLOCK_MINUTES), DAY_MINUTES),
  }
}

/** Место блока на сетке: доля суток сверху, высота и дорожка среди пересекающихся задач. */
function blockStyle(block: TimedBlock, { lane, lanes }: BlockLane): CSSProperties {
  return {
    top: `${(block.start / DAY_MINUTES) * 100}%`,
    height: `${((block.end - block.start) / DAY_MINUTES) * 100}%`,
    left: `calc(${(lane / lanes) * 100}% + 2px)`,
    width: `calc(${100 / lanes}% - 4px)`,
  }
}

/** Время блока по личной настройке 24h/12h: «10:00–11:30» / «10:00 AM–11:30 AM». */
function timeText(task: DayColumnTask, format: Format): string {
  if (task.startTime === null) return ''
  const start = format.formatTime(task.startTime)
  return task.endTime ? `${start}–${format.formatTime(task.endTime)}` : start
}

/** Ячейки сетки календаря — по полчаса: начало HH:MM. */
const SLOT_MINUTES = 30
const SLOTS = Array.from({ length: DAY_MINUTES / SLOT_MINUTES }, (_, index) => {
  const minutes = index * SLOT_MINUTES
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`
})

/** Перетаскивают задачу календаря: можно бросать (id прочитается только в drop). */
export function carriesTask(event: DragEvent<HTMLElement>): boolean {
  return Array.from(event.dataTransfer.types).includes(TASK_DRAG_TYPE)
}

/** Начало полчаса под указателем: ячейка `data-time` или доля высоты сетки. */
function dropTime(event: DragEvent<HTMLElement>): string | null {
  const cell = (event.target as HTMLElement).closest<HTMLElement>('[data-time]')
  if (cell?.dataset.time) return cell.dataset.time
  const box = event.currentTarget.getBoundingClientRect()
  if (box.height <= 0) return null
  const share = Math.min(Math.max((event.clientY - box.top) / box.height, 0), 0.9999)
  return SLOTS[Math.floor(share * SLOTS.length)] ?? null
}

/**
 * Задача, которую можно открыть и перетащить. Без права (`canDrag`) задача не тащится: нет
 * `draggable`, а начатое всё же перетаскивание отменяется и не несёт id. Её берёт и месяц.
 * Плашка календаря обрезает название многоточием — полное название в `title` кнопки
 * (тикет crm-pipedrive-look/62).
 */
export function DraggableTask({
  task,
  actions,
  className,
  style,
  current = false,
  children,
}: {
  task: DayColumnTask
  actions: Pick<DayColumnActions, 'canDrag' | 'onOpen'>
  className: string
  style?: CSSProperties
  current?: boolean
  children: ReactNode
}) {
  const movable = actions.canDrag(task)
  return (
    <li
      className={cx(className, movable && 'day-column__task--movable')}
      style={style}
      aria-current={current ? 'true' : undefined}
      draggable={movable}
      onDragStart={(event) => {
        if (!movable) {
          event.preventDefault()
          return
        }
        event.dataTransfer.setData(TASK_DRAG_TYPE, task.id)
        event.dataTransfer.effectAllowed = 'move'
      }}
    >
      <button
        type="button"
        className="day-column__open"
        title={task.subject}
        onClick={() => actions.onOpen(task.id)}
      >
        {/* Текст — отдельно от кнопки: неделя обрезает его до двух строк, а кнопка остаётся во
            весь блок и открывает задачу кликом по любому месту блока. */}
        <span className="day-column__text">{children}</span>
      </button>
    </li>
  )
}

/** Что общего у частей колонки: день, его задачи, подсветка и действия календаря. */
interface DayPartProps {
  date: string
  tasks: readonly DayColumnTask[]
  highlightId?: string | null | undefined
  actions?: DayColumnActions | undefined
}

const itemClass = (task: DayColumnTask, highlightId: string | null | undefined) =>
  cx(
    'day-column__task',
    task.busy === 'free' && 'day-column__task--free',
    task.doneAt !== null && 'day-column__task--done',
    task.id === highlightId && 'day-column__task--current',
  )

/** Сетка или строка «без часу» принимает задачу. */
function dropProps(
  date: string,
  actions: DayColumnActions | undefined,
  time: (event: DragEvent<HTMLElement>) => string | null | undefined,
) {
  if (!actions) return {}
  return {
    onDragOver: (event: DragEvent<HTMLElement>) => {
      if (!carriesTask(event)) return
      event.preventDefault()
      event.dataTransfer.dropEffect = 'move'
    },
    onDrop: (event: DragEvent<HTMLElement>) => {
      const taskId = event.dataTransfer.getData(TASK_DRAG_TYPE)
      if (!taskId) return
      event.preventDefault()
      const at = time(event)
      if (at !== undefined) actions.onDrop(taskId, date, at)
    },
  }
}

/**
 * Строка «без часу»: задачи без времени и на несколько дней; у вторых время — перед темой.
 * Календарь кладёт её над прокруткой.
 */
export function DayAllDay({ date, tasks, highlightId, actions }: DayPartProps) {
  const { t } = useTranslation('tasks')
  const format = useFormat()
  const content = (task: DayColumnTask) =>
    task.startTime === null ? task.subject : <TimedSubject task={task} format={format} />
  return (
    <ul
      className={cx('day-column__all-day', actions && 'day-column__all-day--target')}
      aria-label={t('day.allDay')}
      {...dropProps(date, actions, () => null)}
    >
      {tasks.filter(isAllDay).map((task) =>
        actions ? (
          <DraggableTask
            key={task.id}
            task={task}
            actions={actions}
            className={itemClass(task, highlightId)}
            current={task.id === highlightId}
          >
            {content(task)}
          </DraggableTask>
        ) : (
          <li
            key={task.id}
            className={itemClass(task, highlightId)}
            title={task.subject}
            aria-current={task.id === highlightId ? 'true' : undefined}
          >
            {content(task)}
          </li>
        ),
      )}
    </ul>
  )
}

/** «10:00–11:30 Дзвінок». */
function TimedSubject({ task, format }: { task: DayColumnTask; format: Format }) {
  return (
    <>
      <span className="day-column__time">{timeText(task, format)}</span> {task.subject}
    </>
  )
}

/**
 * Сетка часов: задачи со временем — блоками по длительности; пересекающиеся по времени стоят
 * рядом (blockLanes). У календаря под блоками — ячейки по полчаса для клика и перетаскивания.
 */
export function DayHours({
  date,
  tasks,
  highlightId,
  actions,
  label,
  showHours = true,
  ref,
}: DayPartProps & {
  /** Имя дня для подписей ячеек («Нова задача: вівторок, 8 грудня, 15:00»). */
  label: string
  /** Подписи часов слева; в неделе календаря — только у первого дня. */
  showHours?: boolean
  ref?: Ref<HTMLDivElement>
}) {
  const { t } = useTranslation('tasks')
  const { t: tc } = useTranslation('calendar')
  const format = useFormat()
  const timed = tasks
    .filter((task) => !isAllDay(task))
    .sort((a, b) => (a.startTime ?? '').localeCompare(b.startTime ?? ''))
  const blocks = new Map(timed.map((task) => [task.id, timedBlock(task)] as const))
  const lanes = blockLanes([...blocks.values()])
  const styleOf = (task: DayColumnTask) => {
    const block = blocks.get(task.id) ?? timedBlock(task)
    return blockStyle(block, lanes.get(task.id) ?? { lane: 0, lanes: 1 })
  }
  const blockClass = (task: DayColumnTask) => {
    const block = blocks.get(task.id) ?? timedBlock(task)
    return cx(
      itemClass(task, highlightId),
      'day-column__block',
      block.end - block.start < SHORT_BLOCK_MINUTES && 'day-column__block--short',
    )
  }

  return (
    <div
      className={cx(
        'day-column__grid',
        format.settings.timeFormat === '12h' && 'day-column__grid--12h',
        !showHours && 'day-column__grid--no-hours',
      )}
      ref={ref}
    >
      {showHours && (
        <div className="day-column__hours" aria-hidden="true">
          {HOURS.map((hour) => (
            <span key={hour} className="day-column__hour">
              {format.formatTime(`${String(hour).padStart(2, '0')}:00`)}
            </span>
          ))}
        </div>
      )}
      {/* Полоса задач: снизу — ячейки по полчаса (клик и перетаскивание), сверху — блоки. */}
      <div
        className="day-column__lane"
        {...dropProps(date, actions, (event) => dropTime(event) ?? undefined)}
      >
        {actions && (
          <div className="day-column__slots">
            {SLOTS.map((time) =>
              actions.onCreate ? (
                <button
                  key={time}
                  type="button"
                  tabIndex={-1}
                  className="day-column__slot"
                  data-time={time}
                  aria-label={tc('slot', { date: label, time: format.formatTime(time) })}
                  onClick={() => actions.onCreate?.(date, time)}
                />
              ) : (
                <div key={time} className="day-column__slot" data-time={time} />
              ),
            )}
          </div>
        )}
        <ul className="day-column__timed" aria-label={t('day.timed')}>
          {timed.map((task) => {
            const content = <TimedSubject task={task} format={format} />
            return actions ? (
              <DraggableTask
                key={task.id}
                task={task}
                actions={actions}
                className={blockClass(task)}
                style={styleOf(task)}
                current={task.id === highlightId}
              >
                {content}
              </DraggableTask>
            ) : (
              <li
                key={task.id}
                className={blockClass(task)}
                style={styleOf(task)}
                title={task.subject}
                aria-current={task.id === highlightId ? 'true' : undefined}
              >
                {content}
              </li>
            )
          })}
        </ul>
      </div>
    </div>
  )
}

/**
 * Колонка дня целиком: строка «без часу» и своя прокрутка часов — так её показывает форма
 * задачи. Календарь «Задачі» собирает день из DayAllDay и DayHours сам: строки «без часу» всех
 * дней — над общей прокруткой часов.
 */
export function DayColumn({
  date,
  tasks,
  highlightId,
  label,
  loading = false,
  actions,
}: DayColumnProps) {
  const { t } = useTranslation('tasks')
  const grid = useRef<HTMLDivElement>(null)

  // Сетка прокручена к началу рабочего дня один раз — дальше её листает пользователь.
  useEffect(() => {
    const element = grid.current
    if (element) element.scrollTop = (element.scrollHeight / 24) * FIRST_VISIBLE_HOUR
  }, [])

  return (
    <section className="day-column" aria-label={label} aria-busy={loading} data-date={date}>
      <DayAllDay date={date} tasks={tasks} highlightId={highlightId} actions={actions} />
      <DayHours
        date={date}
        tasks={tasks}
        highlightId={highlightId}
        actions={actions}
        label={label}
        ref={grid}
      />
      {loading ? (
        <p className="day-column__note">{t('day.loading')}</p>
      ) : (
        tasks.length === 0 && <p className="day-column__note">{t('day.empty')}</p>
      )}
    </section>
  )
}
