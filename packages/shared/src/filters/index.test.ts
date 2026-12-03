import { describe, expect, it } from 'vitest'
import {
  FILTER_ENTITIES,
  FILTER_FIELDS,
  FILTER_OPERATORS,
  type FilterEntity,
  type FilterFieldSpec,
  type FilterOperator,
  operatorsOf,
  parseFilter,
  VALUELESS_OPERATORS,
} from './index.ts'

// Язык условий (тикет crm-filters/02): операторы системных полей по таблице spec.md («Операторы
// по типам полей») и разбор фильтров старого формата. Пользовательские поля — custom.test.ts,
// SQL — apps/api/src/filters/lists.test.ts и custom-fields.test.ts.

const DATE_OPS = ['eq', 'neq', 'lt', 'lte', 'gt', 'gte'] as const
const TEXT_OPS = [
  'eq',
  'neq',
  'contains',
  'not_contains',
  'starts_with',
  'not_starts_with',
] as const
const ID_OPS = ['eq', 'neq', 'in', 'not_in'] as const
const USER_OPS = [...ID_OPS, 'in_team', 'empty', 'not_empty'] as const
const NUMBER_OPS = ['eq', 'neq', 'lt', 'lte', 'gt', 'gte'] as const
const EMPTY = ['empty', 'not_empty'] as const

/** Таблица spec.md по полям: какие операторы принимает каждое системное поле. */
const EXPECTED: { [E in FilterEntity]: Record<string, readonly FilterOperator[]> } = {
  deals: {
    pipeline: ID_OPS,
    stage: [...ID_OPS, 'first_in_pipeline'],
    status: ID_OPS,
    owner: USER_OPS,
    createdBy: USER_OPS,
    amount: NUMBER_OPS,
    currency: ID_OPS,
    // У названия сделки нет «пусто»: оно обязательно.
    title: TEXT_OPS,
    organization: [...ID_OPS, ...EMPTY],
    contact: ID_OPS,
    createdAt: DATE_OPS,
    updatedAt: DATE_OPS,
    stageChangedAt: DATE_OPS,
    wonAt: [...DATE_OPS, ...EMPTY],
    lostAt: [...DATE_OPS, ...EMPTY],
    expectedCloseDate: [...DATE_OPS, ...EMPTY],
    archivedAt: [...DATE_OPS, ...EMPTY],
    lostReason: [...ID_OPS, ...EMPTY],
    archived: ['eq'],
    nextTask: ID_OPS,
  },
  contacts: {
    name: TEXT_OPS,
    language: [...ID_OPS, ...EMPTY],
    organization: [...ID_OPS, ...EMPTY],
    // «Да/нет»: «є» и «не є» (spec.md: статус, валюта, да/нет).
    possibleDuplicate: ['eq', 'neq'],
    createdBy: USER_OPS,
    createdAt: DATE_OPS,
    updatedAt: DATE_OPS,
  },
  organizations: {
    name: TEXT_OPS,
    address: [...TEXT_OPS, ...EMPTY],
    website: [...TEXT_OPS, ...EMPTY],
    createdBy: USER_OPS,
    createdAt: DATE_OPS,
    updatedAt: DATE_OPS,
  },
}

const UUID = '6f1c1d0e-8a4b-4c2d-9e3f-0a1b2c3d4e5f'
const TEAM = '7a2b3c4d-5e6f-4a1b-8c2d-3e4f5a6b7c8d'

/** Годное значение поля `spec` для оператора `op`; undefined — у оператора нет значения. */
function sample(spec: FilterFieldSpec, op: FilterOperator): unknown {
  if (VALUELESS_OPERATORS.includes(op)) return undefined
  if (op === 'in_team') return TEAM
  if (op === 'between') return [1, 2]
  if (op === 'includes') return '2026-03-01'
  const one = (() => {
    switch (spec.type) {
      case 'id':
        return UUID
      case 'user':
        return 'user-1'
      case 'enum':
        return spec.values?.[0] ?? ''
      case 'number':
        return 10
      case 'date':
        return '2026-03-01T00:00:00+02:00'
      case 'text':
        return 'Київ'
      case 'boolean':
        return true
    }
  })()
  return op === 'in' || op === 'not_in' ? [one] : one
}

const sorted = (ops: readonly string[]) => [...ops].sort()

describe('операторы системных полей (таблица spec.md)', () => {
  it('у каждого поля — ровно операторы своего типа', () => {
    for (const entity of FILTER_ENTITIES) {
      const fields: Record<string, FilterFieldSpec> = FILTER_FIELDS[entity]
      expect(Object.keys(fields).sort(), entity).toEqual(Object.keys(EXPECTED[entity]).sort())
      for (const [field, spec] of Object.entries(fields)) {
        expect(sorted(operatorsOf(spec)), `${entity}.${field}`).toEqual(
          sorted(EXPECTED[entity][field] ?? []),
        )
      }
    }
  })

  it('parseFilter принимает оператор только у полей, которым он положен', () => {
    for (const entity of FILTER_ENTITIES) {
      const fields: Record<string, FilterFieldSpec> = FILTER_FIELDS[entity]
      for (const [field, spec] of Object.entries(fields)) {
        const allowed = EXPECTED[entity][field] ?? []
        for (const op of FILTER_OPERATORS) {
          const value = sample(spec, op)
          const condition = value === undefined ? { field, op } : { field, op, value }
          const parsed = parseFilter(entity, { and: [condition] })
          const label = `${entity}.${field} ${op}`
          if (allowed.includes(op)) {
            expect(parsed, label).toEqual({ ok: true, filter: { and: [condition] } })
          } else {
            expect(parsed, label).toMatchObject({ ok: false, error: { path: '.and.0.op' } })
          }
        }
      }
    }
  })

  it('first_in_pipeline — без значения', () => {
    expect(VALUELESS_OPERATORS).toContain('first_in_pipeline')
    expect(
      parseFilter('deals', { and: [{ field: 'stage', op: 'first_in_pipeline', value: UUID }] }),
    ).toMatchObject({ ok: false, error: { path: '.and.0.value' } })
  })

  it('in_team — id команды (uuid, в нижнем регистре); «я» и не uuid — ошибка', () => {
    expect(
      parseFilter('deals', {
        and: [{ field: 'owner', op: 'in_team', value: TEAM.toUpperCase() }],
      }),
    ).toEqual({ ok: true, filter: { and: [{ field: 'owner', op: 'in_team', value: TEAM }] } })
    for (const value of ['me', 'user-1', [TEAM], undefined]) {
      expect(
        parseFilter('deals', { and: [{ field: 'owner', op: 'in_team', value }] }),
        String(value),
      ).toMatchObject({ ok: false, error: { path: '.and.0.value' } })
    }
  })

  it('текст: значение без пробелов по краям, %, _ и \\ сохраняются как есть', () => {
    expect(
      parseFilter('deals', {
        and: [{ field: 'title', op: 'starts_with', value: '  50%_\\ ' }],
      }),
    ).toEqual({
      ok: true,
      filter: { and: [{ field: 'title', op: 'starts_with', value: '50%_\\' }] },
    })
  })
})

describe('фильтр старого формата', () => {
  it('разбирается так же, как до crm-filters/02', () => {
    const stage = '11111111-2222-4333-8444-555555555555'
    const parsed = parseFilter('deals', {
      or: [
        {
          and: [
            { field: 'stage', op: 'in', value: [stage.toUpperCase(), stage] },
            { field: 'createdAt', op: 'lt', value: '2026-11-01T00:00:00.000Z' },
            { field: 'title', op: 'contains', value: ' Альфа ' },
            { field: 'amount', op: 'gte', value: 100 },
          ],
        },
        { field: 'owner', op: 'eq', value: 'me' },
        { field: 'owner', op: 'empty' },
        { field: 'archived', op: 'eq', value: true },
        { field: 'nextTask', op: 'in', value: ['overdue', 'none'] },
      ],
    })
    expect(parsed).toEqual({
      ok: true,
      filter: {
        or: [
          {
            and: [
              { field: 'stage', op: 'in', value: [stage] },
              { field: 'createdAt', op: 'lt', value: '2026-11-01T00:00:00.000Z' },
              { field: 'title', op: 'contains', value: 'Альфа' },
              { field: 'amount', op: 'gte', value: 100 },
            ],
          },
          { field: 'owner', op: 'eq', value: 'me' },
          { field: 'owner', op: 'empty' },
          { field: 'archived', op: 'eq', value: true },
          { field: 'nextTask', op: 'in', value: ['overdue', 'none'] },
        ],
      },
    })
  })
})
