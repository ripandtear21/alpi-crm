import { describe, expect, it } from 'vitest'
import {
  type CustomFilterField,
  type DayRange,
  type FilterEntity,
  parseFilter,
  RELATIVE_MOMENTS,
  RELATIVE_OFFSET_LIMITS,
  RELATIVE_PERIODS,
  type RelativeDayRule,
  relativeDayRange,
} from './index.ts'

// Относительные даты (тикет crm-filters/13; spec.md «Относительные даты»): разбор правил в
// parseFilter и промежутки дней. Перевод дней в моменты по поясу проекта и SQL —
// apps/api/src/filters/lists.test.ts и custom-fields.test.ts.

const DATE_FIELD = '0b6f6e0a-1c1d-4e3e-9f00-00000000000d'
const RANGE_FIELD = '0b6f6e0a-1c1d-4e3e-9f00-00000000000e'
const CATALOG: CustomFilterField[] = [
  { id: DATE_FIELD, code: 'dt', type: 'date' },
  { id: RANGE_FIELD, code: 'rng', type: 'date_range' },
]

const one = (field: string, op: string, value?: unknown) => ({
  and: [value === undefined ? { field, op } : { field, op, value }],
})

function parse(entity: FilterEntity, field: string, op: string, value: unknown) {
  return parseFilter(entity, one(field, op, value), CATALOG)
}

describe('разбор относительных дат', () => {
  it('каждый период списка spec.md принимается у системной даты с каждым оператором даты', () => {
    expect(RELATIVE_PERIODS).toHaveLength(19)
    for (const period of RELATIVE_PERIODS) {
      for (const op of ['eq', 'neq', 'lt', 'lte', 'gt', 'gte']) {
        const parsed = parse('deals', 'createdAt', op, { relative: period })
        expect(parsed, `${period} ${op}`).toEqual({
          ok: true,
          filter: one('createdAt', op, { relative: period }),
        })
      }
    }
  })

  it('день N назад или вперёд — с N от 1 до предела: 3650 дней, 520 недель, 120 месяцев', () => {
    expect(RELATIVE_OFFSET_LIMITS).toEqual({
      days_ago: 3650,
      weeks_ago: 520,
      months_ago: 120,
      days_ahead: 3650,
      weeks_ahead: 520,
      months_ahead: 120,
    })
    for (const [rule, max] of Object.entries(RELATIVE_OFFSET_LIMITS)) {
      for (const n of [1, max]) {
        const parsed = parse('contacts', 'createdAt', 'eq', { relative: rule, n })
        expect(parsed, `${rule} ${n}`).toEqual({
          ok: true,
          filter: one('createdAt', 'eq', { relative: rule, n }),
        })
      }
    }
  })

  it('моменты «зараз» и «час неактивності» — с «до», «точно або до», «після», «точно або після»', () => {
    expect(RELATIVE_MOMENTS).toEqual(['now', 'rotting'])
    for (const op of ['lt', 'lte', 'gt', 'gte']) {
      expect(parse('deals', 'updatedAt', op, { relative: 'rotting' }).ok, `rotting ${op}`).toBe(
        true,
      )
      expect(parse('organizations', 'updatedAt', op, { relative: 'now' }).ok, `now ${op}`).toBe(
        true,
      )
    }
  })

  it('пользовательская дата и начало или конец интервала дат принимают правила; ссылка по коду приводится к id', () => {
    const cases: [string, string, unknown][] = [
      ['custom.dt', 'eq', { relative: 'this_month' }],
      ['custom.dt', 'lt', { relative: 'days_ago', n: 3 }],
      ['custom.dt', 'gte', { relative: 'now' }],
      ['custom.dt', 'lt', { relative: 'rotting' }],
      ['custom.rng.start', 'eq', { relative: 'next_week' }],
      ['custom.rng.end', 'lte', { relative: 'months_ahead', n: 2 }],
    ]
    for (const [field, op, value] of cases) {
      const parsed = parse('deals', field, op, value)
      const canonical = field
        .replace('custom.dt', `custom.${DATE_FIELD}`)
        .replace('custom.rng', `custom.${RANGE_FIELD}`)
      expect(parsed, `${field} ${op}`).toEqual({ ok: true, filter: one(canonical, op, value) })
    }
  })

  it('неверная форма — ошибка с путём до места ошибки', () => {
    const cases: [FilterEntity, string, string, unknown, string][] = [
      ['deals', 'createdAt', 'eq', { relative: 'days_ago', n: 0 }, '.and.0.value.n'],
      ['deals', 'createdAt', 'eq', { relative: 'days_ago', n: 4000 }, '.and.0.value.n'],
      ['deals', 'createdAt', 'eq', { relative: 'days_ahead', n: 3651 }, '.and.0.value.n'],
      ['deals', 'createdAt', 'eq', { relative: 'weeks_ago', n: 521 }, '.and.0.value.n'],
      ['deals', 'createdAt', 'eq', { relative: 'months_ago', n: 200 }, '.and.0.value.n'],
      ['deals', 'createdAt', 'eq', { relative: 'months_ahead', n: 121 }, '.and.0.value.n'],
      ['deals', 'createdAt', 'eq', { relative: 'days_ago', n: 1.5 }, '.and.0.value.n'],
      ['deals', 'createdAt', 'eq', { relative: 'days_ago', n: '3' }, '.and.0.value.n'],
      ['deals', 'createdAt', 'eq', { relative: 'days_ago' }, '.and.0.value.n'],
      ['deals', 'createdAt', 'eq', { relative: 'today', n: 1 }, '.and.0.value.n'],
      ['deals', 'createdAt', 'eq', { relative: 'fortnight' }, '.and.0.value.relative'],
      ['deals', 'createdAt', 'eq', { relative: 7 }, '.and.0.value.relative'],
      ['deals', 'createdAt', 'eq', {}, '.and.0.value.relative'],
      ['deals', 'createdAt', 'eq', { relative: 'today', at: 'x' }, '.and.0.value.at'],
      // «Час неактивності» — только в фильтре сделок.
      ['contacts', 'updatedAt', 'lt', { relative: 'rotting' }, '.and.0.value.relative'],
      ['organizations', 'createdAt', 'gt', { relative: 'rotting' }, '.and.0.value.relative'],
      // У моментов нет «є» и «не є».
      ['deals', 'createdAt', 'eq', { relative: 'now' }, '.and.0.value'],
      ['deals', 'updatedAt', 'neq', { relative: 'rotting' }, '.and.0.value'],
      ['deals', 'custom.dt', 'eq', { relative: 'now' }, '.and.0.value'],
      ['contacts', 'custom.dt', 'lt', { relative: 'rotting' }, '.and.0.value.relative'],
      // Не дата — правило не годится; «між» и «включає» — только точные даты.
      ['deals', 'amount', 'eq', { relative: 'today' }, '.and.0.value'],
      ['deals', 'custom.dt', 'between', [{ relative: 'today' }, '2026-12-31'], '.and.0.value'],
      ['deals', 'custom.rng', 'includes', { relative: 'today' }, '.and.0.value'],
    ]
    for (const [entity, field, op, value, path] of cases) {
      const parsed = parseFilter(entity, one(field, op, value), CATALOG)
      const label = `${entity} ${field} ${op} ${JSON.stringify(value)}`
      expect(parsed.ok, label).toBe(false)
      if (!parsed.ok) expect(parsed.error.path, label).toBe(path)
    }
  })

  it('фильтр старого формата (момент ISO) разбирается как раньше', () => {
    const old = {
      or: [
        {
          and: [
            { field: 'createdAt', op: 'lt', value: '2026-11-01T00:00:00.000Z' },
            { field: 'wonAt', op: 'eq', value: '2026-10-31T22:00:00+02:00' },
          ],
        },
        { field: 'custom.dt', op: 'gte', value: '2026-11-01' },
      ],
    }
    expect(parseFilter('deals', old, CATALOG)).toEqual({
      ok: true,
      filter: {
        or: [old.or[0], { field: `custom.${DATE_FIELD}`, op: 'gte', value: '2026-11-01' }],
      },
    })
  })
})

describe('промежутки дней', () => {
  const range = (rule: RelativeDayRule, today: string): DayRange => relativeDayRange(rule, today)
  const span = (start: string | null, end: string | null): DayRange => ({ start, end })

  it('периоды от пятницы 4 декабря 2026: неделя с понедельника, квартал календарный', () => {
    const today = '2026-12-04'
    const expected: Record<string, DayRange> = {
      today: span('2026-12-04', '2026-12-05'),
      yesterday: span('2026-12-03', '2026-12-04'),
      tomorrow: span('2026-12-05', '2026-12-06'),
      this_week: span('2026-11-30', '2026-12-07'),
      last_week: span('2026-11-23', '2026-11-30'),
      next_week: span('2026-12-07', '2026-12-14'),
      this_month: span('2026-12-01', '2027-01-01'),
      last_month: span('2026-11-01', '2026-12-01'),
      next_month: span('2027-01-01', '2027-02-01'),
      this_quarter: span('2026-10-01', '2027-01-01'),
      last_quarter: span('2026-07-01', '2026-10-01'),
      next_quarter: span('2027-01-01', '2027-04-01'),
      this_year: span('2026-01-01', '2027-01-01'),
      last_year: span('2025-01-01', '2026-01-01'),
      next_year: span('2027-01-01', '2028-01-01'),
      before_today: span(null, '2026-12-04'),
      today_or_later: span('2026-12-04', null),
      before_tomorrow: span(null, '2026-12-05'),
      tomorrow_or_later: span('2026-12-05', null),
    }
    expect(Object.keys(expected).sort()).toEqual([...RELATIVE_PERIODS].sort())
    for (const period of RELATIVE_PERIODS) {
      expect(range({ relative: period }, today), period).toEqual(expected[period])
    }
  })

  it('неделя: воскресенье — ещё та же неделя; неделя через Новый год', () => {
    expect(range({ relative: 'this_week' }, '2026-12-06')).toEqual(span('2026-11-30', '2026-12-07'))
    expect(range({ relative: 'this_week' }, '2026-11-30')).toEqual(span('2026-11-30', '2026-12-07'))
    expect(range({ relative: 'this_week' }, '2027-01-01')).toEqual(span('2026-12-28', '2027-01-04'))
    expect(range({ relative: 'last_quarter' }, '2027-02-15')).toEqual(
      span('2026-10-01', '2027-01-01'),
    )
  })

  it('день N дней, недель, месяцев назад и вперёд — один день', () => {
    const today = '2026-12-04'
    expect(range({ relative: 'days_ago', n: 3 }, today)).toEqual(span('2026-12-01', '2026-12-02'))
    expect(range({ relative: 'weeks_ago', n: 2 }, today)).toEqual(span('2026-11-20', '2026-11-21'))
    expect(range({ relative: 'months_ago', n: 3 }, today)).toEqual(span('2026-09-04', '2026-09-05'))
    expect(range({ relative: 'months_ago', n: 12 }, today)).toEqual(
      span('2025-12-04', '2025-12-05'),
    )
    expect(range({ relative: 'days_ahead', n: 30 }, today)).toEqual(
      span('2027-01-03', '2027-01-04'),
    )
    expect(range({ relative: 'weeks_ahead', n: 1 }, today)).toEqual(
      span('2026-12-11', '2026-12-12'),
    )
    expect(range({ relative: 'months_ahead', n: 2 }, today)).toEqual(
      span('2027-02-04', '2027-02-05'),
    )
  })

  it('«N місяців тому» — тот же день месяца, 31-е в коротком месяце — последний день', () => {
    expect(range({ relative: 'months_ago', n: 1 }, '2026-03-31')).toEqual(
      span('2026-02-28', '2026-03-01'),
    )
    expect(range({ relative: 'months_ago', n: 1 }, '2028-03-31')).toEqual(
      span('2028-02-29', '2028-03-01'),
    )
    expect(range({ relative: 'months_ago', n: 12 }, '2028-02-29')).toEqual(
      span('2027-02-28', '2027-03-01'),
    )
    expect(range({ relative: 'months_ahead', n: 1 }, '2026-05-31')).toEqual(
      span('2026-06-30', '2026-07-01'),
    )
    expect(range({ relative: 'months_ago', n: 120 }, '2026-12-31')).toEqual(
      span('2016-12-31', '2017-01-01'),
    )
  })
})
