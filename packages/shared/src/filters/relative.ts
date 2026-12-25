import type { ConditionEntity, FilterOperator } from './index.ts'

// Относительные даты в условиях фильтра (тикет crm-filters/13; .scratch/crm-filters/spec.md,
// «Относительные даты»; docs/adr/0007-otnositelnye-daty-v-filtrakh.md). Значение условия по дате
// — момент ISO, как раньше, или правило: оно хранится как правило и считается в момент запроса в
// поясе того, кто смотрит, а без личного пояса — в поясе проекта (тикет crm-build/34). Сохранённый
// фильтр «створено сьогодні» завтра показывает завтрашние сделки.
//
// Правило — промежуток дней `[начало, конец)` (relativeDayRange) или момент (`now`, `rotting`).
// Операторы промежутка: `eq` — внутри, `neq` — вне, `lt` — раньше начала, `lte` — раньше конца,
// `gt` — не раньше конца, `gte` — не раньше начала. У момента — сравнения с ним (`<`, `≤`, `>`,
// `≥`), «є» и «не є» нет. Перевод дней в моменты по поясу и SQL — apps/api/src/filters.

/** Периоды: день, неделя (с понедельника), месяц, квартал (календарный), год и открытые. */
export const RELATIVE_PERIODS = [
  'today',
  'yesterday',
  'tomorrow',
  'this_week',
  'last_week',
  'next_week',
  'this_month',
  'last_month',
  'next_month',
  'this_quarter',
  'last_quarter',
  'next_quarter',
  'this_year',
  'last_year',
  'next_year',
  /** «До сьогодні»: всё раньше сегодняшнего дня. */
  'before_today',
  /** «Сьогодні або пізніше». */
  'today_or_later',
  /** «До завтра»: сегодня и раньше. */
  'before_tomorrow',
  /** «Завтра або пізніше». */
  'tomorrow_or_later',
] as const
export type RelativePeriod = (typeof RELATIVE_PERIODS)[number]

/**
 * День N дней, недель или месяцев назад (вперёд) и наибольшее N. «N місяців тому» — тот же день
 * месяца; 31-е в коротком месяце — его последний день.
 */
export const RELATIVE_OFFSET_LIMITS = {
  days_ago: 3650,
  weeks_ago: 520,
  months_ago: 120,
  days_ahead: 3650,
  weeks_ahead: 520,
  months_ahead: 120,
} as const
export type RelativeOffset = keyof typeof RELATIVE_OFFSET_LIMITS

/**
 * Моменты: «зараз» и «час неактивності» — сейчас минус срок неактивности этапа сделки
 * (`stage.rotting_days`); только в фильтре сделок, у сделки на этапе без срока условие ложно.
 */
export const RELATIVE_MOMENTS = ['now', 'rotting'] as const
export type RelativeMoment = (typeof RELATIVE_MOMENTS)[number]

export type RelativeDate =
  | { relative: RelativePeriod }
  | { relative: RelativeOffset; n: number }
  | { relative: RelativeMoment }

/** Правило-промежуток дней (не момент). */
export type RelativeDayRule = Exclude<RelativeDate, { relative: RelativeMoment }>

/** Дата ГГГГ-ММ-ДД. */
export type IsoDay = string

/**
 * Промежуток дней `[start, end)`: `start` — первый день, `end` — день после последнего. null —
 * без края («до сьогодні» — без начала, «сьогодні або пізніше» — без конца).
 */
export interface DayRange {
  start: IsoDay | null
  end: IsoDay | null
}

/** Операторы, с которыми значение может быть относительной датой. */
export const RELATIVE_DATE_OPERATORS: readonly FilterOperator[] = [
  'eq',
  'neq',
  'lt',
  'lte',
  'gt',
  'gte',
]

/** Значение — относительная дата (форма уже проверена readRelativeDate). */
export function isRelativeDate(value: unknown): value is RelativeDate {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && 'relative' in value
}

/** Правило — момент (`now`, `rotting`), а не промежуток дней. */
export function isRelativeMoment(value: RelativeDate): value is { relative: RelativeMoment } {
  return (RELATIVE_MOMENTS as readonly string[]).includes(value.relative)
}

export type RelativeDateRead =
  | { ok: true; value: RelativeDate }
  /** `path` — от значения условия: '' (само значение), '.relative', '.n', '.<лишний ключ>'. */
  | { ok: false; path: string; message: string }

/**
 * Проверяет относительную дату `value` условия с оператором `op` в фильтре списка `entity` и
 * приводит к единому виду (только ключи `relative` и, у дня N назад/вперёд, `n`).
 */
export function readRelativeDate(
  entity: ConditionEntity,
  op: FilterOperator,
  value: Record<string, unknown>,
): RelativeDateRead {
  const fail = (path: string, message: string): RelativeDateRead => ({ ok: false, path, message })
  for (const key of Object.keys(value)) {
    if (key !== 'relative' && key !== 'n') return fail(`.${key}`, 'неизвестное поле правила')
  }
  const rule = value.relative
  if (typeof rule !== 'string') return fail('.relative', 'ожидается правило относительной даты')
  if (isOffset(rule)) {
    const { n } = value
    const max = RELATIVE_OFFSET_LIMITS[rule]
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > max) {
      return fail('.n', `ожидается целое число от 1 до ${max}`)
    }
    return { ok: true, value: { relative: rule, n } }
  }
  const period = (RELATIVE_PERIODS as readonly string[]).includes(rule)
  const moment = (RELATIVE_MOMENTS as readonly string[]).includes(rule)
  if (!period && !moment) return fail('.relative', 'неизвестное правило относительной даты')
  if (value.n !== undefined) return fail('.n', 'у правила нет числа')
  if (rule === 'rotting' && entity !== 'deals') {
    return fail('.relative', '«час неактивності» — только в фильтре сделок')
  }
  if (moment && (op === 'eq' || op === 'neq')) return fail('', 'у момента нет «є» и «не є»')
  return { ok: true, value: { relative: rule as RelativePeriod | RelativeMoment } }
}

function isOffset(rule: string): rule is RelativeOffset {
  return Object.hasOwn(RELATIVE_OFFSET_LIMITS, rule)
}

// Даты — полночь UTC: в UTC нет перехода на летнее время, сутки всегда 24 часа. Пояс проекта
// здесь не нужен: `today` уже дата в нём, а промежуток — целые дни.

function utc(day: IsoDay): Date {
  return new Date(`${day}T00:00:00Z`)
}

function format(date: Date): IsoDay {
  return date.toISOString().slice(0, 10)
}

function addDays(day: IsoDay, days: number): IsoDay {
  const date = utc(day)
  date.setUTCDate(date.getUTCDate() + days)
  return format(date)
}

/** Тот же день через `months` месяцев; нет такого дня в месяце — его последний день. */
function addMonths(day: IsoDay, months: number): IsoDay {
  const date = utc(day)
  const total = date.getUTCFullYear() * 12 + date.getUTCMonth() + months
  const year = Math.floor(total / 12)
  const month = total - year * 12
  const last = new Date(Date.UTC(year, month + 1, 0)).getUTCDate()
  return format(new Date(Date.UTC(year, month, Math.min(date.getUTCDate(), last))))
}

/** Промежуток `[start, start + months)`. */
function months(start: IsoDay, count: number): DayRange {
  return { start, end: addMonths(start, count) }
}

/** Промежуток правила `rule` при сегодняшней дате `today` (у того, кто смотрит). */
export function relativeDayRange(rule: RelativeDayRule, today: IsoDay): DayRange {
  const day = (offset: number): DayRange => ({
    start: addDays(today, offset),
    end: addDays(today, offset + 1),
  })
  // Понедельник этой недели, первое число месяца, квартала, года.
  const week = addDays(today, -((utc(today).getUTCDay() + 6) % 7))
  const month = `${today.slice(0, 7)}-01`
  const quarter = addMonths(month, -(utc(today).getUTCMonth() % 3))
  const year = `${today.slice(0, 4)}-01-01`
  switch (rule.relative) {
    case 'today':
      return day(0)
    case 'yesterday':
      return day(-1)
    case 'tomorrow':
      return day(1)
    case 'this_week':
      return { start: week, end: addDays(week, 7) }
    case 'last_week':
      return { start: addDays(week, -7), end: week }
    case 'next_week':
      return { start: addDays(week, 7), end: addDays(week, 14) }
    case 'this_month':
      return months(month, 1)
    case 'last_month':
      return months(addMonths(month, -1), 1)
    case 'next_month':
      return months(addMonths(month, 1), 1)
    case 'this_quarter':
      return months(quarter, 3)
    case 'last_quarter':
      return months(addMonths(quarter, -3), 3)
    case 'next_quarter':
      return months(addMonths(quarter, 3), 3)
    case 'this_year':
      return months(year, 12)
    case 'last_year':
      return months(addMonths(year, -12), 12)
    case 'next_year':
      return months(addMonths(year, 12), 12)
    case 'before_today':
      return { start: null, end: today }
    case 'today_or_later':
      return { start: today, end: null }
    case 'before_tomorrow':
      return { start: null, end: addDays(today, 1) }
    case 'tomorrow_or_later':
      return { start: addDays(today, 1), end: null }
    case 'days_ago':
      return day(-rule.n)
    case 'days_ahead':
      return day(rule.n)
    case 'weeks_ago':
      return day(-7 * rule.n)
    case 'weeks_ahead':
      return day(7 * rule.n)
    case 'months_ago':
    case 'months_ahead': {
      const start = addMonths(today, rule.relative === 'months_ago' ? -rule.n : rule.n)
      return { start, end: addDays(start, 1) }
    }
  }
}
