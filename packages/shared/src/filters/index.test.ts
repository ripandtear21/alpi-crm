import { describe, expect, it } from 'vitest'
import { STARTER_VALUES } from '../value-lists/index.ts'
import {
  type ConditionEntity,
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
import { FILTER_LIMITS } from './limits.ts'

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
/** Все телефоны и адреса контакта (crm-filters/43): наборы операторов из тикета. */
const PHONE_OPS = ['contains', ...EMPTY] as const
const EMAIL_OPS = ['contains', 'eq', ...EMPTY] as const
/** Поле с несколькими вариантами (метки сделки, crm-pipedrive-look/44): восемь операторов. */
const SET_OPS = [
  'eq',
  'neq',
  'contains',
  'not_contains',
  'in',
  'not_in',
  'empty',
  'not_empty',
] as const

/** Таблица spec.md по полям фильтра сделок: какие операторы принимает каждое системное поле. */
const DEALS_EXPECTED: Record<string, readonly FilterOperator[]> = {
  pipeline: ID_OPS,
  // «Був» — история этапов (crm-filters/15).
  stage: [...ID_OPS, 'first_in_pipeline', 'was'],
  // «Увійшов на етап»: «є» / «не є» и сравнения по времени входа, как у даты.
  stageEntered: DATE_OPS,
  status: ID_OPS,
  owner: USER_OPS,
  createdBy: USER_OPS,
  amount: NUMBER_OPS,
  currency: ID_OPS,
  // У названия сделки нет «пусто»: оно обязательно.
  title: TEXT_OPS,
  organization: [...ID_OPS, ...EMPTY],
  contact: [...ID_OPS, ...EMPTY],
  createdAt: DATE_OPS,
  updatedAt: DATE_OPS,
  stageChangedAt: DATE_OPS,
  wonAt: [...DATE_OPS, ...EMPTY],
  lostAt: [...DATE_OPS, ...EMPTY],
  expectedCloseDate: [...DATE_OPS, ...EMPTY],
  archivedAt: [...DATE_OPS, ...EMPTY],
  lostReason: [...ID_OPS, ...EMPTY],
  archived: ['eq'],
  // «Мітки» (crm-pipedrive-look/44): как у пользовательского поля с несколькими вариантами.
  labels: SET_OPS,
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
  // Задача может быть без даты (crm-tasks/16).
  'task.startDate': [...DATE_OPS, ...EMPTY],
  'task.endDate': [...DATE_OPS, ...EMPTY],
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
  'contact.phone': PHONE_OPS,
  'contact.email': EMAIL_OPS,
  // Должность и день рождения (crm-deals/23): день — операторы своего поля «дата», с «між».
  'contact.jobTitle': [...TEXT_OPS, ...EMPTY],
  'contact.birthday': [...DATE_OPS, 'between', ...EMPTY],
  'contact.language': [...ID_OPS, ...EMPTY],
  'contact.organization': [...ID_OPS, ...EMPTY],
  'contact.possibleDuplicate': ['eq', 'neq'],
  // Владелец контакта и организации (crm-pipedrive-look/46): поле-пользователь, может быть пустым.
  'contact.owner': USER_OPS,
  'contact.createdBy': USER_OPS,
  'contact.createdAt': DATE_OPS,
  'contact.updatedAt': DATE_OPS,
  'organization.name': TEXT_OPS,
  'organization.address': [...TEXT_OPS, ...EMPTY],
  'organization.website': [...TEXT_OPS, ...EMPTY],
  'organization.owner': USER_OPS,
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
  // Вебинар и ещё две метки (crm-filters/43) — как UTM Campaign.
  'registration.webinar': [...TEXT_OPS, ...EMPTY],
  'registration.utmContent': [...TEXT_OPS, ...EMPTY],
  'registration.utmTerm': [...TEXT_OPS, ...EMPTY],
}

/** Строки таблицы сделок, чьё поле начинается с `prefix` (`task.`, `product`…): те же операторы. */
function prefixedOps(prefix: string): Record<string, readonly FilterOperator[]> {
  return Object.fromEntries(
    Object.entries(DEALS_EXPECTED).filter(([field]) => field.startsWith(prefix)),
  )
}

/** Поля самой сделки под `deal.` — без условий по её задачам и товарам (crm-filters/22). */
function dealRecordOps(): Record<string, readonly FilterOperator[]> {
  const taskOrProduct =
    /^(nextTask|nextTaskDate|lastTaskDate|taskCount|doneTaskCount|openTaskCount|product)$/
  return Object.fromEntries(
    Object.entries(DEALS_EXPECTED)
      .filter(([field]) => !field.includes('.') && !taskOrProduct.test(field))
      .map(([field, ops]) => [`deal.${field}`, ops]),
  )
}

/**
 * Регистрации сделок контакта и организации (crm-filters/34): поля `registration.*` фильтра
 * сделок под `deal.` — два уровня префикса, исключение из правила одного уровня.
 */
function dealRegistrationOps(): Record<string, readonly FilterOperator[]> {
  return Object.fromEntries(
    Object.entries(prefixedOps('registration.')).map(([field, ops]) => [`deal.${field}`, ops]),
  )
}

/** Таблица spec.md по полям: какие операторы принимает каждое системное поле. */
const EXPECTED: { [E in FilterEntity]: Record<string, readonly FilterOperator[]> } = {
  deals: DEALS_EXPECTED,
  contacts: {
    name: TEXT_OPS,
    phone: PHONE_OPS,
    email: EMAIL_OPS,
    jobTitle: [...TEXT_OPS, ...EMPTY],
    birthday: [...DATE_OPS, 'between', ...EMPTY],
    language: [...ID_OPS, ...EMPTY],
    organization: [...ID_OPS, ...EMPTY],
    // «Да/нет»: «є» и «не є» (spec.md: статус, валюта, да/нет).
    possibleDuplicate: ['eq', 'neq'],
    owner: USER_OPS,
    createdBy: USER_OPS,
    createdAt: DATE_OPS,
    updatedAt: DATE_OPS,
    // Связанные записи контакта (crm-filters/22): организация, сделки, задачи, товары сделок.
    ...prefixedOps('organization.'),
    ...dealRecordOps(),
    ...dealRegistrationOps(),
    ...prefixedOps('task.'),
    ...prefixedOps('product'),
  },
  organizations: {
    name: TEXT_OPS,
    address: [...TEXT_OPS, ...EMPTY],
    website: [...TEXT_OPS, ...EMPTY],
    owner: USER_OPS,
    createdBy: USER_OPS,
    createdAt: DATE_OPS,
    updatedAt: DATE_OPS,
    // Связанные записи организации (crm-filters/22): люди, сделки, задачи, товары сделок.
    ...prefixedOps('contact.'),
    ...dealRecordOps(),
    ...dealRegistrationOps(),
    ...prefixedOps('task.'),
    ...prefixedOps('product'),
  },
}

const UUID = '6f1c1d0e-8a4b-4c2d-9e3f-0a1b2c3d4e5f'
const TEAM = '7a2b3c4d-5e6f-4a1b-8c2d-3e4f5a6b7c8d'

/** Годное значение поля `spec` для оператора `op`; undefined — у оператора нет значения. */
function sample(spec: FilterFieldSpec, op: FilterOperator): unknown {
  if (VALUELESS_OPERATORS.includes(op)) return undefined
  if (op === 'in_team') return TEAM
  if (op === 'between') return spec.type === 'day' ? ['2026-03-01', '2026-03-02'] : [1, 2]
  if (op === 'includes') return '2026-03-01'
  if (op === 'was') return [UUID]
  const one = (() => {
    switch (spec.type) {
      case 'id':
        return UUID
      case 'user':
        return 'user-1'
      case 'enum':
        if (spec.list === 'currencies') return 'EUR'
        return (spec.list ? STARTER_VALUES[spec.list][0]?.code : spec.values?.[0]) ?? ''
      case 'number':
        return 10
      case 'date':
        return '2026-03-01T00:00:00+02:00'
      case 'day':
        return '2026-03-01'
      case 'text':
        return 'Київ'
      case 'phone':
        return '067 000'
      case 'email':
        return 'olena@example.com'
      case 'boolean':
        return true
      case 'stage_entry':
        return op === 'eq' || op === 'neq'
          ? { stage: UUID }
          : { stage: UUID, at: '2026-03-01T00:00:00+02:00' }
      case 'id_set':
        return UUID
    }
  })()
  return op === 'in' || op === 'not_in' || spec.type === 'id_set' ? [one] : one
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

  it('момент с годом вне границ — ошибка значения; крайние дни в любом поясе — подходят', () => {
    const parse = (value: string) =>
      parseFilter('deals', { and: [{ field: 'createdAt', op: 'gt', value }] })
    for (const value of [
      '0000-01-01T00:00:00Z',
      '0000-12-31T23:59:59-05:00',
      '0026-04-15T00:00:00+02:00',
      '1799-12-30T23:59:59Z',
      '3000-01-02T00:00:00Z',
    ]) {
      expect(parse(value), value).toMatchObject({ ok: false, error: { path: '.and.0.value' } })
    }
    for (const value of [
      '1800-01-01T00:00:00+05:00',
      // Полночь 01.01.1800 по Киеву, как её пишет фильтр: момент в UTC.
      '1799-12-31T21:57:56.000Z',
      '2999-12-31T23:59:59-12:00',
      '3000-01-01T11:59:59.000Z',
    ]) {
      expect(parse(value), value).toMatchObject({ ok: true })
    }
  })

  it('день вне календаря и пояс дальше ±15:59 — ошибка значения; крайние верные — подходят', () => {
    const parse = (value: string) =>
      parseFilter('deals', { and: [{ field: 'createdAt', op: 'gt', value }] })
    for (const value of [
      '2026-02-30T00:00:00Z',
      '2026-02-29T00:00:00Z',
      '2026-04-31T00:00:00Z',
      '2026-13-01T00:00:00Z',
      '2026-01-01T25:00:00Z',
      '2026-01-01T00:00:00+16:00',
      '2026-01-01T00:00:00-23:00',
    ]) {
      expect(parse(value), value).toMatchObject({ ok: false, error: { path: '.and.0.value' } })
    }
    for (const value of [
      '2028-02-29T00:00:00Z',
      '2026-01-01T00:00Z',
      '2026-01-01T00:00:00+15:59',
      '2026-01-01T00:00:00.123456-15:59',
    ]) {
      expect(parse(value), value).toMatchObject({ ok: true })
    }
  })

  it('символ с кодом 0 в тексте и в id пользователя — ошибка значения', () => {
    const nul = String.fromCharCode(0)
    for (const [field, value] of [
      ['title', `а${nul}б`],
      ['owner', `user${nul}`],
    ]) {
      expect(parseFilter('deals', { and: [{ field, op: 'eq', value }] }), field).toMatchObject({
        ok: false,
        error: { path: '.and.0.value' },
      })
    }
  })

  // Список валют знает только API: на экране разбор — единственная проверка (тикет crm-build/38).
  it('валюта — три заглавные латинские буквы; иной вид — ошибка значения', () => {
    const read = (value: unknown) =>
      parseFilter('deals', { and: [{ field: 'currency', op: 'eq', value }] })
    expect(read('PLN').ok).toBe(true)
    for (const value of ['pln', 'PL', 'PLNN', 'ГРН', ' PLN', 'PLN\n', '', 5, null]) {
      expect(read(value), JSON.stringify(value)).toMatchObject({
        ok: false,
        error: { path: '.and.0.value' },
      })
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
  it('сводные поля задач — только в фильтре сделок (задачи и товары контактов, организаций — тикет 22)', () => {
    for (const entity of ['contacts', 'organizations'] as const) {
      for (const field of ['nextTaskDate', 'taskCount', 'deal.nextTaskDate', 'deal.taskCount']) {
        const value = field.endsWith('taskCount') ? 1 : '2026-11-01T00:00:00.000Z'
        const op = 'eq'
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

  it('регистрации сделок у контактов и организаций (crm-filters/34): «Угода: Реєстрація: …», без «часу неактивності»', () => {
    for (const entity of ['contacts', 'organizations'] as const) {
      const filter = {
        and: [
          { field: 'deal.registration.utmSource', op: 'eq', value: 'facebook' },
          { field: 'deal.registration.registeredAt', op: 'eq', value: { relative: 'last_week' } },
          { field: 'deal.registration.form', op: 'empty' },
        ],
      }
      expect(parseFilter(entity, filter), entity).toEqual({ ok: true, filter })
      expect(
        parseFilter(entity, {
          and: [
            { field: 'deal.registration.registeredAt', op: 'lt', value: { relative: 'rotting' } },
          ],
        }),
        entity,
      ).toMatchObject({ ok: false, error: { path: '.and.0.value.relative' } })
      // Префикс регистрации без сделки и третий уровень — неизвестные поля.
      for (const field of ['registration.utmSource', 'deal.registration.deal.title']) {
        expect(
          parseFilter(entity, { and: [{ field, op: 'eq', value: 'x' }] }),
          `${entity}.${field}`,
        ).toMatchObject({ ok: false })
      }
    }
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

describe('«Мітки» (crm-pipedrive-look/44)', () => {
  const LABEL_B = '9b8a7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d'
  const SET_VALUE_OPS = ['eq', 'neq', 'contains', 'not_contains', 'in', 'not_in'] as const
  const one = (entity: ConditionEntity, field: string, op: string, value?: unknown) =>
    parseFilter(entity, { and: [value === undefined ? { field, op } : { field, op, value }] })

  it('восемь операторов; значение — список uuid в нижнем регистре без повторов', () => {
    for (const op of SET_VALUE_OPS) {
      expect(one('deals', 'labels', op, [UUID, LABEL_B, UUID.toUpperCase()]), op).toEqual({
        ok: true,
        filter: { and: [{ field: 'labels', op, value: [UUID, LABEL_B] }] },
      })
    }
    for (const op of EMPTY) {
      expect(one('deals', 'labels', op), op).toEqual({
        ok: true,
        filter: { and: [{ field: 'labels', op }] },
      })
    }
  })

  it('через `deal.` — в фильтрах контактов, организаций и задач', () => {
    for (const entity of ['contacts', 'organizations', 'tasks'] as const) {
      expect(one(entity, 'deal.labels', 'in', [UUID]), entity).toEqual({
        ok: true,
        filter: { and: [{ field: 'deal.labels', op: 'in', value: [UUID] }] },
      })
    }
  })

  it('неизвестный оператор — ошибка с путём к оператору', () => {
    for (const op of ['lt', 'starts_with', 'was', 'in_team', 'between', 'has', undefined]) {
      expect(one('deals', 'labels', op as string, [UUID]), String(op)).toMatchObject({
        ok: false,
        error: { path: '.and.0.op' },
      })
    }
    expect(one('contacts', 'deal.labels', 'gt', [UUID])).toMatchObject({
      ok: false,
      error: { path: '.and.0.op' },
    })
  })

  it('не uuid, одно значение вместо списка, пустой и слишком длинный список — ошибка значения', () => {
    const tooMany = Array.from(
      { length: FILTER_LIMITS.listValues + 1 },
      (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    )
    for (const op of SET_VALUE_OPS) {
      for (const value of [
        undefined,
        UUID,
        'label-1',
        [],
        ['label-1'],
        [UUID, 'Назначена встреча'],
        [UUID, 5],
        tooMany,
        { id: UUID },
      ]) {
        expect(one('deals', 'labels', op, value), `${op} ${JSON.stringify(value)}`).toMatchObject({
          ok: false,
          error: { path: '.and.0.value' },
        })
      }
    }
    expect(one('tasks', 'deal.labels', 'in', ['label-1'])).toMatchObject({
      ok: false,
      error: { path: '.and.0.value' },
    })
    // «Порожньо» — без значения.
    expect(one('deals', 'labels', 'empty', [UUID])).toMatchObject({
      ok: false,
      error: { path: '.and.0.value' },
    })
  })
})

describe('список длиннее предела — ошибка называет предел (crm-fields/10)', () => {
  const ids = (count: number) =>
    Array.from(
      { length: count },
      (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    )
  const LIMIT = FILTER_LIMITS.listValues

  it.each([
    { field: 'labels', op: 'in' },
    { field: 'labels', op: 'eq' },
    { field: 'stage', op: 'in' },
    { field: 'stage', op: 'was' },
    { field: 'custom.tags', op: 'contains' },
  ])('$field $op', ({ field, op }) => {
    const parse = (value: unknown) =>
      parseFilter('deals', { and: [{ field, op, value }] }, [
        { id: UUID, code: 'tags', type: 'multi_option' },
      ])
    expect(parse(ids(LIMIT))).toMatchObject({ ok: true })
    expect(parse(ids(LIMIT + 1))).toEqual({
      ok: false,
      error: {
        path: '.and.0.value',
        message: `в списке больше ${LIMIT} значений`,
        listLimit: LIMIT,
      },
    })
    // Пустой список — другая причина, предела в ней нет.
    const empty = parse([])
    expect(empty).toMatchObject({ ok: false, error: { path: '.and.0.value' } })
    expect(empty.ok ? {} : empty.error).not.toHaveProperty('listLimit')
  })
})

describe('история этапов (crm-filters/15)', () => {
  const STAGE_B = '9b8a7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d'
  const one = (field: string, op: string, value?: unknown) =>
    parseFilter('deals', { and: [value === undefined ? { field, op } : { field, op, value }] })

  it('«етап — був»: id этапа или список id; регистр — нижний, повторы — убраны', () => {
    expect(one('stage', 'was', UUID.toUpperCase())).toEqual({
      ok: true,
      filter: { and: [{ field: 'stage', op: 'was', value: UUID }] },
    })
    expect(one('stage', 'was', [UUID, STAGE_B, UUID.toUpperCase()])).toEqual({
      ok: true,
      filter: { and: [{ field: 'stage', op: 'was', value: [UUID, STAGE_B] }] },
    })
  })

  it('«етап — був»: пусто, не uuid, пустой и слишком длинный список — ошибка значения', () => {
    const tooMany = Array.from(
      { length: FILTER_LIMITS.listValues + 1 },
      (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
    )
    for (const value of [undefined, '', 'stage-1', [], [UUID, 'stage-1'], tooMany, 5, { UUID }]) {
      expect(one('stage', 'was', value), JSON.stringify(value)).toMatchObject({
        ok: false,
        error: { path: '.and.0.value' },
      })
    }
  })

  it('«був» есть только у этапа сделки', () => {
    for (const field of ['pipeline', 'lostReason', 'owner', 'stageChangedAt']) {
      expect(one(field, 'was', [UUID]), field).toMatchObject({
        ok: false,
        error: { path: '.and.0.op' },
      })
    }
    for (const entity of ['contacts', 'organizations'] as const) {
      for (const [field, op, value] of [
        ['stage', 'was', [UUID]],
        ['stageEntered', 'eq', { stage: UUID }],
      ] as const) {
        expect(
          parseFilter(entity, { and: [{ field, op, value }] }),
          `${entity}.${field}`,
        ).toMatchObject({ ok: false, error: { path: '.and.0.field' } })
      }
    }
  })

  it('«увійшов на етап»: «є» / «не є» без времени и с ним, сравнения — со временем', () => {
    const cases: [string, unknown][] = [
      ['eq', { stage: UUID }],
      ['neq', { stage: UUID }],
      ['eq', { stage: UUID, at: { relative: 'this_week' } }],
      ['neq', { stage: UUID, at: '2026-11-01T00:00:00+02:00' }],
      ['gt', { stage: UUID, at: '2026-11-01T00:00:00+02:00' }],
      ['gte', { stage: UUID, at: { relative: 'this_month' } }],
      ['lt', { stage: UUID, at: { relative: 'days_ago', n: 3 } }],
      ['lte', { stage: UUID, at: { relative: 'now' } }],
    ]
    for (const [op, value] of cases) {
      expect(one('stageEntered', op, value), `${op} ${JSON.stringify(value)}`).toEqual({
        ok: true,
        filter: { and: [{ field: 'stageEntered', op, value }] },
      })
    }
    // id этапа — в нижнем регистре; у правила — только его ключи.
    expect(
      one('stageEntered', 'eq', { stage: UUID.toUpperCase(), at: { relative: 'today' } }),
    ).toEqual({
      ok: true,
      filter: {
        and: [
          { field: 'stageEntered', op: 'eq', value: { stage: UUID, at: { relative: 'today' } } },
        ],
      },
    })
  })

  it('«увійшов на етап»: значение не той формы — ошибка с путём внутри значения', () => {
    const cases: [string, unknown, string][] = [
      ['eq', UUID, '.and.0.value'],
      ['eq', undefined, '.and.0.value'],
      ['eq', [UUID], '.and.0.value'],
      ['eq', {}, '.and.0.value.stage'],
      ['eq', { stage: 'stage-1' }, '.and.0.value.stage'],
      ['eq', { stage: UUID, step: 1 }, '.and.0.value.step'],
      // Сравнение по времени без времени.
      ['gt', { stage: UUID }, '.and.0.value.at'],
      ['lte', { stage: UUID, at: null }, '.and.0.value.at'],
      ['gt', { stage: UUID, at: '1 листопада' }, '.and.0.value.at'],
      ['gt', { stage: UUID, at: { relative: 'someday' } }, '.and.0.value.at.relative'],
      ['lt', { stage: UUID, at: { relative: 'days_ago' } }, '.and.0.value.at.n'],
      // «Зараз» — момент: у него нет «є» и «не є».
      ['eq', { stage: UUID, at: { relative: 'now' } }, '.and.0.value.at'],
      // «Час неактивності» — срок текущего этапа сделки, к входу на другой этап не относится.
      ['lt', { stage: UUID, at: { relative: 'rotting' } }, '.and.0.value.at.relative'],
    ]
    for (const [op, value, path] of cases) {
      expect(one('stageEntered', op, value), `${op} ${JSON.stringify(value)}`).toMatchObject({
        ok: false,
        error: { path },
      })
    }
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
