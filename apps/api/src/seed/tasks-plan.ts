import type { TaskBusy, TaskPriority, TaskResult } from '@alpi/shared'
import { addDays, type IsoDate, todayIn } from '../rates/dates.ts'
import { STARTER_TASK_TYPES } from '../task-types/starter.ts'
import type { PlannedContact, PlannedDeal, ProjectPlan } from './plan.ts'
import type { Random } from './random.ts'

// Задачи эпика crm-tasks для pnpm seed (тикет crm-tasks/12) — чистая функция от плана проекта,
// генератора с зерном и «сейчас»: при тех же зерне и дате — те же задачи в любой час, от часа
// зависят только их дата и время. Пишет tasks-store.ts прямой вставкой служебной ролью, как
// сделки (store.ts), без событий.
//
// - У ~70 % открытых сделок — 1–3 невыполненные задачи стартовых типов (22 типа владельца,
//   task-types/starter.ts). Первая задача сделки задаёт метку «следующая задача»: просрочена,
//   сегодня (со временем позже «сейчас» или на день) или будущая (в том числе на несколько
//   дней); остальные — будущие, метку не меняют. Остальные ~30 % — без невыполненных задач
//   (жёлтый ⚠).
// - Выполненные задачи с «Результат» в прошлом — у части открытых и закрытых сделок, для истории.
// - Ответственный — ответственный сделки (пользователи seed по их командам), у сделки из общей
//   очереди — участник проекта. Часть задач привязана к контакту или организации без сделки.
// - У `focus` (в ALPI — seed.manager02@example.com) — задача сегодня через 20 минут после «сейчас»
//   и задачи на каждый день этой недели для календаря; прошедшие дни — выполненные.
// - Две задачи без даты (тикет crm-tasks/16) там же, где `focus`: у сделки без других задач — метка
//   «є задача без дати» — и у `focus` без сделки. Генератор для них не трогается: остальные задачи те же.
//
// Дата и время — в часовом поясе проекта (у проектов seed — по умолчанию Europe/Kyiv); время —
// 'HH:MM', без секунд. Ключи задач (`task-…`) стабильны: по ним повторный запуск находит
// созданное (external_link, как у сделок), а задачи на «сегодня» новой даты не досоздаются.

/** Часовой пояс проектов seed: значение по умолчанию project.timezone (0001_project_isolation). */
export const SEED_TIMEZONE = 'Europe/Kyiv'

export interface PlannedTask {
  key: string
  /** Название стартового типа (task-types/starter.ts). */
  typeName: string
  subject: string
  /** null — задача без даты: тогда пусты и конец, и время. */
  startDate: IsoDate | null
  /** 'HH:MM'; null — задача на день. */
  startTime: string | null
  endDate: IsoDate | null
  endTime: string | null
  priority: TaskPriority | null
  busy: TaskBusy
  note: string | null
  ownerKey: string
  dealKey: string | null
  organizationKey: string | null
  contactKeys: string[]
  /** Выполнена: когда и с каким результатом; null — открыта. */
  done: { at: Date; result: TaskResult } | null
}

export interface TasksPlan {
  tasks: PlannedTask[]
}

export function emptyTasks(): TasksPlan {
  return { tasks: [] }
}

export interface TasksProfile {
  now: Date
  /** Пользователь с задачей «через 20 минут» и задачами недели; null — нет такого. */
  focusUserKey: string | null
}

/** Доля открытых сделок с невыполненными задачами (остальные — жёлтый ⚠). */
const WITH_TASKS = 0.7
/** Метка сделки с задачами: просрочена, сегодня, будущая — веса. */
const STATE_WEIGHTS = [35, 25, 40] as const
/** Через сколько минут после «сейчас» начинается задача-напоминание `focus`. */
export const FOCUS_SOON_MINUTES = 20

type TypeInfo = (typeof STARTER_TASK_TYPES)[number]

/** Результаты по значку типа: звонок, встреча, прочее. */
function resultsFor(type: TypeInfo): readonly TaskResult[] {
  if (type.icon === 'call') return ['connected', 'voicemail', 'no_answer']
  if (type.icon === 'meeting') return ['completed', 'no_show', 'rescheduled', 'cancelled']
  return ['completed', 'rescheduled', 'cancelled']
}

const NOTES = [
  'Уточнити бюджет і терміни.',
  'Надіслати посилання на ефір після розмови.',
  'Клієнт просив набрати після обіду.',
  'Підготувати рахунок.',
] as const

/** Дата и минуты от полуночи момента `at` в поясе `timezone`. */
export function localParts(timezone: string, at: Date): { date: IsoDate; minutes: number } {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(at)
  const part = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0)
  return { date: todayIn(timezone, at), minutes: part('hour') * 60 + part('minute') }
}

function hhmm(minutes: number): string {
  const h = Math.floor(minutes / 60)
  const m = minutes % 60
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`
}

interface Slot {
  startDate: IsoDate
  startTime: string | null
  endDate: IsoDate
  endTime: string | null
}

/** Задача на день или несколько дней. */
function allDay(startDate: IsoDate, days = 1): Slot {
  return { startDate, startTime: null, endDate: addDays(startDate, days - 1), endTime: null }
}

/** Задача со временем в пределах одного дня: начало в минутах от полуночи и длительность. */
function timed(date: IsoDate, start: number, duration: number): Slot {
  return { startDate: date, startTime: hhmm(start), endDate: date, endTime: hhmm(start + duration) }
}

/**
 * Слот, который заканчивается после 23:59 того же дня, — задача на день: поздно вечером время
 * позже «сейчас» до полуночи не помещается.
 */
function fitDay(slot: Slot): Slot {
  return slot.endTime !== null && slot.endTime > '23:59' ? allDay(slot.startDate) : slot
}

/** Слот рабочего дня: 9:00–18:30 с шагом 30 минут, 15–60 минут. */
function workSlot(random: Random, date: IsoDate): Slot {
  if (random.chance(0.3)) return allDay(date)
  return timed(date, random.int(18, 37) * 30, random.pick([15, 30, 60]))
}

/**
 * Добавляет задачи проекту `plan` (люди, сделки и участники уже в плане). Генератор — свой:
 * люди, сделки, приём и история при том же зерне не меняются.
 */
export function addTasks(plan: ProjectPlan, random: Random, profile: TasksProfile): void {
  const { now } = profile
  const today = todayIn(SEED_TIMEZONE, now)
  const nowMinutes = localParts(SEED_TIMEZONE, now).minutes
  const memberKeys = plan.members.map((m) => m.userKey)
  if (memberKeys.length === 0) return
  const contacts = new Map(plan.contacts.map((c) => [c.key, c]))
  const organizations = new Map(plan.organizations.map((o) => [o.key, o]))
  const tasks = plan.tasks.tasks
  const nameOf = (contact: PlannedContact | undefined) =>
    contact ? `${contact.firstName} ${contact.lastName}` : null

  function task(
    key: string,
    slot: Slot,
    links: Pick<PlannedTask, 'ownerKey' | 'dealKey' | 'organizationKey' | 'contactKeys'>,
    about: string | null,
    done: boolean,
    type: TypeInfo = random.pick(STARTER_TASK_TYPES),
  ): PlannedTask {
    const planned: PlannedTask = {
      key,
      typeName: type.name,
      subject: about ? `${type.name} — ${about}` : type.name,
      ...fitDay(slot),
      priority: random.pick([null, null, 'low', 'medium', 'high'] as const),
      // По слоту до fitDay: иначе число обращений к генератору зависело бы от часа запуска, и
      // повторный seed вечером создавал бы задачи с другими ключами.
      busy: slot.startTime === null && random.chance(0.5) ? 'free' : 'busy',
      note: random.chance(0.2) ? random.pick(NOTES) : null,
      ...links,
      done: null,
    }
    if (done) {
      // Выполнена в конце дня начала (или в тот же час — у задачи со временем), не позже «сейчас».
      const at = new Date(
        Math.min(
          now.getTime() - 60_000,
          Date.parse(`${slot.endDate}T${slot.endTime ?? '17:00'}:00Z`) +
            random.int(0, 120) * 60_000,
        ),
      )
      planned.done = { at, result: random.pick(resultsFor(type)) }
    }
    tasks.push(planned)
    return planned
  }

  /** Слот, задающий метку сделки: просрочена, сегодня или будущая. */
  function labelSlot(state: number): Slot {
    if (state === 0) {
      const start = addDays(today, -random.int(1, 10))
      // Часть просроченных — на несколько дней, закончившихся вчера или раньше.
      return random.chance(0.2) ? allDay(addDays(start, -1), 2) : workSlot(random, start)
    }
    if (state === 1) {
      // Сегодня: со временем позже «сейчас» (иначе задача уже просрочена) или на день. Время
      // может уйти за полночь — такую задачу `task` ставит на день (fitDay).
      const start = (Math.ceil((nowMinutes + 30) / 30) + random.int(0, 4)) * 30
      const duration = random.pick([15, 30, 60])
      return random.chance(0.35) ? allDay(today) : timed(today, start, duration)
    }
    const start = addDays(today, random.int(1, 14))
    return random.chance(0.2) ? allDay(start, random.int(2, 4)) : workSlot(random, start)
  }

  const ownerOf = (deal: PlannedDeal) => deal.ownerKey ?? random.pick(memberKeys)
  const dealLinks = (
    deal: PlannedDeal,
    ownerKey: string,
  ): Pick<PlannedTask, 'ownerKey' | 'dealKey' | 'organizationKey' | 'contactKeys'> => ({
    ownerKey,
    dealKey: deal.key,
    organizationKey: deal.organizationKey,
    contactKeys: deal.contactKey === null ? [] : [deal.contactKey],
  })

  for (const deal of plan.deals) {
    const about = nameOf(contacts.get(deal.contactKey ?? '')) ?? deal.title
    if (deal.status === 'open' && !deal.archived && random.chance(WITH_TASKS)) {
      const ownerKey = ownerOf(deal)
      const state = random.weighted(STATE_WEIGHTS)
      const n = random.int(1, 3)
      for (let i = 0; i < n; i++) {
        // Первая задаёт метку, остальные — будущие и позже неё.
        const slot =
          i === 0 ? labelSlot(state) : workSlot(random, addDays(today, random.int(15, 30) + i))
        task(`task-${deal.key}-${i + 1}`, slot, dealLinks(deal, ownerKey), about, false)
      }
    }
    // Выполненные — для истории: у части открытых сделок и у закрытых.
    if (random.chance(deal.status === 'open' ? 0.3 : 0.5)) {
      const ownerKey = ownerOf(deal)
      const n = random.int(1, 2)
      for (let i = 0; i < n; i++) {
        const slot = workSlot(random, addDays(today, -random.int(1, 90)))
        task(`task-${deal.key}-done-${i + 1}`, slot, dealLinks(deal, ownerKey), about, true)
      }
    }
  }

  // Задачи контактов и организаций без сделки.
  const contactCount = Math.min(
    plan.contacts.length,
    Math.max(3, Math.round(plan.contacts.length * 0.03)),
  )
  for (let i = 0; i < contactCount; i++) {
    const contact = random.pick(plan.contacts)
    const done = random.chance(0.3)
    const date = addDays(today, done ? -random.int(1, 30) : random.int(-3, 10))
    task(
      `task-contact-${String(i + 1).padStart(3, '0')}`,
      workSlot(random, date),
      {
        ownerKey: random.pick(memberKeys),
        dealKey: null,
        organizationKey: contact.organizationKey,
        contactKeys: [contact.key],
      },
      nameOf(contact),
      done,
    )
  }
  const orgCount = Math.min(
    plan.organizations.length,
    Math.max(2, Math.round(plan.organizations.length * 0.05)),
  )
  for (let i = 0; i < orgCount; i++) {
    const organization = random.pick(plan.organizations)
    task(
      `task-organization-${String(i + 1).padStart(3, '0')}`,
      workSlot(random, addDays(today, random.int(-3, 10))),
      {
        ownerKey: random.pick(memberKeys),
        dealKey: null,
        organizationKey: organization.key,
        contactKeys: [],
      },
      organizations.get(organization.key)?.name ?? null,
      false,
    )
  }

  const focus = profile.focusUserKey
  if (focus && memberKeys.includes(focus)) {
    addFocus(focus)
    addUndated(focus)
  }

  /** Две задачи без даты: у сделки, где других задач нет, и у `focus` без сделки. */
  function addUndated(ownerKey: string) {
    const planned = new Set(tasks.map((t) => t.dealKey))
    const free = plan.deals.filter(
      (d) => d.status === 'open' && !d.archived && d.ownerKey !== null && !planned.has(d.key),
    )
    // Последняя из них, и не единственная у своего ответственного: метка «немає задач» у него остаётся.
    const deal = free.findLast((d) => free.filter((x) => x.ownerKey === d.ownerKey).length > 1)
    const undated = (key: string, subject: string, links: ReturnType<typeof dealLinks>) =>
      tasks.push({
        key,
        typeName: 'Задача',
        subject,
        startDate: null,
        startTime: null,
        endDate: null,
        endTime: null,
        priority: null,
        busy: 'busy',
        note: null,
        ...links,
        done: null,
      })
    const own = { ownerKey, dealKey: null, organizationKey: null, contactKeys: [] }
    undated(
      'task-undated-1',
      'Задача — надіслати добірку уроків, коли буде час',
      deal ? dealLinks(deal, deal.ownerKey ?? ownerKey) : own,
    )
    undated('task-undated-2', 'Задача — переглянути шаблони листів', own)
  }

  /** Задача через 20 минут и неделя календаря у `focus`. */
  function addFocus(ownerKey: string) {
    const focusDeals = plan.deals.filter(
      (d) => d.ownerKey === ownerKey && d.status === 'open' && !d.archived,
    )
    const links = (i: number) => {
      const deal = focusDeals.length > 0 ? focusDeals[i % focusDeals.length] : undefined
      return deal
        ? dealLinks(deal, ownerKey)
        : { ownerKey, dealKey: null, organizationKey: null, contactKeys: [] }
    }
    const about = (i: number) => {
      const deal = focusDeals.length > 0 ? focusDeals[i % focusDeals.length] : undefined
      return deal ? (nameOf(contacts.get(deal.contactKey ?? '')) ?? deal.title) : null
    }
    const call = STARTER_TASK_TYPES.find((t) => t.name === 'Звонок 📞')
    if (!call) throw new Error('нет стартового типа «Звонок 📞»')
    // Через 20 минут, на полчаса: напоминание за 15 минут приходит вскоре после seed.
    const soon = new Date(now.getTime() + FOCUS_SOON_MINUTES * 60_000)
    const start = localParts(SEED_TIMEZONE, soon)
    const end = localParts(SEED_TIMEZONE, new Date(soon.getTime() + 30 * 60_000))
    task(
      'task-focus-soon',
      {
        startDate: start.date,
        startTime: hhmm(start.minutes),
        endDate: end.date,
        endTime: hhmm(end.minutes),
      },
      links(0),
      about(0),
      false,
      call,
    )
    // Неделя с понедельника: прошедшие дни — выполненные, сегодня и дальше — открытые. У
    // выполненных случайных чисел больше, поэтому от дня недели (не от часа) зависят задачи
    // проекта, который план заполняет следующим тем же генератором.
    const weekday = (new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7
    const monday = addDays(today, -weekday)
    let n = 0
    for (let day = 0; day < 7; day++) {
      const date = addDays(monday, day)
      const past = date < today
      const slots = [timed(date, (9 + (day % 4) * 2) * 60, 60)]
      if (day % 2 === 0) slots.push(allDay(date))
      for (const slot of slots) {
        // Сегодняшняя задача со временем, которое уже прошло, — просроченная: так и задумано,
        // в календаре недели есть и такая.
        n++
        task(`task-focus-week-${n}`, slot, links(n), about(n), past)
      }
    }
    // Задача на несколько дней: завтра и послезавтра.
    n++
    task(`task-focus-week-${n}`, allDay(addDays(today, 1), 2), links(n), about(n), false)
  }
}
