import { describe, expect, it } from 'vitest'
import { FIELD_TYPES, type FieldType } from '../fields/index.ts'
import {
  customFieldOf,
  customOperators,
  customSortable,
  parseAnyCustomRef,
  parseCustomRef,
} from './custom.ts'
import {
  FILTER_OPERATORS,
  type FilterOperator,
  parseColumns,
  parseFilter,
  parseSort,
  withoutUnavailable,
} from './index.ts'

// Условия, сортировка и колонки по пользовательским полям (тикет crm-fields/07): разбор без
// базы. Поиск по базе — apps/api/src/filters/custom-fields.test.ts.

const NUM = { id: '11111111-1111-4111-8111-111111111111', code: 'num', type: 'number' } as const
const RNG = { id: '22222222-2222-4222-8222-222222222222', code: 'rng', type: 'date_range' } as const
const PH = { id: '33333333-3333-4333-8333-333333333333', code: 'ph', type: 'phone' } as const
const MANY = {
  id: '44444444-4444-4444-8444-444444444444',
  code: 'many',
  type: 'multi_option',
} as const
const CATALOG = [NUM, RNG, PH, MANY]
const OPTION = '55555555-5555-4555-8555-555555555555'

describe('ссылка на пользовательское поле', () => {
  it('код или id, у интервала дат — часть .start / .end', () => {
    expect(parseCustomRef('custom.num')).toEqual({ key: 'num' })
    expect(parseCustomRef(`custom.${RNG.id}.end`)).toEqual({ key: RNG.id, part: 'end' })
    expect(parseCustomRef('title')).toBeNull()
    expect(parseCustomRef('custom.')).toBeNull()
  })

  it('операторы по типу поля', () => {
    expect(customOperators('number')).toContain('between')
    expect(customOperators('date_range', 'start')).toContain('between')
    expect(customSortable('multi_option')).toBe(false)
    expect(customSortable('money')).toBe(true)
  })
})

// Таблица spec.md «Операторы по типам полей» (тикет crm-filters/02): у пользовательских полей те же
// операторы, что у системных того же типа; «пусто» и «не пусто» — у всех 15 типов.
const TEXT_OPS = [
  'eq',
  'neq',
  'contains',
  'not_contains',
  'starts_with',
  'not_starts_with',
  'empty',
  'not_empty',
] as const
const ORDERED_OPS = [
  'eq',
  'neq',
  'lt',
  'lte',
  'gt',
  'gte',
  'between',
  'empty',
  'not_empty',
] as const
const EXPECTED_CUSTOM: Record<FieldType, readonly FilterOperator[]> = {
  text: TEXT_OPS,
  long_text: TEXT_OPS,
  phone: TEXT_OPS,
  email: TEXT_OPS,
  url: TEXT_OPS,
  address: TEXT_OPS,
  number: ORDERED_OPS,
  money: ORDERED_OPS,
  date: ORDERED_OPS,
  time: ORDERED_OPS,
  // Поле целиком; у начала и конца — операторы даты (ниже).
  date_range: ['includes', 'empty', 'not_empty'],
  single_option: ['eq', 'neq', 'in', 'not_in', 'empty', 'not_empty'],
  multi_option: ['eq', 'neq', 'contains', 'not_contains', 'in', 'not_in', 'empty', 'not_empty'],
  boolean: ['eq', 'neq', 'empty', 'not_empty'],
  user: ['eq', 'neq', 'in', 'not_in', 'in_team', 'empty', 'not_empty'],
}

const TEAM = '66666666-6666-4666-8666-666666666666'
const OTHER = '77777777-7777-4777-8777-777777777777'

/** Годное значение условия по полю `type` с оператором `op`; undefined — без значения. */
function customSample(type: FieldType, op: FilterOperator): unknown {
  if (op === 'empty' || op === 'not_empty' || op === 'first_in_pipeline') return undefined
  if (op === 'in_team') return TEAM
  if (op === 'includes') return '2026-03-01'
  const one = (() => {
    switch (type) {
      case 'number':
      case 'money':
        return 10
      case 'date':
      case 'date_range':
        return '2026-03-01'
      case 'time':
        return '10:30'
      case 'single_option':
      case 'multi_option':
        return OPTION
      case 'boolean':
        return true
      case 'user':
        return 'user-1'
      case 'phone':
        return '+380501112233'
      case 'email':
        return 'a@example.com'
      default:
        return 'Київ'
    }
  })()
  if (op === 'between') return typeof one === 'number' ? [1, 2] : [one, one]
  if (op === 'in' || op === 'not_in') return [one]
  // «Несколько вариантов»: «є», «не є», «містить», «не містить» — набор вариантов.
  if (type === 'multi_option') return [one]
  return one
}

const sortedOps = (ops: readonly string[]) => [...ops].sort()

describe('операторы пользовательских полей по таблице spec.md', () => {
  it('ровно операторы своего типа у всех 15 типов; у начала и конца интервала — операторы даты', () => {
    expect(sortedOps(Object.keys(EXPECTED_CUSTOM))).toEqual(sortedOps(FIELD_TYPES))
    for (const type of FIELD_TYPES) {
      expect(sortedOps(customOperators(type)), type).toEqual(sortedOps(EXPECTED_CUSTOM[type]))
      expect(customOperators(type), type).toEqual(expect.arrayContaining(['empty', 'not_empty']))
    }
    for (const part of ['start', 'end'] as const) {
      expect(sortedOps(customOperators('date_range', part)), part).toEqual(sortedOps(ORDERED_OPS))
      expect(customOperators('date', part), `date.${part}`).toEqual([])
    }
  })

  it('parseFilter принимает оператор только у своих типов', () => {
    for (const type of FIELD_TYPES) {
      const field = { id: '88888888-8888-4888-8888-888888888888', code: 'f', type }
      const parts = type === 'date_range' ? [undefined, 'start', 'end'] : [undefined]
      for (const part of parts) {
        const ref = part ? `custom.${field.id}.${part}` : `custom.${field.id}`
        const allowed = part ? ORDERED_OPS : EXPECTED_CUSTOM[type]
        for (const op of FILTER_OPERATORS) {
          const value = customSample(part ? 'date' : type, op)
          const condition = value === undefined ? { field: ref, op } : { field: ref, op, value }
          const parsed = parseFilter('deals', { and: [condition] }, [field])
          const label = `${type}${part ? `.${part}` : ''} ${op}`
          if ((allowed as readonly string[]).includes(op)) {
            expect(parsed.ok, `${label}: ${JSON.stringify(parsed)}`).toBe(true)
          } else {
            expect(parsed, label).toMatchObject({ ok: false, error: { path: '.and.0.op' } })
          }
        }
      }
    }
  })

  it('значения новых операторов', () => {
    const one = {
      id: '99999999-9999-4999-8999-999999999999',
      code: 'one',
      type: 'single_option',
    } as const
    const who = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', code: 'who', type: 'user' } as const
    const txt = { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', code: 'txt', type: 'text' } as const
    const catalog = [...CATALOG, one, who, txt]
    const parse = (condition: Record<string, unknown>) =>
      parseFilter('deals', { and: [condition] }, catalog)

    // «Несколько вариантов»: набор вариантов без повторов, в нижнем регистре.
    expect(
      parse({ field: 'custom.many', op: 'eq', value: [OPTION.toUpperCase(), OPTION, OTHER] }),
    ).toEqual({
      ok: true,
      filter: { and: [{ field: `custom.${MANY.id}`, op: 'eq', value: [OPTION, OTHER] }] },
    })
    for (const op of ['eq', 'neq', 'contains', 'not_contains']) {
      expect(parse({ field: 'custom.many', op, value: [] }), op).toMatchObject({ ok: false })
      expect(parse({ field: 'custom.many', op, value: OPTION }), op).toMatchObject({ ok: false })
      expect(parse({ field: 'custom.many', op, value: ['не-uuid'] }), op).toMatchObject({
        ok: false,
      })
    }
    // «Один вариант»: «є» и «не є» — один вариант.
    expect(parse({ field: 'custom.one', op: 'neq', value: OPTION })).toMatchObject({ ok: true })
    expect(parse({ field: 'custom.one', op: 'eq', value: [OPTION] })).toMatchObject({ ok: false })
    // «Належить команді» — id команды; «я» и не uuid — ошибка.
    expect(parse({ field: 'custom.who', op: 'in_team', value: TEAM.toUpperCase() })).toEqual({
      ok: true,
      filter: { and: [{ field: `custom.${who.id}`, op: 'in_team', value: TEAM }] },
    })
    expect(parse({ field: 'custom.who', op: 'in_team', value: 'me' })).toMatchObject({ ok: false })
    // «Включає» — дата; у начала и конца интервала его нет.
    expect(parse({ field: 'custom.rng', op: 'includes', value: '2026-02-30' })).toMatchObject({
      ok: false,
    })
    expect(parse({ field: 'custom.rng.start', op: 'includes', value: '2026-02-01' })).toMatchObject(
      { ok: false, error: { path: '.and.0.op' } },
    )
    // Телефон: значение остаётся как введено, по ключу номера сравнивает сервер.
    expect(parse({ field: 'custom.ph', op: 'neq', value: '050 111 22 33' })).toEqual({
      ok: true,
      filter: { and: [{ field: `custom.${PH.id}`, op: 'neq', value: '050 111 22 33' }] },
    })
    // Текст: % и _ — обычные символы, значение не меняется.
    expect(parse({ field: 'custom.txt', op: 'not_starts_with', value: ' 50%_ ' })).toEqual({
      ok: true,
      filter: { and: [{ field: `custom.${txt.id}`, op: 'not_starts_with', value: '50%_' }] },
    })
  })
})

describe('parseFilter с пользовательскими полями', () => {
  it('приводит ссылку по коду к id, а значения — к единому виду', () => {
    const parsed = parseFilter(
      'deals',
      {
        and: [
          { field: 'custom.num', op: 'between', value: [1, 5] },
          { field: 'custom.rng.start', op: 'lt', value: '2026-02-01' },
          { field: 'custom.ph', op: 'eq', value: '050 111 22 33' },
          { field: 'custom.many', op: 'in', value: [OPTION.toUpperCase(), OPTION] },
          { field: 'title', op: 'contains', value: 'Альфа' },
        ],
      },
      CATALOG,
    )
    expect(parsed).toEqual({
      ok: true,
      filter: {
        and: [
          { field: `custom.${NUM.id}`, op: 'between', value: [1, 5] },
          { field: `custom.${RNG.id}.start`, op: 'lt', value: '2026-02-01' },
          { field: `custom.${PH.id}`, op: 'eq', value: '050 111 22 33' },
          { field: `custom.${MANY.id}`, op: 'in', value: [OPTION] },
          { field: 'title', op: 'contains', value: 'Альфа' },
        ],
      },
    })
  })

  it.each([
    ['оператор не своего типа', { field: 'custom.num', op: 'contains', value: 'x' }, '.op'],
    ['«от» больше «до»', { field: 'custom.num', op: 'between', value: [5, 1] }, '.value'],
    ['интервал без части', { field: 'custom.rng', op: 'lt', value: '2026-01-01' }, '.op'],
    ['несуществующая дата', { field: 'custom.rng.end', op: 'gt', value: '2026-02-30' }, '.value'],
    ['число вне предела', { field: 'custom.num', op: 'eq', value: 1e15 }, '.value'],
    ['between у системного поля', { field: 'amount', op: 'between', value: [1, 2] }, '.op'],
  ])('%s — ошибка с путём', (_label, condition, suffix) => {
    const parsed = parseFilter('deals', { and: [condition] }, CATALOG)
    expect(parsed.ok).toBe(false)
    if (!parsed.ok) {
      expect(parsed.error.path).toBe(`.and.0${suffix}`)
      expect(parsed.error.unknownCustomField).toBeUndefined()
    }
  })

  it('неизвестное поле — отдельная пометка (ответ 422)', () => {
    const parsed = parseFilter('deals', { and: [{ field: 'custom.nope', op: 'empty' }] }, CATALOG)
    expect(parsed).toMatchObject({ ok: false, error: { unknownCustomField: 'custom.nope' } })
  })
})

describe('сортировка, колонки и недоступные условия', () => {
  it('сортировка по полю — по id; «несколько вариантов» не сортируется', () => {
    expect(parseSort('deals', 'custom.num:desc', CATALOG)).toEqual({
      column: `custom.${NUM.id}`,
      direction: 'desc',
    })
    expect(parseSort('deals', 'custom.many:asc', CATALOG)).toBeNull()
  })

  it('колонки выгрузки: код и id, неизвестное поле помечено', () => {
    expect(parseColumns('deals', ['title', 'custom.num'], CATALOG)).toEqual({
      ok: true,
      columns: ['title', `custom.${NUM.id}`],
    })
    expect(parseColumns('deals', ['custom.nope'], CATALOG)).toEqual({
      ok: false,
      unknownCustomField: 'custom.nope',
    })
  })

  it('условия по недоступным полям убираются и считаются', () => {
    const filter = {
      or: [
        { field: `custom.${NUM.id}`, op: 'eq' as const, value: 1 },
        { and: [{ field: 'custom.99999999-9999-4999-8999-999999999999', op: 'empty' as const }] },
      ],
    }
    expect(withoutUnavailable(filter, CATALOG, new Set())).toEqual({
      filter: { or: [{ field: `custom.${NUM.id}`, op: 'eq', value: 1 }] },
      removed: 1,
    })
  })
})

describe('условия о закрытых роли воронках, этапах и сделках (тикет crm-build/33)', () => {
  const OPEN = '11111111-aaaa-4111-8111-111111111111'
  const CLOSED = '22222222-bbbb-4222-8222-222222222222'

  it('убираются и считаются; в списке значений остаются открытые', () => {
    const filter = {
      and: [
        { field: 'pipeline', op: 'in' as const, value: [OPEN, CLOSED.toUpperCase()] },
        { field: 'stage', op: 'was' as const, value: [CLOSED] },
        { field: 'stageEntered', op: 'eq' as const, value: { stage: CLOSED } },
        { or: [{ field: 'pipeline', op: 'eq' as const, value: CLOSED }] },
        { field: 'amount', op: 'gt' as const, value: 5 },
        { field: 'owner', op: 'empty' as const },
      ],
    }
    expect(withoutUnavailable(filter, CATALOG, new Set([CLOSED]))).toEqual({
      filter: {
        and: [
          { field: 'pipeline', op: 'in', value: [OPEN] },
          { field: 'amount', op: 'gt', value: 5 },
          { field: 'owner', op: 'empty' },
        ],
      },
      removed: 3,
    })
  })
})

// Пользовательские поля основного контакта и организации сделки (тикет crm-filters/16): в
// каталоге сделок — с отметкой `via`, в условии — `contact.custom.…`, `organization.custom.…`.
describe('поля контакта и организации в фильтре сделок', () => {
  const CITY = {
    id: '66666666-6666-4666-8666-666666666666',
    code: 'city',
    type: 'text',
    via: 'contact',
  } as const
  const MET = {
    id: '77777777-7777-4777-8777-777777777777',
    code: 'met',
    type: 'date_range',
    via: 'contact',
  } as const
  /** Поле организации с тем же кодом, что у поля сделки. */
  const ORG_NUM = {
    id: '88888888-8888-4888-8888-888888888888',
    code: 'num',
    type: 'text',
    via: 'organization',
  } as const
  const DEALS = [...CATALOG, CITY, MET, ORG_NUM]

  it('ссылка: префикс связанной записи, код или id, часть интервала', () => {
    expect(parseAnyCustomRef('contact.custom.city')).toEqual({ key: 'city', via: 'contact' })
    expect(parseAnyCustomRef(`organization.custom.${ORG_NUM.id}`)).toEqual({
      key: ORG_NUM.id,
      via: 'organization',
    })
    expect(parseAnyCustomRef(`contact.custom.${MET.id}.start`)).toEqual({
      key: MET.id,
      part: 'start',
      via: 'contact',
    })
    expect(parseAnyCustomRef('custom.num')).toEqual({ key: 'num' })
    for (const field of [
      'contact.name',
      'task.custom.x',
      'contact.custom.',
      'registration.custom.a',
    ]) {
      expect(parseAnyCustomRef(field), field).toBeNull()
    }
    // Колонки и сортировка списка берут только свои поля: у них ссылка — parseCustomRef.
    expect(parseCustomRef('contact.custom.city')).toBeNull()
  })

  it('parseFilter приводит ссылку к id; поле другой записи с тем же кодом — неизвестное', () => {
    expect(
      parseFilter(
        'deals',
        {
          and: [
            { field: 'contact.custom.city', op: 'contains', value: 'Київ' },
            { field: 'organization.custom.num', op: 'empty' },
            { field: 'custom.num', op: 'gt', value: 1 },
            { field: 'contact.custom.met.end', op: 'eq', value: { relative: 'this_week' } },
          ],
        },
        DEALS,
      ),
    ).toEqual({
      ok: true,
      filter: {
        and: [
          { field: `contact.custom.${CITY.id}`, op: 'contains', value: 'Київ' },
          { field: `organization.custom.${ORG_NUM.id}`, op: 'empty' },
          { field: `custom.${NUM.id}`, op: 'gt', value: 1 },
          { field: `contact.custom.${MET.id}.end`, op: 'eq', value: { relative: 'this_week' } },
        ],
      },
    })
    for (const field of [
      'custom.city',
      `custom.${CITY.id}`,
      'organization.custom.city',
      `contact.custom.${NUM.id}`,
      'contact.custom.nope',
    ]) {
      expect(
        parseFilter('deals', { and: [{ field, op: 'not_empty' }] }, DEALS),
        field,
      ).toMatchObject({ ok: false, error: { path: '.and.0.field', unknownCustomField: field } })
    }
    // У фильтра контактов префикса `contact.` нет (тикет crm-filters/22): неизвестное поле, 400.
    const other = parseFilter(
      'contacts',
      { and: [{ field: 'contact.custom.city', op: 'not_empty' }] },
      DEALS,
    )
    expect(other).toMatchObject({ ok: false, error: { path: '.and.0.field' } })
    expect(other.ok ? undefined : other.error.unknownCustomField).toBeUndefined()
  })

  it('«час неактивності» — не у полей контакта и организации', () => {
    expect(
      parseFilter('deals', {
        and: [{ field: 'contact.createdAt', op: 'lt', value: { relative: 'rotting' } }],
      }),
    ).toMatchObject({ ok: false, error: { path: '.and.0.value.relative' } })
  })

  it('сортировка и колонки — без полей связанных записей', () => {
    expect(parseSort('deals', 'contact.custom.city:asc', DEALS)).toBeNull()
    expect(parseSort('deals', `custom.${CITY.id}:asc`, DEALS)).toBeNull()
    expect(parseColumns('deals', [`custom.${CITY.id}`], DEALS)).toEqual({
      ok: false,
      unknownCustomField: `custom.${CITY.id}`,
    })
    expect(parseColumns('deals', ['custom.num'], DEALS)).toEqual({
      ok: true,
      columns: [`custom.${NUM.id}`],
    })
  })

  it('поле условия в каталоге: своё и связанной записи', () => {
    expect(customFieldOf(DEALS, `contact.custom.${CITY.id}`)).toEqual(CITY)
    expect(customFieldOf(DEALS, `organization.custom.${ORG_NUM.id}`)).toEqual(ORG_NUM)
    expect(customFieldOf(DEALS, `custom.${NUM.id}`)).toEqual(NUM)
    expect(customFieldOf(DEALS, `custom.${CITY.id}`)).toBeUndefined()
    expect(customFieldOf(DEALS, 'contact.name')).toBeUndefined()
  })

  it('условия по недоступным полям контакта и организации убираются и считаются', () => {
    const hidden = '99999999-9999-4999-8999-999999999999'
    const filter = {
      and: [
        { field: `contact.custom.${CITY.id}`, op: 'eq' as const, value: 'Київ' },
        { field: `contact.custom.${hidden}`, op: 'not_empty' as const },
        { or: [{ field: `organization.custom.${hidden}`, op: 'empty' as const }] },
        // Поле сделки не находится как поле организации.
        { field: `organization.custom.${NUM.id}`, op: 'empty' as const },
      ],
    }
    expect(withoutUnavailable(filter, DEALS, new Set())).toEqual({
      filter: { and: [{ field: `contact.custom.${CITY.id}`, op: 'eq', value: 'Київ' }] },
      removed: 3,
    })
  })
})
