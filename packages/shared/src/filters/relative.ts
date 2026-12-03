import type { FilterEntity, FilterOperator } from './index.ts'

// Относительные даты в условиях фильтра (тикет crm-filters/13; .scratch/crm-filters/spec.md,
// «Относительные даты»; docs/adr/0007-otnositelnye-daty-v-filtrakh.md). Значение условия по дате
// — момент ISO, как раньше, или правило: оно хранится как правило и считается в момент запроса в
// часовом поясе проекта (`project.timezone`). Сохранённый фильтр «створено сьогодні» завтра
// показывает завтрашние сделки.
//
// Правило — промежуток дней `[начало, конец)` (relativeDayRange) или момент (`now`, `rotting`).
// Операторы промежутка: `eq` — внутри, `neq` — вне, `lt` — раньше начала, `lte` — раньше конца,
// `gt` — не раньше конца, `gte` — не раньше начала. У момента — сравнения с ним (`<`, `≤`, `>`,
// `≥`), «є» и «не є» нет. Перевод дней в моменты по поясу проекта и SQL — apps/api/src/filters.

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
  _entity: FilterEntity,
  _op: FilterOperator,
  _value: Record<string, unknown>,
): RelativeDateRead {
  throw new Error('not implemented')
}

/** Промежуток дней правила `rule` при сегодняшней дате `today` (в поясе проекта). */
export function relativeDayRange(_rule: RelativeDayRule, _today: IsoDay): DayRange {
  throw new Error('not implemented')
}
