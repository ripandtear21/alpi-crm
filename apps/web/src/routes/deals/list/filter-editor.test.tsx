import {
  customOperators,
  FILTER_FIELDS,
  type FieldDefinitionSummary,
  type FilterCondition,
  type FilterEntity,
  type FilterFieldSpec,
  type FilterGroup,
  type FilterOperator,
  groupParts,
  operatorsOf,
  type PipelineSummary,
  parseFilter,
  RELATIVE_PERIODS,
  type SavedFilterResponse,
  type SavedFilterVisibility,
} from '@alpi/shared'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { describe, expect, it, vi } from 'vitest'
import { typePart, typeWhole } from '../../../components/date-input/type-date.ts'
import { axeViolations } from '../../../components/filter-menu/axe.ts'
import { objectOf } from '../../../components/filter-menu/condition-row.tsx'
import { fakeFilter } from '../../../components/filter-menu/fake-filter-menu-api.ts'
import { createI18n } from '../../../i18n/index.ts'
import {
  FilterEditor,
  type FilterOptions,
  type FilterPreview,
  fromBlocks,
  type SaveFilterRequest,
  toBlocks,
} from './filter-editor.tsx'
import { dealFilterOptions, relatedFilterOptions } from './filter-options.ts'

// Редактор условий меню «Фільтр» (тикет crm-filters/07, пункт 4): каждый оператор по типам
// полей и каждая относительная дата собираются в дерево, которое принимает parseFilter; поля
// связанных записей; встроенный фильтр — только чтение; видимость по правам; «Зберегти»,
// «Зберегти як новий», «Видалити». Имена вымышленные.

const PIPELINE = '00000000-0000-4000-9800-000000000001'
const STAGE_NEW = '00000000-0000-4000-9800-000000000011'
const STAGE_CALL = '00000000-0000-4000-9800-000000000012'
const UPSELL = '00000000-0000-4000-9800-000000000002'
const STAGE_UPSELL = '00000000-0000-4000-9800-000000000021'
const TEAM = '00000000-0000-4000-9800-0000000000b1'
const PRODUCT = '00000000-0000-4000-9800-0000000000c1'
const TASK_TYPE = '00000000-0000-4000-9800-0000000000d1'

const PIPELINES: PipelineSummary[] = [
  {
    id: PIPELINE,
    code: 'alpi',
    name: 'ALPI',
    position: 1,
    isUpsell: false,
    archivedAt: null,
    stages: [
      { id: STAGE_NEW, pipelineId: PIPELINE, name: 'Новий лід', position: 1 },
      { id: STAGE_CALL, pipelineId: PIPELINE, name: 'Дзвінок', position: 2 },
    ],
  },
  {
    id: UPSELL,
    code: 'upsell',
    name: 'Допродаж',
    position: 2,
    isUpsell: true,
    archivedAt: null,
    stages: [{ id: STAGE_UPSELL, pipelineId: UPSELL, name: 'Пропозиція', position: 1 }],
  },
]

const OPTIONS: FilterOptions = dealFilterOptions(
  PIPELINES,
  [
    { id: 'user-1', name: 'Власник' },
    { id: 'user-2', name: 'Остап Тестовий' },
  ],
  {
    teams: [{ id: TEAM, name: 'Франч' }],
    products: [{ id: PRODUCT, name: 'Курс англійської' }],
    taskTypes: [{ id: TASK_TYPE, name: 'Дзвінок' }],
  },
)

let fields = 0
function custom(overrides: Partial<FieldDefinitionSummary> & { code: string }) {
  fields += 1
  return {
    id: `00000000-0000-4000-9800-${String(fields).padStart(12, '0')}`,
    entity: 'deal',
    groupId: 'group-1',
    type: 'text',
    position: 1,
    nameUk: overrides.code,
    nameRu: null,
    pipelines: 'all',
    required: { mode: 'none' },
    isImportant: false,
    isFrequentlyFiltered: false,
    firstValueAt: null,
    convertingTo: null,
    archivedAt: null,
    purgeRequestedAt: null,
    options: [],
    ...overrides,
  } as FieldDefinitionSummary
}

const OPTION_HOT = '00000000-0000-4000-9800-0000000000e1'
const OPTION_COLD = '00000000-0000-4000-9800-0000000000e2'
const OPTION_LEVEL_A = '00000000-0000-4000-9800-0000000000f1'
const OPTION_LEVEL_B = '00000000-0000-4000-9800-0000000000f2'
const CUSTOM: FieldDefinitionSummary[] = [
  custom({ code: 'score', type: 'number', nameUk: 'Бал' }),
  custom({ code: 'period', type: 'date_range', nameUk: 'Період навчання' }),
  custom({ code: 'visit', type: 'date', nameUk: 'Візит' }),
  custom({
    code: 'tags',
    type: 'multi_option',
    nameUk: 'Мітки',
    options: [
      { id: OPTION_HOT, nameUk: 'Гарячий', nameRu: null, position: 1, archivedAt: null },
      { id: OPTION_COLD, nameUk: 'Холодний', nameRu: null, position: 2, archivedAt: null },
    ],
  }),
  custom({ code: 'curator', type: 'user', nameUk: 'Куратор' }),
  custom({ code: 'paid', type: 'boolean', nameUk: 'Оплачено' }),
  custom({
    code: 'level',
    type: 'single_option',
    nameUk: 'Рівень',
    options: [
      { id: OPTION_LEVEL_A, nameUk: 'A1', nameRu: null, position: 1, archivedAt: null },
      { id: OPTION_LEVEL_B, nameUk: 'B2', nameRu: null, position: 2, archivedAt: null },
    ],
  }),
  custom({ code: 'note', type: 'text', nameUk: 'Примітка' }),
  custom({ code: 'office', type: 'address', nameUk: 'Адреса офісу' }),
  custom({ code: 'budget', type: 'money', nameUk: 'Бюджет' }),
  custom({ code: 'call_time', type: 'time', nameUk: 'Час дзвінка' }),
]

/** Сущность открытого редактора: по ней select() находит объект поля. */
let rendered: FilterEntity = 'deals'

function renderEditor({
  entity = 'deals',
  value = { and: [] },
  options = OPTIONS,
  saved,
  visibilities,
  ownTeams = [],
  onSave = vi.fn(async () => {}),
  onDelete,
  columns,
  preview,
  userId,
}: {
  entity?: FilterEntity
  value?: FilterGroup
  options?: FilterOptions
  saved?: SavedFilterResponse
  visibilities?: readonly SavedFilterVisibility[]
  ownTeams?: { id: string; name: string }[]
  onSave?: (request: SaveFilterRequest) => Promise<void>
  onDelete?: (filter: SavedFilterResponse) => Promise<void>
  columns?: readonly string[]
  preview?: (filter: FilterGroup) => Promise<FilterPreview>
  userId?: string
} = {}) {
  rendered = entity
  const onApply = vi.fn<(filter: FilterGroup) => void>()
  render(
    <I18nextProvider i18n={createI18n('uk')}>
      <FilterEditor
        entity={entity}
        open
        value={value}
        options={options}
        customFields={entity === 'deals' ? CUSTOM : []}
        onApply={onApply}
        onClose={() => {}}
        {...(saved ? { saved } : {})}
        {...(visibilities ? { visibilities } : {})}
        ownTeams={ownTeams}
        onSave={onSave}
        {...(onDelete ? { onDelete } : {})}
        {...(columns ? { columns } : {})}
        {...(preview ? { preview } : {})}
        {...(userId ? { userId } : {})}
      />
    </I18nextProvider>,
  )
  return { onApply }
}

const panel = () => screen.getByRole('dialog')
const rows = () => Array.from(panel().querySelectorAll<HTMLElement>('fieldset.filter-condition'))

/** Новое условие в блоке «ВСЕ» (первая «Додати умову» окна). */
function addRow(): HTMLElement {
  const buttons = within(panel()).getAllByRole('button', { name: 'Додати умову' })
  fireEvent.click(buttons[0] as HTMLElement)
  return rows().at(-1) as HTMLElement
}

/**
 * Выбор в строке условия. «Поле» — сначала его объект (в выборе поля — только поля объекта,
 * тикет crm-pipedrive-look/65); несколько значений — по одному в чипы.
 */
function select(row: HTMLElement, label: string, value: string | string[]) {
  if (label === 'Поле' && typeof value === 'string') {
    fireEvent.change(within(row).getByLabelText("Об'єкт"), {
      target: { value: objectOf(rendered, value) },
    })
  }
  for (const one of Array.isArray(value) ? value : [value]) {
    fireEvent.change(within(row).getByLabelText(label), { target: { value: one } })
  }
}

function offeredOps(row: HTMLElement): string[] {
  const control = within(row).getByLabelText('Умова') as HTMLSelectElement
  return Array.from(control.options, (option) => option.value)
}

function applied(
  onApply: ReturnType<typeof renderEditor>['onApply'],
  entity: FilterEntity = 'deals',
): FilterCondition[] {
  fireEvent.click(within(panel()).getByRole('button', { name: 'Застосувати' }))
  expect(within(panel()).queryByText('Заповніть значення в усіх умовах.')).toBeNull()
  expect(onApply).toHaveBeenCalledOnce()
  const tree = onApply.mock.calls[0]?.[0] as FilterGroup
  const parsed = parseFilter(entity, tree, entity === 'deals' ? CUSTOM : [])
  expect(parsed).toMatchObject({ ok: true })
  return groupParts(tree).items as FilterCondition[]
}

const VALUELESS: readonly FilterOperator[] = ['empty', 'not_empty', 'first_in_pipeline']
const specOf = (field: string) =>
  (FILTER_FIELDS.deals as Record<string, FilterFieldSpec>)[field] as FilterFieldSpec
const customKey = (code: string, part?: 'start' | 'end') => {
  const field = CUSTOM.find((f) => f.code === code) as FieldDefinitionSummary
  return `custom.${field.id}${part ? `.${part}` : ''}`
}

type Fill = (row: HTMLElement, op: FilterOperator) => void

const exactDate: Fill = (row) => {
  select(row, 'Період', 'exact')
  select(row, 'Значення', '2026-11-01')
}
/** Дата пользовательского поля: «між» — две даты, иначе — точная дата. */
const customDate: Fill = (row, op) => {
  if (op === 'between') {
    select(row, 'Від', '2026-11-01')
    select(row, 'До', '2026-11-30')
  } else exactDate(row, op)
}
const text =
  (value: string): Fill =>
  (row) =>
    select(row, 'Значення', value)
const pick =
  (one: string, many: string[]): Fill =>
  (row, op) =>
    select(row, 'Значення', op === 'in' || op === 'not_in' || op === 'was' ? many : one)

/** Поле, его операторы (белый список сервера) и как заполнить значение каждого. */
const CASES: { name: string; field: string; ops: readonly FilterOperator[]; fill: Fill }[] = [
  {
    name: 'связь (воронка)',
    field: 'pipeline',
    ops: operatorsOf(specOf('pipeline')),
    fill: pick(PIPELINE, [PIPELINE, UPSELL]),
  },
  {
    name: 'этап, в том числе «був» и «на першому місці»',
    field: 'stage',
    ops: operatorsOf(specOf('stage')),
    fill: pick(STAGE_NEW, [STAGE_CALL, STAGE_UPSELL]),
  },
  {
    name: 'пользователь: «я», люди, команда',
    field: 'owner',
    ops: operatorsOf(specOf('owner')),
    fill: (row, op) =>
      select(
        row,
        'Значення',
        op === 'in_team' ? TEAM : op.endsWith('in') ? ['me', 'user-2'] : 'me',
      ),
  },
  {
    name: 'один вариант (статус)',
    field: 'status',
    ops: operatorsOf(specOf('status')),
    fill: pick('won', ['won', 'lost']),
  },
  {
    name: 'число',
    field: 'amount',
    ops: operatorsOf(specOf('amount')),
    fill: (row) => select(row, 'Значення', '500'),
  },
  {
    name: 'дата с «порожньо»',
    field: 'wonAt',
    ops: operatorsOf(specOf('wonAt')),
    fill: exactDate,
  },
  {
    name: 'текст',
    field: 'title',
    ops: operatorsOf(specOf('title')),
    fill: (row) => select(row, 'Значення', 'курс'),
  },
  {
    name: 'да/нет («задача виконана»)',
    field: 'task.done',
    ops: operatorsOf(specOf('task.done')),
    fill: (row) => select(row, 'Значення', 'true'),
  },
  {
    name: '«увійшов на етап»',
    field: 'stageEntered',
    ops: operatorsOf(specOf('stageEntered')),
    fill: (row, op) => {
      select(row, 'Етап', STAGE_CALL)
      if (op === 'eq' || op === 'neq') select(row, 'Період', 'any')
      else exactDate(row, op)
    },
  },
  {
    name: 'пользовательское число, «між»',
    field: customKey('score'),
    ops: customOperators('number'),
    fill: (row, op) => {
      if (op === 'between') {
        select(row, 'Від', '5')
        select(row, 'До', '10')
      } else select(row, 'Значення', '7')
    },
  },
  {
    name: 'пользовательский период «з — по» целиком',
    field: customKey('period'),
    ops: customOperators('date_range'),
    fill: (row) => select(row, 'Значення', '2026-11-01'),
  },
  {
    name: 'начало пользовательского периода',
    field: customKey('period', 'start'),
    ops: customOperators('date_range', 'start'),
    fill: customDate,
  },
  {
    name: 'конец пользовательского периода',
    field: customKey('period', 'end'),
    ops: customOperators('date_range', 'end'),
    fill: customDate,
  },
  {
    name: 'пользовательская дата',
    field: customKey('visit'),
    ops: customOperators('date'),
    fill: customDate,
  },
  {
    name: 'несколько вариантов',
    field: customKey('tags'),
    ops: customOperators('multi_option'),
    fill: (row) => select(row, 'Значення', [OPTION_HOT]),
  },
  {
    name: 'пользовательский пользователь с командой',
    field: customKey('curator'),
    ops: customOperators('user'),
    fill: (row, op) =>
      select(row, 'Значення', op === 'in_team' ? TEAM : op.endsWith('in') ? ['me'] : 'me'),
  },
  {
    name: 'пользовательское да/нет',
    field: customKey('paid'),
    ops: customOperators('boolean'),
    fill: (row) => select(row, 'Значення', 'false'),
  },
  {
    name: 'пользовательский один вариант, с «порожньо»',
    field: customKey('level'),
    ops: customOperators('single_option'),
    fill: pick(OPTION_LEVEL_A, [OPTION_LEVEL_A, OPTION_LEVEL_B]),
  },
  {
    name: 'пользовательский текст',
    field: customKey('note'),
    ops: customOperators('text'),
    fill: text('важливо'),
  },
  {
    name: 'пользовательский адрес',
    field: customKey('office'),
    ops: customOperators('address'),
    fill: text('Київ'),
  },
  {
    name: 'пользовательская сумма, «між»',
    field: customKey('budget'),
    ops: customOperators('money'),
    fill: (row, op) => {
      if (op === 'between') {
        select(row, 'Від', '100')
        select(row, 'До', '900')
      } else select(row, 'Значення', '250')
    },
  },
  {
    name: 'пользовательское время, «між»',
    field: customKey('call_time'),
    ops: customOperators('time'),
    fill: (row, op) => {
      if (op === 'between') {
        select(row, 'Від', '09:00')
        select(row, 'До', '18:00')
      } else select(row, 'Значення', '10:30')
    },
  },
]

describe('редактор условий: операторы по типам', { timeout: 30_000 }, () => {
  it.each(CASES)(
    '$name: каждый оператор собирается в дерево parseFilter',
    ({ field, ops, fill }) => {
      const { onApply } = renderEditor()
      for (const op of ops) {
        const row = addRow()
        select(row, 'Поле', field)
        expect(offeredOps(row)).toEqual([...ops])
        select(row, 'Умова', op)
        if (!VALUELESS.includes(op)) fill(rows().at(-1) as HTMLElement, op)
      }
      const items = applied(onApply)
      expect(items.map((item) => item.op)).toEqual([...ops])
      expect(new Set(items.map((item) => item.field))).toEqual(new Set([field]))
    },
  )

  it('подписи операторов даты и нескольких вариантов — по таблице spec.md', () => {
    renderEditor()
    const date = addRow()
    select(date, 'Поле', 'createdAt')
    const labels = (row: HTMLElement) =>
      Array.from((within(row).getByLabelText('Умова') as HTMLSelectElement).options, (o) =>
        o.textContent?.trim(),
      )
    expect(labels(date)).toEqual(['є', 'не є', 'до', 'точно або до', 'після', 'точно або після'])
    const tags = addRow()
    select(tags, 'Поле', customKey('tags'))
    expect(labels(tags)).toEqual([
      'є',
      'не є',
      'містить',
      'не містить',
      'містить що-небудь з',
      'не містить нічого з',
      'порожнє',
      'заповнене',
    ])
  })
})

describe('редактор условий: относительные даты', { timeout: 30_000 }, () => {
  const periodValues = (row: HTMLElement) =>
    Array.from((within(row).getByLabelText('Період') as HTMLSelectElement).options, (o) => o.value)

  it('каждая относительная дата собирается в дерево parseFilter', () => {
    const { onApply } = renderEditor()
    const row = addRow()
    select(row, 'Поле', 'createdAt')
    select(row, 'Умова', 'gte')
    const modes = periodValues(row).filter((mode) => mode !== 'exact')
    // Одна строка: каждое правило выбирается по очереди и применяется — дерево проверяет
    // parseFilter, значение правила собирается в список.
    const values = modes.map((mode, index) => {
      select(rows()[0] as HTMLElement, 'Період', mode)
      if (mode.startsWith('custom:')) select(rows()[0] as HTMLElement, 'Кількість днів', '7')
      fireEvent.click(within(panel()).getByRole('button', { name: 'Застосувати' }))
      expect(within(panel()).queryByText('Заповніть значення в усіх умовах.')).toBeNull()
      const tree = onApply.mock.calls[index]?.[0] as FilterGroup
      expect(parseFilter('deals', tree, CUSTOM)).toMatchObject({ ok: true })
      return (groupParts(tree).items[0] as FilterCondition).value
    })
    const periods = values.flatMap((v) =>
      typeof v === 'object' && v !== null && 'relative' in v && !('n' in v) ? [v.relative] : [],
    )
    expect(new Set(periods)).toEqual(new Set([...RELATIVE_PERIODS, 'now', 'rotting']))
    expect(values).toEqual(
      expect.arrayContaining([
        ...[12, 9, 6, 5, 4, 3, 2, 1].map((n) => ({ relative: 'months_ago', n })),
        ...[3, 2, 1].map((n) => ({ relative: 'weeks_ago', n })),
        ...[5, 4, 3].map((n) => ({ relative: 'days_ago', n })),
        ...[1, 2, 3].map((n) => ({ relative: 'weeks_ahead', n })),
        ...[1, 2, 3, 4, 5, 6].map((n) => ({ relative: 'months_ahead', n })),
        { relative: 'days_ago', n: 7 },
        { relative: 'days_ahead', n: 7 },
      ]),
    )
  })

  it('«зараз» и «час неактивності» — не у «є»; «час неактивності» — только у дат самой сделки', () => {
    renderEditor()
    const eq = addRow()
    select(eq, 'Поле', 'createdAt')
    select(eq, 'Умова', 'eq')
    expect(periodValues(eq)).not.toContain('moment:now')
    expect(periodValues(eq)).not.toContain('moment:rotting')
    expect(periodValues(eq)).toContain('period:today')

    const task = addRow()
    select(task, 'Поле', 'task.startDate')
    select(task, 'Умова', 'lt')
    expect(periodValues(task)).toContain('moment:now')
    expect(periodValues(task)).not.toContain('moment:rotting')

    const entered = addRow()
    select(entered, 'Поле', 'stageEntered')
    select(entered, 'Умова', 'lt')
    expect(periodValues(entered)).not.toContain('moment:rotting')
    expect(periodValues(entered)).not.toContain('any')
  })

  it('у контактов «час неактивності» нет', () => {
    renderEditor({ entity: 'contacts' })
    const row = addRow()
    select(row, 'Поле', 'createdAt')
    select(row, 'Умова', 'lt')
    expect(periodValues(row)).not.toContain('moment:rotting')
  })

  it('сохранённая относительная дата открывается выбранной', () => {
    renderEditor({
      value: { and: [{ field: 'createdAt', op: 'lt', value: { relative: 'months_ago', n: 3 } }] },
    })
    const row = rows()[0] as HTMLElement
    expect((within(row).getByLabelText('Період') as HTMLSelectElement).value).toBe(
      'offset:months_ago:3',
    )
  })
})

describe('редактор условий: поля связанных записей', { timeout: 30_000 }, () => {
  it('поля разложены по объектам; свои пользовательские — «Додаткові поля» объекта «Угода»', () => {
    renderEditor()
    const row = addRow()
    const objects = Array.from(
      (within(row).getByLabelText("Об'єкт") as HTMLSelectElement).options,
      (option) => option.textContent,
    )
    expect(objects).toEqual(['Угода', 'Контакт', 'Організація', 'Товар', 'Задача', 'Реєстрація'])
    const field = within(row).getByLabelText('Поле') as HTMLSelectElement
    expect(Array.from(field.querySelectorAll('optgroup'), (group) => group.label)).toEqual([
      'Додаткові поля',
    ])
    expect(Array.from(field.options, (option) => option.value)).toContain(customKey('score'))
    expect(Array.from(field.options, (option) => option.value)).not.toContain('contact.name')
  })

  it('контакт, организация, товар, задача, регистрация, «Етап — був», «Увійшов на етап» собираются', () => {
    const { onApply } = renderEditor()
    const steps: [string, FilterOperator, Fill][] = [
      ['contact.name', 'contains', (row) => select(row, 'Значення', 'Ірина')],
      ['contact.language', 'eq', (row) => select(row, 'Значення', 'uk')],
      ['organization.name', 'starts_with', (row) => select(row, 'Значення', 'Мельник')],
      ['product', 'in', (row) => select(row, 'Значення', [PRODUCT])],
      ['product.quantity', 'gte', (row) => select(row, 'Значення', '2')],
      ['task.type', 'eq', (row) => select(row, 'Значення', TASK_TYPE)],
      ['task.owner', 'eq', (row) => select(row, 'Значення', 'user-2')],
      ['task.result', 'eq', (row) => select(row, 'Значення', 'no_answer')],
      ['registration.registeredAt', 'eq', (row) => select(row, 'Період', 'period:last_month')],
      ['registration.utmSource', 'eq', (row) => select(row, 'Значення', 'facebook')],
      ['stage', 'was', (row) => select(row, 'Значення', [STAGE_CALL])],
      [
        'stageEntered',
        'gt',
        (row) => {
          select(row, 'Етап', STAGE_NEW)
          select(row, 'Період', 'offset:weeks_ago:1')
        },
      ],
    ]
    for (const [field, op, fill] of steps) {
      const row = addRow()
      select(row, 'Поле', field)
      select(row, 'Умова', op)
      fill(rows().at(-1) as HTMLElement, op)
    }
    const items = applied(onApply)
    expect(items).toEqual([
      { field: 'contact.name', op: 'contains', value: 'Ірина' },
      { field: 'contact.language', op: 'eq', value: 'uk' },
      { field: 'organization.name', op: 'starts_with', value: 'Мельник' },
      { field: 'product', op: 'in', value: [PRODUCT] },
      { field: 'product.quantity', op: 'gte', value: 2 },
      { field: 'task.type', op: 'eq', value: TASK_TYPE },
      { field: 'task.owner', op: 'eq', value: 'user-2' },
      { field: 'task.result', op: 'eq', value: 'no_answer' },
      { field: 'registration.registeredAt', op: 'eq', value: { relative: 'last_month' } },
      { field: 'registration.utmSource', op: 'eq', value: 'facebook' },
      { field: 'stage', op: 'was', value: [STAGE_CALL] },
      {
        field: 'stageEntered',
        op: 'gt',
        value: { stage: STAGE_NEW, at: { relative: 'weeks_ago', n: 1 } },
      },
    ])
  })

  it('этапы всех воронок — с именем воронки', () => {
    renderEditor()
    const row = addRow()
    select(row, 'Поле', 'stageEntered')
    const stages = Array.from(
      (within(row).getByLabelText('Етап') as HTMLSelectElement).options,
      (o) => o.textContent,
    )
    expect(stages).toEqual([
      'Оберіть…',
      'ALPI — Новий лід',
      'ALPI — Дзвінок',
      'Допродаж — Пропозиція',
    ])
  })
})

describe('редактор условий: связанные записи контактов и организаций (crm-filters/22)', {
  timeout: 30_000,
}, () => {
  const related = (): FilterOptions =>
    relatedFilterOptions(
      PIPELINES,
      [
        { id: 'user-1', name: 'Власник' },
        { id: 'user-2', name: 'Остап Тестовий' },
      ],
      {
        teams: [{ id: TEAM, name: 'Франч' }],
        products: [{ id: PRODUCT, name: 'Курс англійської' }],
        taskTypes: [{ id: TASK_TYPE, name: 'Дзвінок' }],
      },
    )

  function groupsOf(row: HTMLElement): string[] {
    return Array.from(
      (within(row).getByLabelText("Об'єкт") as HTMLSelectElement).options,
      (option) => option.textContent ?? '',
    )
  }

  /** Подпись поля в выборе (после выбора его объекта) и полная — в легенде строки. */
  function optionLabel(row: HTMLElement, value: string): [string | null | undefined, string] {
    select(row, 'Поле', value)
    const control = within(row).getByLabelText('Поле') as HTMLSelectElement
    const short = Array.from(control.options).find((option) => option.value === value)?.textContent
    return [short, row.querySelector('legend')?.textContent ?? '']
  }

  function build(steps: [string, FilterOperator, Fill | null][]) {
    for (const [field, op, fill] of steps) {
      const row = addRow()
      select(row, 'Поле', field)
      select(row, 'Умова', op)
      fill?.(rows().at(-1) as HTMLElement, op)
    }
  }

  it('у контактов — группы «Людина», «Організація», «Угода», «Задача», «Товар»', () => {
    renderEditor({ entity: 'contacts', options: related() })
    const row = addRow()
    expect(groupsOf(row)).toEqual(['Людина', 'Організація', 'Угода', 'Задача', 'Товар'])
    expect(optionLabel(row, 'deal.stage')).toEqual(['Етап', 'Угода: Етап'])
    expect(optionLabel(row, 'task.type')).toEqual(['Тип задачі', 'Задача: Тип задачі'])
    expect(optionLabel(row, 'product')).toEqual(['Товар', 'Товар'])
    expect(optionLabel(row, 'organization.name')).toEqual(['Назва', 'Організація: Назва'])
  })

  it('у организаций — группы «Організація», «Людина», «Угода», «Задача», «Товар»', () => {
    renderEditor({ entity: 'organizations', options: related() })
    const row = addRow()
    expect(groupsOf(row)).toEqual(['Організація', 'Людина', 'Угода', 'Задача', 'Товар'])
    expect(optionLabel(row, 'contact.language')).toEqual(['Мова', 'Людина: Мова'])
    expect(optionLabel(row, 'deal.status')).toEqual(['Статус', 'Угода: Статус'])
  })

  it('поля «Угода», «Задача», «Товар», «Організація» у контактов собираются в дерево parseFilter', () => {
    const { onApply } = renderEditor({ entity: 'contacts', options: related() })
    build([
      ['deal.stage', 'eq', (row) => select(row, 'Значення', STAGE_NEW)],
      ['deal.stage', 'was', (row) => select(row, 'Значення', [STAGE_CALL])],
      ['deal.status', 'eq', (row) => select(row, 'Значення', 'won')],
      ['deal.amount', 'gt', (row) => select(row, 'Значення', '1000')],
      ['deal.owner', 'eq', (row) => select(row, 'Значення', 'user-2')],
      [
        'deal.stageEntered',
        'eq',
        (row) => {
          select(row, 'Етап', STAGE_NEW)
          select(row, 'Період', 'any')
        },
      ],
      ['deal.updatedAt', 'lt', (row) => select(row, 'Період', 'moment:rotting')],
      ['task.type', 'eq', (row) => select(row, 'Значення', TASK_TYPE)],
      ['task.done', 'eq', (row) => select(row, 'Значення', 'true')],
      ['product', 'in', (row) => select(row, 'Значення', [PRODUCT])],
      ['product.name', 'contains', (row) => select(row, 'Значення', 'курс')],
      ['organization.name', 'starts_with', (row) => select(row, 'Значення', 'Альфа')],
    ])
    expect(applied(onApply, 'contacts')).toEqual([
      { field: 'deal.stage', op: 'eq', value: STAGE_NEW },
      { field: 'deal.stage', op: 'was', value: [STAGE_CALL] },
      { field: 'deal.status', op: 'eq', value: 'won' },
      { field: 'deal.amount', op: 'gt', value: 1000 },
      { field: 'deal.owner', op: 'eq', value: 'user-2' },
      { field: 'deal.stageEntered', op: 'eq', value: { stage: STAGE_NEW } },
      { field: 'deal.updatedAt', op: 'lt', value: { relative: 'rotting' } },
      { field: 'task.type', op: 'eq', value: TASK_TYPE },
      { field: 'task.done', op: 'eq', value: true },
      { field: 'product', op: 'in', value: [PRODUCT] },
      { field: 'product.name', op: 'contains', value: 'курс' },
      { field: 'organization.name', op: 'starts_with', value: 'Альфа' },
    ])
  })

  it('поля «Людина», «Угода», «Задача», «Товар» у организаций собираются в дерево parseFilter', () => {
    const { onApply } = renderEditor({ entity: 'organizations', options: related() })
    build([
      ['contact.language', 'eq', (row) => select(row, 'Значення', 'uk')],
      ['deal.status', 'eq', (row) => select(row, 'Значення', 'won')],
      ['deal.wonAt', 'empty', null],
      ['task.done', 'eq', (row) => select(row, 'Значення', 'true')],
      ['task.owner', 'eq', (row) => select(row, 'Значення', 'me')],
      ['product', 'eq', (row) => select(row, 'Значення', PRODUCT)],
    ])
    expect(applied(onApply, 'organizations')).toEqual([
      { field: 'contact.language', op: 'eq', value: 'uk' },
      { field: 'deal.status', op: 'eq', value: 'won' },
      { field: 'deal.wonAt', op: 'empty' },
      { field: 'task.done', op: 'eq', value: true },
      { field: 'task.owner', op: 'eq', value: 'me' },
      { field: 'product', op: 'eq', value: PRODUCT },
    ])
  })
})

describe('редактор условий: сохранение', () => {
  const HOT = fakeFilter({
    name: 'Гарячі ліди',
    visibility: 'team',
    conditions: { and: [{ field: 'status', op: 'eq', value: 'open' }] },
  })
  // Общий фильтр коллеги, который менять нельзя: стартовые фильтры проекта — такие же
  // общие (решение владельца 2026-12-04, тикет crm-filters/29), особого случая у них нет.
  const LOST = fakeFilter({
    name: 'Усі програні',
    visibility: 'project',
    ownerId: 'user-2',
    canEdit: false,
    conditions: { and: [{ field: 'status', op: 'eq', value: 'lost' }] },
  })

  it('фильтр без canEdit — только чтение и «Зберегти як новий» с именем из окна', async () => {
    const onSave = vi.fn<(request: SaveFilterRequest) => Promise<void>>(async () => {})
    renderEditor({ saved: LOST, value: LOST.conditions, onSave, onDelete: vi.fn() })
    expect(
      within(panel()).getByText('Цей фільтр змінювати не можна — збережіть його копію.'),
    ).toBeTruthy()
    const row = rows()[0] as HTMLElement
    expect((within(row).getByLabelText('Поле') as HTMLSelectElement).disabled).toBe(true)
    expect((within(row).getByLabelText('Умова') as HTMLSelectElement).disabled).toBe(true)
    for (const name of ['Застосувати', 'Зберегти', 'Видалити', 'Додати умову', 'Додати групу']) {
      expect(within(panel()).queryByRole('button', { name })).toBeNull()
    }

    fireEvent.change(within(panel()).getByLabelText('Назва фільтра'), {
      target: { value: 'Мої програні' },
    })
    fireEvent.click(within(panel()).getByRole('button', { name: 'Зберегти як новий' }))
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce())
    expect(onSave).toHaveBeenCalledWith({
      id: null,
      name: 'Мої програні',
      visibility: 'personal',
      conditions: LOST.conditions,
    })
  })

  it('копия фильтра чужой команды: команду не выбрали — копия личная, выбрали — этой команде', async () => {
    const onSave = vi.fn<(request: SaveFilterRequest) => Promise<void>>(async () => {})
    const theirs = fakeFilter({ name: 'Фільтр Заходу', visibility: 'team', teamId: 'west' })
    renderEditor({
      saved: theirs,
      value: theirs.conditions,
      visibilities: ['personal', 'team'],
      ownTeams: [
        { id: 'north', name: 'Північ' },
        { id: 'south', name: 'Південь' },
      ],
      onSave,
    })
    const copy = within(panel()).getByRole('button', { name: 'Зберегти як новий' })
    fireEvent.click(copy)
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce())
    expect(onSave.mock.lastCall?.[0]).toMatchObject({ id: null, visibility: 'personal' })
    await waitFor(() => expect((copy as HTMLButtonElement).disabled).toBe(false))
    fireEvent.change(within(panel()).getByLabelText('Видимість'), {
      target: { value: 'team:south' },
    })
    fireEvent.click(copy)
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(2))
    expect(onSave.mock.lastCall?.[0]).toMatchObject({ visibility: 'team', teamId: 'south' })
  })

  it('видимость «Загальний фільтр» не предлагается без права', () => {
    renderEditor({ visibilities: ['personal', 'team'] })
    const visibility = within(panel()).getByLabelText('Видимість') as HTMLSelectElement
    expect(Array.from(visibility.options, (o) => o.textContent)).toEqual(['Особистий', 'Команда'])
  })

  it('фильтр проекта у неадминистратора: видимость видна, но не меняется', () => {
    const shared = fakeFilter({ name: 'Спільний', visibility: 'project' })
    renderEditor({ saved: shared, value: shared.conditions, visibilities: ['personal', 'team'] })
    const visibility = within(panel()).getByLabelText('Видимість') as HTMLSelectElement
    expect(visibility.value).toBe('project')
    expect(visibility.disabled).toBe(true)
  })

  it('«Зберегти» меняет открытый фильтр, «Зберегти як новий» — создаёт', async () => {
    const onSave = vi.fn<(request: SaveFilterRequest) => Promise<void>>(async () => {})
    renderEditor({
      saved: HOT,
      value: HOT.conditions,
      onSave,
      visibilities: ['personal', 'team', 'project'],
    })
    select(rows()[0] as HTMLElement, 'Значення', 'won')
    expect((within(panel()).getByLabelText('Назва фільтра') as HTMLInputElement).value).toBe(
      'Гарячі ліди',
    )
    expect((within(panel()).getByLabelText('Видимість') as HTMLSelectElement).value).toBe('team')

    fireEvent.click(within(panel()).getByRole('button', { name: 'Зберегти' }))
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1))
    expect(onSave).toHaveBeenLastCalledWith({
      id: HOT.id,
      name: 'Гарячі ліди',
      visibility: 'team',
      conditions: { and: [{ field: 'status', op: 'eq', value: 'won' }] },
    })

    fireEvent.change(within(panel()).getByLabelText('Назва фільтра'), {
      target: { value: 'Виграні' },
    })
    fireEvent.change(within(panel()).getByLabelText('Видимість'), { target: { value: 'project' } })
    fireEvent.click(within(panel()).getByRole('button', { name: 'Зберегти як новий' }))
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(2))
    expect(onSave).toHaveBeenLastCalledWith({
      id: null,
      name: 'Виграні',
      visibility: 'project',
      conditions: { and: [{ field: 'status', op: 'eq', value: 'won' }] },
    })
  })

  it('незаполненное условие не сохраняется', async () => {
    const onSave = vi.fn(async () => {})
    renderEditor({ onSave })
    addRow()
    select(rows()[0] as HTMLElement, 'Поле', 'amount')
    fireEvent.change(within(panel()).getByLabelText('Назва фільтра'), {
      target: { value: 'Суми' },
    })
    fireEvent.click(within(panel()).getByRole('button', { name: 'Зберегти' }))
    expect(await within(panel()).findByText('Заповніть значення в усіх умовах.')).toBeTruthy()
    expect(onSave).not.toHaveBeenCalled()
  })

  // Тикет crm-pipedrive-look/87.
  it('недописанная дата, год 0026 и 20265 не сохраняются: ошибка у поля', async () => {
    const onSave = vi.fn(async () => {})
    renderEditor({ onSave })
    addRow()
    const row = rows()[0] as HTMLElement
    select(row, 'Поле', 'createdAt')
    select(row, 'Умова', 'gt')
    fireEvent.change(within(panel()).getByLabelText('Назва фільтра'), { target: { value: 'Дати' } })
    const date = within(row).getByLabelText('Значення')
    const press = () => fireEvent.click(within(panel()).getByRole('button', { name: 'Зберегти' }))
    typePart(date)
    fireEvent.blur(date)
    press()
    expect(within(row).getByText('Введіть дату повністю або очистьте поле.')).toBeTruthy()
    for (const day of ['0026-12-31', '20265-12-31']) {
      typeWhole(date, day)
      fireEvent.blur(date)
      press()
      expect(within(row).getByText('Рік має бути від 1800 до 2999.')).toBeTruthy()
    }
    expect(onSave).not.toHaveBeenCalled()
    typeWhole(date, '2026-12-31')
    press()
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce())
  })

  it('отказ сервера при сохранении — сообщение, окно открыто', async () => {
    const onSave = vi.fn(async () => {
      throw new Error('500')
    })
    renderEditor({ onSave })
    fireEvent.change(within(panel()).getByLabelText('Назва фільтра'), {
      target: { value: 'Порожній' },
    })
    fireEvent.click(within(panel()).getByRole('button', { name: 'Зберегти' }))
    expect(await within(panel()).findByText('Не вдалося зберегти фільтр.')).toBeTruthy()
  })

  it('«Видалити» — после подтверждения', async () => {
    const onDelete = vi.fn<(filter: SavedFilterResponse) => Promise<void>>(async () => {})
    renderEditor({ saved: HOT, value: HOT.conditions, onDelete })
    fireEvent.click(within(panel()).getByRole('button', { name: 'Видалити' }))
    expect(
      within(panel()).getByText('Видалити фільтр «Гарячі ліди»? Відновити його не можна.'),
    ).toBeTruthy()
    expect(onDelete).not.toHaveBeenCalled()
    const confirm = within(
      within(panel()).getByRole('region', { name: /^Видалити фільтр «Гарячі ліди»/ }),
    ).getByRole('button', { name: 'Видалити' })
    fireEvent.click(confirm as HTMLElement)
    await waitFor(() => expect(onDelete).toHaveBeenCalledWith(HOT))
  })

  it('«Застосувати» — условия окна без сохранения', () => {
    const onSave = vi.fn(async () => {})
    const { onApply } = renderEditor({ onSave })
    const row = addRow()
    select(row, 'Поле', 'title')
    select(row, 'Умова', 'contains')
    select(row, 'Значення', 'курс')
    expect(applied(onApply)).toEqual([{ field: 'title', op: 'contains', value: 'курс' }])
    expect(onSave).not.toHaveBeenCalled()
  })
})

describe('редактор условий: столбцы фильтра и «Попередній перегляд» (crm-filters/23)', () => {
  const COLUMNS = ['title', 'amount', 'owner']
  const SAVE_COLUMNS = 'Зберегти вибрані стовпці з фільтром'

  // Имя, видимость и галочка — в самом окне (тикет crm-pipedrive-look/65), формы сохранения нет.
  const box = () =>
    within(panel()).getByRole('checkbox', { name: SAVE_COLUMNS }) as HTMLInputElement

  function saveAs(name: string, check?: boolean) {
    fireEvent.change(within(panel()).getByLabelText('Назва фільтра'), { target: { value: name } })
    if (check !== undefined && box().checked !== check) fireEvent.click(box())
    fireEvent.click(within(panel()).getByRole('button', { name: 'Зберегти' }))
  }

  it('галочка сохраняет текущие столбцы списка в их порядке', async () => {
    const onSave = vi.fn<(request: SaveFilterRequest) => Promise<void>>(async () => {})
    renderEditor({
      onSave,
      columns: COLUMNS,
      value: { and: [{ field: 'status', op: 'eq', value: 'open' }] },
    })
    saveAs('Відкриті зі стовпцями', true)
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce())
    expect(onSave).toHaveBeenCalledWith({
      id: null,
      name: 'Відкриті зі стовпцями',
      visibility: 'personal',
      conditions: { and: [{ field: 'status', op: 'eq', value: 'open' }] },
      columns: COLUMNS,
    })
  })

  it('без галочки `columns` не отправляется; у нового фильтра галочка не стоит', async () => {
    const onSave = vi.fn<(request: SaveFilterRequest) => Promise<void>>(async () => {})
    renderEditor({ onSave, columns: COLUMNS })
    expect(box().checked).toBe(false)
    saveAs('Без стовпців')
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce())
    expect(onSave.mock.calls[0]?.[0]).not.toHaveProperty('columns')
  })

  it('у фильтра со столбцами галочка уже стоит; снять её — `columns: null`', async () => {
    const WITH = fakeFilter({ name: 'Зі стовпцями', columns: ['stage', 'title'] })
    const onSave = vi.fn<(request: SaveFilterRequest) => Promise<void>>(async () => {})
    renderEditor({ saved: WITH, value: WITH.conditions, onSave, columns: COLUMNS })
    expect(box().checked).toBe(true)
    fireEvent.click(within(panel()).getByRole('button', { name: 'Зберегти' }))
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1))
    expect(onSave).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: WITH.id, columns: COLUMNS }),
    )

    saveAs('Зі стовпцями', false)
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(2))
    expect(onSave).toHaveBeenLastCalledWith(expect.objectContaining({ id: WITH.id, columns: null }))
  })

  it('у фильтра без столбцов галочка не стоит; «Зберегти» без неё — `columns` не отправляется', async () => {
    const PLAIN = fakeFilter({ name: 'Без стовпців' })
    const onSave = vi.fn<(request: SaveFilterRequest) => Promise<void>>(async () => {})
    renderEditor({ saved: PLAIN, value: PLAIN.conditions, onSave, columns: COLUMNS })
    expect(box().checked).toBe(false)
    fireEvent.click(within(panel()).getByRole('button', { name: 'Зберегти' }))
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce())
    expect(onSave.mock.calls[0]?.[0]).toMatchObject({ id: PLAIN.id, name: 'Без стовпців' })
    expect(onSave.mock.calls[0]?.[0]).not.toHaveProperty('columns')
  })

  it('без `columns` (канбан) галочки нет', () => {
    renderEditor({ onSave: vi.fn(async () => {}) })
    expect(within(panel()).getByLabelText('Назва фільтра')).toBeTruthy()
    expect(within(panel()).queryByRole('checkbox', { name: SAVE_COLUMNS })).toBeNull()
  })

  it('«Попередній перегляд» — первые записи и число по условиям, без сохранения и применения', async () => {
    const onSave = vi.fn(async () => {})
    const preview = vi.fn<(filter: FilterGroup) => Promise<FilterPreview>>(async () => ({
      headers: ['Назва', 'Сума'],
      rows: Array.from({ length: 10 }, (_, i) => ({
        id: `deal-${i}`,
        cells: [`Угода ${i + 1}`, `${(i + 1) * 100}`],
      })),
      count: 12,
      approximate: false,
    }))
    const { onApply } = renderEditor({ onSave, preview, columns: COLUMNS })
    const row = addRow()
    select(row, 'Поле', 'status')
    select(row, 'Значення', 'won')
    const link = within(panel()).getByRole('button', { name: 'Попередній перегляд' })
    // Как в Pipedrive — кнопка справа в подвале, рядом с «Зберегти» (тикет crm-pipedrive-look/65).
    expect(link.className).toBe('ui-button ui-button--secondary')
    fireEvent.click(link)

    const region = await within(panel()).findByRole('region', { name: 'Попередній перегляд' })
    expect(await within(region).findByText('12 угод')).toBeTruthy()
    expect(within(region).getAllByRole('row')).toHaveLength(11)
    expect(within(region).getByRole('columnheader', { name: 'Сума' })).toBeTruthy()
    expect(within(region).getByText('Угода 10')).toBeTruthy()
    expect(await axeViolations(panel())).toEqual([])
    expect(preview).toHaveBeenCalledWith({ and: [{ field: 'status', op: 'eq', value: 'won' }] })
    expect(onSave).not.toHaveBeenCalled()
    expect(onApply).not.toHaveBeenCalled()

    // Условие изменилось — старый перегляд уходит.
    select(row, 'Значення', 'lost')
    expect(within(panel()).queryByRole('region', { name: 'Попередній перегляд' })).toBeNull()
  })

  it('«Попередній перегляд»: точного числа нет — «10 000+ угод», не «≈» (тикет crm-build/24)', async () => {
    const preview = vi.fn(async () => ({ headers: [], rows: [], count: 10_000, approximate: true }))
    renderEditor({ preview })
    const row = addRow()
    select(row, 'Поле', 'status')
    select(row, 'Значення', 'won')
    fireEvent.click(within(panel()).getByRole('button', { name: 'Попередній перегляд' }))
    const region = await within(panel()).findByRole('region', { name: 'Попередній перегляд' })
    expect(await within(region).findByText(/^10\s000\+ угод$/)).toBeTruthy()
  })

  it('«Попередній перегляд»: отказ сервера — текст под кнопкой; незаполненное условие — без запроса', async () => {
    const preview = vi.fn<(filter: FilterGroup) => Promise<FilterPreview>>(async () => {
      throw new Error('422')
    })
    renderEditor({ preview, entity: 'contacts' })
    const row = addRow()
    select(row, 'Поле', 'name')
    const link = within(panel()).getByRole('button', { name: 'Попередній перегляд' })
    fireEvent.click(link)
    expect(await within(panel()).findByText('Заповніть значення в усіх умовах.')).toBeTruthy()
    expect(preview).not.toHaveBeenCalled()

    select(row, 'Значення', 'Олена')
    fireEvent.click(within(panel()).getByRole('button', { name: 'Попередній перегляд' }))
    expect(
      await within(panel()).findByText('Не вдалося показати перегляд: перевірте умови.'),
    ).toBeTruthy()
    expect(preview).toHaveBeenCalledOnce()
  })
})

describe('окно как в Pipedrive: блоки «ВСЕ» и «ЛЮБОЕ» (тикет crm-pipedrive-look/65)', () => {
  const ALL = 'Відповідають УСІМ цим умовам'
  const ANY = 'І відповідають БУДЬ-ЯКІЙ із цих умов'
  const block = (name: string) => within(panel()).getByRole('region', { name })
  const blockRows = (name: string) =>
    Array.from(block(name).querySelectorAll<HTMLElement>('fieldset.filter-condition'))
  const joins = (name: string) =>
    Array.from(block(name).querySelectorAll('.filter-block__join'), (join) => join.textContent)
  const optionTexts = (control: HTMLSelectElement) =>
    Array.from(control.options, (option) => option.textContent)

  function addTo(name: string): HTMLElement {
    fireEvent.click(within(block(name)).getByRole('button', { name: 'Додати умову' }))
    return blockRows(name).at(-1) as HTMLElement
  }

  function status(row: HTMLElement, value: string) {
    select(row, 'Поле', 'status')
    select(row, 'Умова', 'eq')
    select(row, 'Значення', value)
  }

  function saveNamed(name: string) {
    fireEvent.change(within(panel()).getByLabelText('Назва фільтра'), { target: { value: name } })
    fireEvent.click(within(panel()).getByRole('button', { name: 'Зберегти' }))
  }

  const WON: FilterCondition = { field: 'status', op: 'eq', value: 'won' }
  const LOST: FilterCondition = { field: 'status', op: 'eq', value: 'lost' }
  const OPEN: FilterCondition = { field: 'status', op: 'eq', value: 'open' }
  const BIG: FilterCondition = { field: 'amount', op: 'gt', value: 500 }

  it('окно по центру: модальный диалог «Новий фільтр», не боковая панель; групп нет', () => {
    renderEditor({ onSave: vi.fn(async () => {}) })
    const dialog = screen.getByRole('dialog', { name: 'Новий фільтр' })
    expect(dialog.classList.contains('ui-dialog--side')).toBe(false)
    expect(within(dialog).getByRole('button', { name: 'Закрити' })).toBeTruthy()
    expect(block(ALL)).toBeTruthy()
    expect(block(ANY)).toBeTruthy()
    expect(within(dialog).queryByRole('button', { name: 'Додати групу' })).toBeNull()
    expect(within(dialog).queryByLabelText('Збіг')).toBeNull()
  })

  it('условие в «ВСЕ» и условие в «ЛЮБОЕ» — дерево {and:[c1,{or:[c2]}]}', async () => {
    const onSave = vi.fn<(request: SaveFilterRequest) => Promise<void>>(async () => {})
    renderEditor({ onSave })
    status(addTo(ALL), 'won')
    status(addTo(ANY), 'lost')
    saveNamed('Два блоки')
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce())
    expect(onSave).toHaveBeenCalledWith({
      id: null,
      name: 'Два блоки',
      visibility: 'personal',
      conditions: { and: [WON, { or: [LOST] }] },
    })
  })

  it('пустой «ЛЮБОЕ» — дерево без `or`', async () => {
    const onSave = vi.fn<(request: SaveFilterRequest) => Promise<void>>(async () => {})
    renderEditor({ onSave })
    status(addTo(ALL), 'won')
    saveNamed('Один блок')
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce())
    expect(onSave.mock.calls[0]?.[0].conditions).toEqual({ and: [WON] })
  })

  it('метки строк: «ДЕ» у первой, дальше «І» во «ВСЕ» и «АБО» в «ЛЮБОЕ»', () => {
    renderEditor({
      onSave: vi.fn(async () => {}),
      value: { and: [WON, OPEN, { or: [LOST, BIG] }] },
    })
    expect(blockRows(ALL)).toHaveLength(2)
    expect(blockRows(ANY)).toHaveLength(2)
    expect(joins(ALL)).toEqual(['ДЕ', 'І'])
    expect(joins(ANY)).toEqual(['ДЕ', 'АБО'])
  })

  it('удалить условие — корзиной строки; «Додати умову» — в каждом блоке', () => {
    renderEditor({ onSave: vi.fn(async () => {}), value: { and: [WON, { or: [LOST, BIG] }] } })
    fireEvent.click(
      within(blockRows(ANY)[0] as HTMLElement).getByRole('button', { name: 'Видалити умову' }),
    )
    expect(blockRows(ANY)).toHaveLength(1)
    // Осталось именно второе условие «ЛЮБОЕ» — «Сума більше 500».
    const left = blockRows(ANY)[0] as HTMLElement
    expect((within(left).getByLabelText('Поле') as HTMLSelectElement).value).toBe('amount')
    expect((within(left).getByLabelText('Умова') as HTMLSelectElement).value).toBe('gt')
    expect((within(left).getByLabelText('Значення') as HTMLInputElement).value).toBe('500')
    expect(blockRows(ALL)).toHaveLength(1)
    expect(within(block(ALL)).getByRole('button', { name: 'Додати умову' })).toBeTruthy()
    expect(within(block(ANY)).getByRole('button', { name: 'Додати умову' })).toBeTruthy()
  })

  it('подсказки (i) объясняют блок одной фразой', () => {
    renderEditor({ onSave: vi.fn(async () => {}) })
    for (const name of [ALL, ANY]) {
      const hint = within(block(name)).getByRole('button', { name: 'Підказка' })
      const text = document.getElementById(hint.getAttribute('aria-describedby') ?? '')
      expect(text?.textContent?.trim()).toMatch(/^[^.]+\.$/)
    }
  })

  it('дерево ↔ блоки: без потерь — блоки, иначе null', () => {
    expect(toBlocks({ and: [WON, { or: [LOST, BIG] }] })).toEqual({ all: [WON], any: [LOST, BIG] })
    expect(toBlocks({ and: [] })).toEqual({ all: [], any: [] })
    // `or` наверху из одних условий — тот же «ЛЮБОЕ»; вложенное `and` из условий — тот же «ВСЕ».
    expect(toBlocks({ or: [WON, LOST] })).toEqual({ all: [], any: [WON, LOST] })
    expect(toBlocks({ and: [WON, { and: [OPEN, BIG] }] })).toEqual({
      all: [WON, OPEN, BIG],
      any: [],
    })
    expect(toBlocks({ and: [{ or: [WON] }, { or: [LOST] }] })).toBeNull()
    expect(toBlocks({ and: [WON, { or: [LOST, { and: [OPEN, BIG] }] }] })).toBeNull()
    expect(toBlocks({ or: [WON, { and: [OPEN, BIG] }] })).toBeNull()

    expect(fromBlocks({ all: [WON], any: [LOST] })).toEqual({ and: [WON, { or: [LOST] }] })
    expect(fromBlocks({ all: [WON], any: [] })).toEqual({ and: [WON] })
    expect(fromBlocks({ all: [], any: [] })).toEqual({ and: [] })
  })

  it('сохранённый фильтр с вложенной группой — только просмотр с пояснением', () => {
    const grouped = fakeFilter({
      name: 'Складний',
      conditions: { and: [WON, { or: [LOST, { and: [OPEN, BIG] }] }] },
    })
    const onSave = vi.fn(async () => {})
    renderEditor({ saved: grouped, value: grouped.conditions, onSave, onDelete: vi.fn() })
    expect(
      within(panel()).getByText('Фільтр створено з групами — тут його можна лише переглянути'),
    ).toBeTruthy()
    // Условия видны все, но поменять их нельзя.
    expect(rows()).toHaveLength(4)
    for (const row of rows()) {
      expect((within(row).getByLabelText('Поле') as HTMLSelectElement).disabled).toBe(true)
    }
    expect(within(panel()).queryByRole('button', { name: 'Додати умову' })).toBeNull()
    const saveAsNew = within(panel()).getByRole('button', {
      name: 'Зберегти як новий',
    }) as HTMLButtonElement
    expect(saveAsNew.disabled).toBe(true)
    const save = within(panel()).getByRole('button', { name: 'Зберегти' }) as HTMLButtonElement
    expect(save.disabled).toBe(true)
    fireEvent.click(saveAsNew)
    expect(onSave).not.toHaveBeenCalled()
  })

  it('у нового фильтра нет «Видалити» и «Зберегти як новий»; «Зберегти» — главная', () => {
    const preview = vi.fn(async () => ({ headers: [], rows: [], count: 0, approximate: false }))
    renderEditor({ onSave: vi.fn(async () => {}), onDelete: vi.fn(), preview })
    const dialog = screen.getByRole('dialog', { name: 'Новий фільтр' })
    expect(within(dialog).queryByRole('button', { name: 'Видалити' })).toBeNull()
    expect(within(dialog).queryByRole('button', { name: 'Зберегти як новий' })).toBeNull()
    expect(within(dialog).getByRole('button', { name: 'Попередній перегляд' })).toBeTruthy()
    expect(within(dialog).getByRole('button', { name: 'Зберегти' }).className).toContain(
      'ui-button--primary',
    )
  })

  it('сохранённый фильтр: заголовок «Редагувати фільтр «…»», «Видалити» красная первой в подвале', () => {
    const hot = fakeFilter({ name: 'Гарячі ліди' })
    renderEditor({
      saved: hot,
      value: hot.conditions,
      onSave: vi.fn(async () => {}),
      onDelete: vi.fn(),
    })
    const dialog = screen.getByRole('dialog', { name: 'Редагувати фільтр «Гарячі ліди»' })
    const remove = within(dialog).getByRole('button', { name: 'Видалити' })
    expect(remove.className).toContain('ui-button--danger')
    expect(dialog.querySelector('.ui-dialog__foot')?.firstElementChild).toBe(remove)
    expect(within(dialog).getByRole('button', { name: 'Зберегти як новий' })).toBeTruthy()
  })

  it('«Зберегти як новий» — новый фильтр с именем и видимостью из окна; исходный не меняется', async () => {
    const hot = fakeFilter({ name: 'Гарячі ліди', visibility: 'team' })
    const onSave = vi.fn<(request: SaveFilterRequest) => Promise<void>>(async () => {})
    renderEditor({
      saved: hot,
      value: hot.conditions,
      onSave,
      visibilities: ['personal', 'team', 'project'],
    })
    const name = within(panel()).getByLabelText('Назва фільтра') as HTMLInputElement
    const visibility = within(panel()).getByLabelText('Видимість') as HTMLSelectElement
    expect(name.value).toBe('Гарячі ліди')
    expect(visibility.value).toBe('team')
    fireEvent.change(name, { target: { value: 'Виграні' } })
    fireEvent.change(visibility, { target: { value: 'project' } })
    fireEvent.click(within(panel()).getByRole('button', { name: 'Зберегти як новий' }))
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce())
    expect(onSave).toHaveBeenCalledWith({
      id: null,
      name: 'Виграні',
      visibility: 'project',
      conditions: hot.conditions,
    })
  })

  it('«Зберегти» меняет открытый фильтр: имя и видимость — из окна', async () => {
    const hot = fakeFilter({ name: 'Гарячі ліди' })
    const onSave = vi.fn<(request: SaveFilterRequest) => Promise<void>>(async () => {})
    renderEditor({ saved: hot, value: hot.conditions, onSave, visibilities: ['personal', 'team'] })
    fireEvent.change(within(panel()).getByLabelText('Видимість'), { target: { value: 'team' } })
    saveNamed('Гарячі')
    await waitFor(() => expect(onSave).toHaveBeenCalledOnce())
    expect(onSave).toHaveBeenCalledWith({
      id: hot.id,
      name: 'Гарячі',
      visibility: 'team',
      conditions: hot.conditions,
    })
  })

  it('видимость: «Особистий», «Команда», «Загальний фільтр» — по правам; замок у выбора', () => {
    renderEditor({ onSave: vi.fn(async () => {}), visibilities: ['personal', 'team', 'project'] })
    const visibility = within(panel()).getByLabelText('Видимість') as HTMLSelectElement
    expect(optionTexts(visibility)).toEqual(['Особистий', 'Команда', 'Загальний фільтр'])
    expect(visibility.closest('.filter-editor__visibility')?.querySelector('svg')).toBeTruthy()
  })

  it('без имени не сохраняется: «Вкажіть назву фільтра.»', async () => {
    const onSave = vi.fn(async () => {})
    renderEditor({ onSave })
    fireEvent.click(within(panel()).getByRole('button', { name: 'Зберегти' }))
    expect(await within(panel()).findByText('Вкажіть назву фільтра.')).toBeTruthy()
    expect(onSave).not.toHaveBeenCalled()
  })

  it('«Автор: <имя>» — владелец сохранённого фильтра', () => {
    const colleague = fakeFilter({ name: 'Колеги', ownerId: 'user-2' })
    renderEditor({ saved: colleague, value: colleague.conditions, onSave: vi.fn(async () => {}) })
    expect(within(panel()).getByText('Автор: Остап Тестовий')).toBeTruthy()
  })

  it('«Автор: <имя>» нового фильтра — пользователь сессии (userId)', () => {
    renderEditor({ userId: 'user-2' })
    expect(screen.getByRole('dialog', { name: 'Новий фільтр' })).toBeTruthy()
    expect(within(panel()).getByText('Автор: Остап Тестовий')).toBeTruthy()
  })

  it('axe: окно с двумя условиями во «ВСЕ» и одним в «ЛЮБОЕ» — без нарушений, фокус внутри', async () => {
    const hot = fakeFilter({
      name: 'Гарячі ліди',
      conditions: { and: [WON, BIG, { or: [LOST] }] },
    })
    renderEditor({
      saved: hot,
      value: hot.conditions,
      onSave: vi.fn(async () => {}),
      onDelete: vi.fn(),
      columns: ['title'],
    })
    const dialog = screen.getByRole('dialog', { name: 'Редагувати фільтр «Гарячі ліди»' })
    expect(dialog.contains(document.activeElement)).toBe(true)
    expect(await axeViolations(dialog)).toEqual([])
  })
})
