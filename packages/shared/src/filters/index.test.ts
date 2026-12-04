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
    // Задачи и товары сделки (crm-filters/03).
    nextTaskDate: [...DATE_OPS, ...EMPTY],
    lastTaskDate: [...DATE_OPS, ...EMPTY],
    taskCount: NUMBER_OPS,
    doneTaskCount: NUMBER_OPS,
    openTaskCount: NUMBER_OPS,
    'task.type': ID_OPS,
    'task.subject': TEXT_OPS,
    // Ответственный у задачи обязателен: «пусто» нет.
    'task.owner': [...ID_OPS, 'in_team'],
    'task.startDate': DATE_OPS,
    'task.endDate': DATE_OPS,
    'task.priority': [...ID_OPS, ...EMPTY],
    'task.done': ['eq', 'neq'],
    'task.doneAt': [...DATE_OPS, ...EMPTY],
    'task.result': [...ID_OPS, ...EMPTY],
    'task.createdBy': USER_OPS,
    'task.createdAt': DATE_OPS,
    // Товар сделки — связь (spec.md): «є серед», «немає серед», «без товарів».
    product: [...ID_OPS, ...EMPTY],
    'product.name': TEXT_OPS,
    'product.quantity': NUMBER_OPS,
    'product.price': NUMBER_OPS,
    'product.createdAt': DATE_OPS,
    // Основной контакт и организация сделки (crm-filters/16): операторы — как у их списков.
    'contact.name': TEXT_OPS,
    'contact.language': [...ID_OPS, ...EMPTY],
    'contact.organization': [...ID_OPS, ...EMPTY],
    'contact.possibleDuplicate': ['eq', 'neq'],
    'contact.createdBy': USER_OPS,
    'contact.createdAt': DATE_OPS,
    'contact.updatedAt': DATE_OPS,
    'organization.name': TEXT_OPS,
    'organization.address': [...TEXT_OPS, ...EMPTY],
    'organization.website': [...TEXT_OPS, ...EMPTY],
    'organization.createdBy': USER_OPS,
    'organization.createdAt': DATE_OPS,
    'organization.updatedAt': DATE_OPS,
    // Регистрации сделки: «порожньо» — ни у одной регистрации нет значения.
    'registration.registeredAt': [...DATE_OPS, ...EMPTY],
    'registration.form': [...TEXT_OPS, ...EMPTY],
    'registration.pageUrl': [...TEXT_OPS, ...EMPTY],
    'registration.utmSource': [...TEXT_OPS, ...EMPTY],
    'registration.utmMedium': [...TEXT_OPS, ...EMPTY],
    'registration.utmCampaign': [...TEXT_OPS, ...EMPTY],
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

describe('задачи и товары сделки (crm-filters/03)', () => {
  it('поля задачи и строки товара — только в фильтре сделок', () => {
    for (const entity of ['contacts', 'organizations'] as const) {
      for (const field of ['task.type', 'product', 'product.name', 'nextTaskDate', 'taskCount']) {
        const value = field === 'product' ? [UUID] : field === 'taskCount' ? 1 : UUID
        const op = field === 'product' ? 'in' : 'eq'
        expect(
          parseFilter(entity, { and: [{ field, op, value }] }),
          `${entity}.${field}`,
        ).toMatchObject({ ok: false, error: { path: '.and.0.field' } })
      }
    }
  })

  it('относительные даты у полей задачи и строки товара; «час неактивності» — только у полей самой сделки', () => {
    for (const field of ['nextTaskDate', 'lastTaskDate', 'task.doneAt', 'product.createdAt']) {
      expect(
        parseFilter('deals', { and: [{ field, op: 'eq', value: { relative: 'last_week' } }] }),
        field,
      ).toEqual({
        ok: true,
        filter: { and: [{ field, op: 'eq', value: { relative: 'last_week' } }] },
      })
    }
    for (const field of ['task.startDate', 'task.doneAt', 'product.createdAt']) {
      expect(
        parseFilter('deals', { and: [{ field, op: 'lt', value: { relative: 'rotting' } }] }),
        field,
      ).toMatchObject({ ok: false, error: { path: '.and.0.value.relative' } })
    }
    // Сводные поля задач — поля самой сделки: у них «час неактивності» есть.
    expect(
      parseFilter('deals', {
        and: [{ field: 'lastTaskDate', op: 'lt', value: { relative: 'rotting' } }],
      }),
    ).toMatchObject({ ok: true })
  })

  it('«Задача: відповідальний» — «я» и «належить команді»', () => {
    expect(
      parseFilter('deals', {
        and: [
          { field: 'task.owner', op: 'eq', value: 'me' },
          { field: 'task.owner', op: 'in_team', value: TEAM },
        ],
      }),
    ).toMatchObject({ ok: true })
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
