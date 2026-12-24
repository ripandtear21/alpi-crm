import {
  FILTER_FIELDS,
  type FilterFieldSpec,
  type FilterOperator,
  type FilterValue,
  operatorsOf,
  parseFilter,
} from '@alpi/shared'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createI18n } from '../../i18n/index.ts'
import { dealFilterOptions } from '../../routes/deals/list/filter-options.ts'
import { typePart } from '../date-input/type-date.ts'
import {
  type ConditionDraft,
  ConditionRow,
  conditionOf,
  hasBadDate,
  objectOf,
  objectsOf,
} from './condition-row.tsx'

// Строка условия окна фильтра как в Pipedrive (тикет crm-pipedrive-look/65): объект, поле,
// оператор и корзина — в одной строке, значение — строкой ниже; несколько значений списка —
// чипами с × у каждого; удаление условия — кнопкой с доступным именем «Видалити умову».
// Имена вымышленные.

afterEach(cleanup)

const PIPELINE = '00000000-0000-4000-9650-000000000001'
const STAGE_NEW = '00000000-0000-4000-9650-000000000011'
const STAGE_CALL = '00000000-0000-4000-9650-000000000012'

const OPTIONS = dealFilterOptions(
  [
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
  ],
  [{ id: 'user-1', name: 'Остап Тестовий' }],
  {},
)

function renderRow(condition: { field: string; op: FilterOperator; value?: FilterValue }) {
  const onChange = vi.fn<(next: ConditionDraft) => void>()
  const onRemove = vi.fn()
  render(
    <I18nextProvider i18n={createI18n('uk')}>
      <ConditionRow
        entity="deals"
        options={OPTIONS}
        customFields={[]}
        condition={{ value: undefined, ...condition }}
        onChange={onChange}
        onRemove={onRemove}
      />
    </I18nextProvider>,
  )
  const row = document.querySelector<HTMLElement>('fieldset.filter-condition') as HTMLElement
  return { row, onChange, onRemove }
}

const optionLabels = (control: HTMLElement) =>
  Array.from((control as HTMLSelectElement).options, (option) => option.textContent)

describe('строка условия: раскладка как в Pipedrive', () => {
  it('объект, поле, оператор и корзина — в одной строке; значение — строкой ниже', () => {
    const { row } = renderRow({ field: 'title', op: 'contains', value: 'курс' })
    const line = row.querySelector<HTMLElement>('.filter-condition__line') as HTMLElement
    expect(line).toBeTruthy()
    expect(within(line).getByRole('combobox', { name: "Об'єкт" })).toBeTruthy()
    expect(within(line).getByRole('combobox', { name: 'Поле' })).toBeTruthy()
    expect(within(line).getByRole('combobox', { name: 'Умова' })).toBeTruthy()
    expect(within(line).getByRole('button', { name: 'Видалити умову' })).toBeTruthy()
    // Значение — не в строке выборов, а после неё.
    expect(within(line).queryByRole('textbox', { name: 'Значення' })).toBeNull()
    const value = row.querySelector<HTMLElement>('.filter-condition__value') as HTMLElement
    expect(within(value).getByRole('textbox', { name: 'Значення' })).toBeTruthy()
    expect(line.compareDocumentPosition(value) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('объекты — только записи сущности; поле — только поля выбранного объекта', () => {
    const { row } = renderRow({ field: 'title', op: 'contains' })
    expect(optionLabels(within(row).getByRole('combobox', { name: "Об'єкт" }))).toEqual([
      'Угода',
      'Контакт',
      'Організація',
      'Товар',
      'Задача',
      'Реєстрація',
    ])
    const fields = Array.from(
      (within(row).getByRole('combobox', { name: 'Поле' }) as HTMLSelectElement).options,
      (option) => option.value,
    )
    expect(fields).toContain('title')
    expect(fields.some((field) => field.startsWith('contact.'))).toBe(false)
  })

  it('смена объекта — первое поле этого объекта, его первый оператор, пустое значение', () => {
    const { row, onChange } = renderRow({ field: 'title', op: 'contains', value: 'курс' })
    fireEvent.change(within(row).getByRole('combobox', { name: "Об'єкт" }), {
      target: { value: 'contact' },
    })
    const fields = FILTER_FIELDS.deals as Record<string, FilterFieldSpec>
    const first = Object.keys(fields).find((field) => field.startsWith('contact.')) as string
    expect(onChange).toHaveBeenCalledOnce()
    expect(onChange.mock.calls[0]?.[0]).toMatchObject({
      field: first,
      op: operatorsOf(fields[first] as FilterFieldSpec)[0],
      value: undefined,
    })
  })

  it('телефон и email — своими словами; у телефона поле для номера (тикет crm-filters/43)', () => {
    const phone = renderRow({ field: 'contact.phone', op: 'contains' }).row
    expect(optionLabels(within(phone).getByRole('combobox', { name: 'Умова' }))).toEqual([
      'містить цифри',
      'немає',
      'є',
    ])
    const value = within(phone).getByRole('textbox', { name: 'Значення' }) as HTMLInputElement
    expect(value.type).toBe('tel')
    cleanup()
    const email = renderRow({ field: 'contact.email', op: 'contains' }).row
    expect(optionLabels(within(email).getByRole('combobox', { name: 'Умова' }))).toEqual([
      'містить',
      'дорівнює',
      'немає',
      'є',
    ])
    cleanup()
    // «Є» и «немає» значения не просят.
    const has = renderRow({ field: 'contact.phone', op: 'not_empty' }).row
    expect(within(has).queryByRole('textbox')).toBeNull()
  })

  it('поля заявки: вебінар и все пять меток UTM (тикет crm-filters/43)', () => {
    const { row } = renderRow({ field: 'registration.webinar', op: 'contains' })
    const labels = optionLabels(within(row).getByRole('combobox', { name: 'Поле' }))
    for (const label of ['Вебінар', 'UTM source', 'UTM campaign', 'UTM content', 'UTM term']) {
      expect(labels).toContain(label)
    }
  })

  it('несколько значений списка — чипами; × убирает чип', () => {
    const { row, onChange } = renderRow({
      field: 'stage',
      op: 'in',
      value: [STAGE_NEW, STAGE_CALL],
    })
    const chips = within(row).getByRole('group', { name: 'Вибрані значення' })
    expect(within(chips).getByText('ALPI — Новий лід')).toBeTruthy()
    expect(within(chips).getByText('ALPI — Дзвінок')).toBeTruthy()
    fireEvent.click(within(chips).getByRole('button', { name: 'Прибрати «ALPI — Новий лід»' }))
    expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ value: [STAGE_CALL] }))
  })

  it('ещё одно значение списка добавляется к чипам', () => {
    const { row, onChange } = renderRow({ field: 'stage', op: 'in', value: [STAGE_NEW] })
    fireEvent.change(within(row).getByRole('combobox', { name: 'Значення' }), {
      target: { value: STAGE_CALL },
    })
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ value: [STAGE_NEW, STAGE_CALL] }),
    )
  })

  // Тикет crm-integrations-api/28: фильтр мог быть сохранён до проверки дат.
  it.each(['2026-02-30T00:00:00Z', '0000-05-05T00:00:00Z', '2026-03-10T12:00:00+23:00'])(
    'дата, которую фильтр не принимает (%s), — пустое поле, а не другой день',
    (at) => {
      const shown = (condition: Parameters<typeof renderRow>[0]) => {
        const { row } = renderRow(condition)
        const input = row.querySelector<HTMLInputElement>('input[type="date"]')
        cleanup()
        return input?.value
      }
      expect(shown({ field: 'createdAt', op: 'gt', value: at })).toBe('')
      expect(shown({ field: 'stageEntered', op: 'gt', value: { stage: STAGE_NEW, at } })).toBe('')
      const good = '2026-03-10T12:00:00Z'
      expect(shown({ field: 'createdAt', op: 'gt', value: good })).toBe('2026-03-10')
    },
  )

  // Тикет crm-pipedrive-look/87.
  it('сохранённый раньше год 0026 виден как есть, с ошибкой у поля', () => {
    const { row } = renderRow({ field: 'createdAt', op: 'gt', value: '0026-05-05T12:00:00Z' })
    expect(row.querySelector<HTMLInputElement>('input[type="date"]')?.value).toBe('0026-05-05')
    expect(within(row).getByText('Рік має бути від 1800 до 2999.')).toBeTruthy()
  })

  it('недописанная дата — не пустое условие: наружу уходит значение, которое фильтр не примет', () => {
    const { row, onChange } = renderRow({
      field: 'createdAt',
      op: 'gt',
      value: '2026-03-10T12:00:00Z',
    })
    typePart(row.querySelector('input[type="date"]') as HTMLElement)
    const next = onChange.mock.lastCall?.[0] as ConditionDraft
    expect(next.value).toBeDefined()
    expect(hasBadDate(next.value)).toBe(true)
    expect(parseFilter('deals', { and: [conditionOf(next)] }, []).ok).toBe(false)
  })

  it('день рождения контакта: поле даты, «между» — пара дней, без времени и пояса', () => {
    const { row, onChange } = renderRow({ field: 'contact.birthday', op: 'eq' })
    fireEvent.change(row.querySelector('input[type="date"]') as HTMLElement, {
      target: { value: '1990-03-05' },
    })
    const next = onChange.mock.lastCall?.[0] as ConditionDraft
    expect(next.value).toBe('1990-03-05')
    expect(parseFilter('deals', { and: [conditionOf(next)] }, []).ok).toBe(true)
    // «Дата та час» у дня не предлагается.
    expect(row.querySelector('input[type="time"]')).toBeNull()
    expect(optionLabels(within(row).getByRole('combobox', { name: 'Умова' }))).toContain('до')
    cleanup()

    const pair = renderRow({
      field: 'contact.birthday',
      op: 'between',
      value: ['1990-03-01', '1990-03-31'],
    })
    const days = pair.row.querySelectorAll<HTMLInputElement>('input[type="date"]')
    expect([...days].map((day) => day.value)).toEqual(['1990-03-01', '1990-03-31'])
    fireEvent.change(days[1] as HTMLElement, { target: { value: '1990-04-30' } })
    expect(pair.onChange.mock.lastCall?.[0].value).toEqual(['1990-03-01', '1990-04-30'])
  })

  it('удаление условия — кнопкой «Видалити умову»', () => {
    const { row, onRemove } = renderRow({ field: 'title', op: 'contains' })
    fireEvent.click(within(row).getByRole('button', { name: 'Видалити умову' }))
    expect(onRemove).toHaveBeenCalledOnce()
    expect(screen.queryByRole('button', { name: 'Прибрати умову' })).toBeNull()
  })
})

describe('объект поля условия', () => {
  it('у каждой сущности объекты — группы её полей', () => {
    expect(objectsOf('deals')).toEqual([
      'deal',
      'contact',
      'organization',
      'product',
      'task',
      'registration',
    ])
    expect(objectsOf('contacts')).toEqual(['person', 'organization', 'deal', 'task', 'product'])
    expect(objectsOf('tasks')).toEqual(['task', 'deal', 'contact', 'organization'])
  })

  it('системное поле — по префиксу, своё пользовательское — объект списка', () => {
    expect(objectOf('deals', 'title')).toBe('deal')
    expect(objectOf('deals', 'product')).toBe('product')
    expect(objectOf('deals', 'contact.name')).toBe('contact')
    expect(objectOf('organizations', 'contact.language')).toBe('person')
    expect(objectOf('contacts', 'name')).toBe('person')
    expect(objectOf('deals', 'custom.00000000-0000-4000-9650-0000000000aa')).toBe('deal')
    expect(objectOf('contacts', 'deal.custom.00000000-0000-4000-9650-0000000000aa')).toBe('deal')
  })
})
