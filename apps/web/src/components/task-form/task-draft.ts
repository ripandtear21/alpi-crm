import type { TaskBusy, TaskPriority } from '@alpi/shared'
import { ownClock, toProject, toViewer, type Zones } from '../../format/zones.ts'
import type { Task, TaskChange, TaskInput, TaskLinkRef, TaskLinks } from './tasks-api.ts'

// Черновик формы задачи и его перевод в тело запроса. Дата — YYYY-MM-DD, время — HH:MM часами того,
// кто вводит (тикет crm-build/35); в запрос они уходят часами проекта (`requestOf`). Длительность
// считаем «наивно» (через UTC), без поясов — иначе переход на летнее время сдвигал бы конец задачи
// на час. Пустое время — задача на день:
// в запрос уходит null, а не 00:00. Пустая дата начала — задача без даты (тикет crm-tasks/16): в
// запрос уходят null и конец, и время, а в черновике они остаются — вернули дату, вернулись и они.

/** Длительность по умолчанию, когда у задачи появляется время начала. */
export const DEFAULT_DURATION_MINUTES = 30

/** Варианты «тривалості» в минутах (как в Pipedrive). */
export const DURATION_OPTIONS = [15, 30, 45, 60, 90, 120, 180, 240, 480] as const

export interface TaskDraft {
  typeId: string
  subject: string
  /** '' — задача без даты. */
  startDate: string
  /** '' — задача на день. */
  startTime: string
  endDate: string
  /** '' — без времени конца. */
  endTime: string
  priority: TaskPriority | ''
  busy: TaskBusy
  note: string
  location: string
  ownerId: string
  deal: TaskLinkRef | null
  contacts: TaskLinkRef[]
  organization: TaskLinkRef | null
  done: boolean
  /** Код из справочника результатов; '' — не указан. */
  result: string
}

const pad = (value: number, digits = 2) => String(value).padStart(digits, '0')

/** Дата YYYY-MM-DD как полночь UTC; кривая — null. */
function parseDay(date: string): Date | null {
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date)
  // Не Date.UTC: он читает год 26 как 1926.
  const at = new Date(0)
  if (day) at.setUTCFullYear(Number(day[1]), Number(day[2]) - 1, Number(day[3]))
  return day ? at : null
}

function formatDay(at: Date): string {
  return `${pad(at.getUTCFullYear(), 4)}-${pad(at.getUTCMonth() + 1)}-${pad(at.getUTCDate())}`
}

/**
 * Следующий рабочий день после даты (окно «Запланувати наступну задачу»): после пятницы,
 * субботы и воскресенья — понедельник. Праздники не учитываются.
 */
export function nextWorkingDay(date: string): string {
  const at = parseDay(date)
  if (!at) return date
  do {
    at.setUTCDate(at.getUTCDate() + 1)
  } while (at.getUTCDay() === 0 || at.getUTCDay() === 6)
  return formatDay(at)
}

/** Через `days` рабочих дней после даты: 0 — сама дата, даже в выходной; 5 — через неделю. */
export function addWorkingDays(date: string, days: number): string {
  let day = date
  for (let left = days; left > 0; left -= 1) day = nextWorkingDay(day)
  return day
}

/** Та же дата через `months` месяцев; дня нет в том месяце (31-е, 29 февраля) — последний день. */
export function addMonths(date: string, months: number): string {
  const at = parseDay(date)
  if (!at) return date
  const day = at.getUTCDate()
  at.setUTCDate(1)
  at.setUTCMonth(at.getUTCMonth() + months)
  const last = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 0)).getUTCDate()
  at.setUTCDate(Math.min(day, last))
  return formatDay(at)
}

/** Минуты от начала эпохи для «наивных» даты и времени; кривое значение — null. */
function toMinutes(date: string, time: string): number | null {
  const day = parseDay(date)
  const clock = /^(\d{2}):(\d{2})$/.exec(time === '' ? '00:00' : time)
  if (!day || !clock) return null
  return day.getTime() / 60_000 + Number(clock[1]) * 60 + Number(clock[2])
}

function fromMinutes(total: number): { date: string; time: string } {
  const at = new Date(total * 60_000)
  return {
    date: formatDay(at),
    time: `${pad(at.getUTCHours())}:${pad(at.getUTCMinutes())}`,
  }
}

/** Длительность задачи на время в минутах; без времени начала или конца — null. */
export function durationOf(draft: TaskDraft): number | null {
  if (draft.startTime === '' || draft.endTime === '') return null
  const start = toMinutes(draft.startDate, draft.startTime)
  const end = toMinutes(draft.endDate, draft.endTime)
  return start === null || end === null ? null : end - start
}

/** Конец через `minutes` после начала. */
export function withDuration(draft: TaskDraft, minutes: number): TaskDraft {
  const start = toMinutes(draft.startDate, draft.startTime)
  if (start === null || draft.startTime === '') return draft
  const end = fromMinutes(start + minutes)
  return { ...draft, endDate: end.date, endTime: end.time }
}

/** Промежуток от начала до конца в минутах (у задачи на день — в целых днях). */
function spanOf(draft: TaskDraft): number {
  const start = toMinutes(draft.startDate, draft.startTime)
  const end = toMinutes(draft.endDate, draft.endTime === '' ? draft.startTime : draft.endTime)
  if (start === null || end === null || end < start) return 0
  return end - start
}

/** Новая дата начала: задача переезжает целиком, длительность та же. */
export function withStartDate(draft: TaskDraft, startDate: string): TaskDraft {
  const span = spanOf(draft)
  const next = { ...draft, startDate }
  const start = toMinutes(startDate, draft.startTime)
  if (start === null) return { ...next, endDate: startDate }
  return { ...next, endDate: fromMinutes(start + span).date }
}

/**
 * Новое время начала: пусто — задача на день (без времени конца); было время — конец
 * переезжает с той же длительностью; не было — конец через DEFAULT_DURATION_MINUTES.
 */
export function withStartTime(draft: TaskDraft, startTime: string): TaskDraft {
  if (startTime === '') return { ...draft, startTime: '', endTime: '' }
  const duration = durationOf(draft)
  const next = { ...draft, startTime }
  if (duration !== null && duration >= 0) return withDuration(next, duration)
  // Конец задачи на несколько дней без времени — та же дата конца, время — как у начала.
  if (draft.endDate !== draft.startDate) return { ...next, endTime: startTime }
  return withDuration(next, DEFAULT_DURATION_MINUTES)
}

/** Конец раньше начала — форма не отправляет такую задачу. */
export function endsBeforeStart(draft: TaskDraft): boolean {
  if (draft.endDate < draft.startDate) return true
  const duration = durationOf(draft)
  return duration !== null && duration < 0
}

const textOrNull = (value: string) => (value.trim() === '' ? null : value.trim())

/** Тело запроса из черновика; дата и время — как введены. */
export function toInput(draft: TaskDraft): TaskInput {
  const startDate = draft.startDate === '' ? null : draft.startDate
  const startTime = startDate === null || draft.startTime === '' ? null : draft.startTime
  return {
    typeId: draft.typeId,
    subject: textOrNull(draft.subject),
    startDate,
    startTime,
    endDate: startDate === null || draft.endDate === '' ? startDate : draft.endDate,
    endTime: startTime !== null && draft.endTime !== '' ? draft.endTime : null,
    priority: draft.priority === '' ? null : draft.priority,
    busy: draft.busy,
    note: textOrNull(draft.note),
    location: textOrNull(draft.location),
    ownerId: draft.ownerId,
    dealId: draft.deal?.id ?? null,
    organizationId: draft.organization?.id ?? null,
    contactIds: draft.contacts.map((contact) => contact.id),
  }
}

/**
 * Тело запроса из черновика: дата и время — часами проекта. `zones` — пояса, с которыми форма
 * открылась. Начало или конец, которых не трогали, — как в сохранённой задаче `stored`, без перевода
 * туда и обратно: иначе повторное сохранение в повторный час осени сдвигало бы время.
 */
export function requestOf(draft: TaskDraft, stored: Task | undefined, zones: Zones): TaskInput {
  const typed = toInput(draft)
  const sent = toProject(typed, zones)
  if (!stored || !ownClock(zones)) return sent
  const seen = toViewer(stored, zones)
  const sameStart = typed.startDate === seen.startDate && typed.startTime === seen.startTime
  // Без времени конца его момент задаёт время начала.
  const sameEnd =
    typed.endDate === seen.endDate &&
    typed.endTime === seen.endTime &&
    (typed.endTime !== null || sameStart)
  const { startDate, startTime } = sameStart ? stored : sent
  const { endDate, endTime } = sameEnd ? stored : sent
  // Тронутое и прежнее могли попасть в разные половины повторного часа.
  const reversed = `${endDate}T${endTime ?? startTime}` < `${startDate}T${startTime}`
  return reversed ? sent : { ...sent, startDate, startTime, endDate, endTime }
}

/** Тело запроса, равное сохранённой задаче: с ним сравнивается черновик при изменении. */
export function inputOf(task: Task): TaskInput {
  return {
    typeId: task.typeId,
    subject: task.subject,
    startDate: task.startDate,
    startTime: task.startTime,
    endDate: task.endDate,
    endTime: task.endTime,
    priority: task.priority,
    busy: task.busy,
    note: task.note,
    location: task.location,
    ownerId: task.ownerId,
    dealId: task.dealId,
    organizationId: task.organizationId,
    contactIds: task.contactIds,
  }
}

/** Только изменённые поля: PATCH не трогает остальное (и не «передаёт» задачу тому же). */
export function changedFields(before: TaskInput, after: TaskInput): TaskChange {
  const change: Record<string, unknown> = {}
  for (const key of Object.keys(after) as (keyof TaskInput)[]) {
    if (JSON.stringify(before[key]) !== JSON.stringify(after[key])) change[key] = after[key]
  }
  return change as TaskChange
}

/** Черновик сохранённой задачи. */
export function draftOf(task: Task, links: TaskLinks): TaskDraft {
  return {
    typeId: task.typeId,
    subject: task.subject,
    startDate: task.startDate ?? '',
    startTime: task.startTime ?? '',
    endDate: task.endDate ?? '',
    endTime: task.endTime ?? '',
    priority: task.priority ?? '',
    busy: task.busy,
    note: task.note ?? '',
    location: task.location ?? '',
    ownerId: task.ownerId,
    deal: links.deal,
    contacts: links.contacts,
    organization: links.organization,
    done: task.doneAt !== null,
    result: task.result ?? '',
  }
}

/** Черновик новой задачи: на день, сегодня, «зайнято». */
export function newDraft(fields: {
  /** «Сегодня» смотрящего, YYYY-MM-DD: день новой задачи, если `startDate` не задан. */
  today: string
  typeId: string
  ownerId: string
  links: TaskLinks
  startDate?: string | undefined
  startTime?: string | null | undefined
  endDate?: string | undefined
  endTime?: string | null | undefined
}): TaskDraft {
  const startDate = fields.startDate ?? fields.today
  const base: TaskDraft = {
    typeId: fields.typeId,
    subject: '',
    startDate,
    startTime: '',
    endDate: fields.endDate ?? startDate,
    endTime: '',
    priority: '',
    busy: 'busy',
    note: '',
    location: '',
    ownerId: fields.ownerId,
    deal: fields.links.deal,
    contacts: fields.links.contacts,
    organization: fields.links.organization,
    done: false,
    result: '',
  }
  if (!fields.startTime) return base
  const timed = withStartTime(base, fields.startTime)
  return fields.endTime ? { ...timed, endTime: fields.endTime } : timed
}
