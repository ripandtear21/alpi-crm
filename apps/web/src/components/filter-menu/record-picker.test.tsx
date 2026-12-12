import {
  type ConditionEntity,
  FILTER_FIELDS,
  type FilterFieldSpec,
  type FilterOperator,
  type FilterValue,
  operatorsOf,
  VALUELESS_OPERATORS,
} from '@alpi/shared'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createI18n } from '../../i18n/index.ts'
import {
  dealFilterOptions,
  relatedFilterOptions,
  taskFilterOptions,
} from '../../routes/deals/list/filter-options.ts'
import { ConditionRow, type FilterOptions } from './condition-row.tsx'
import {
  fakeFilterMenuApi,
  MENU_CONTACT,
  MENU_ORGANIZATION,
  MENU_PRODUCT,
  MENU_TASK_TYPE,
} from './fake-filter-menu-api.ts'
import { RecordLookupProvider, RecordPicker } from './record-picker.tsx'

// Условия-ссылки без ввода id (тикет crm-filters/32): перебор всех полей `type: 'id'` всех
// сущностей — строка условия рисует список или поиск записи, но не текстовое поле; поиск записи
// по названию, выбор подсказки, названия выбранных и «запис недоступний». Имена вымышленные.

const GONE = '00000000-0000-4000-9700-0000000000ff'

afterEach(cleanup)

const DIRECTORIES = {
  teams: [],
  products: [MENU_PRODUCT],
  taskTypes: [MENU_TASK_TYPE],
  lostReasons: [{ id: '00000000-0000-4000-9700-0000000000a1', name: 'Дорого' }],
}

/** Варианты, как их строят экраны; `null` — справочники ещё не пришли. */
function optionsOf(entity: ConditionEntity, loaded: boolean): FilterOptions {
  const directories = loaded ? DIRECTORIES : {}
  if (entity === 'deals') return dealFilterOptions([], [], directories)
  if (entity === 'tasks') return taskFilterOptions([], [], directories)
  return relatedFilterOptions([], [], directories)
}

function row(
  entity: ConditionEntity,
  options: FilterOptions,
  condition: { field: string; op: FilterOperator; value?: FilterValue },
) {
  return (
    <I18nextProvider i18n={I18N}>
      <RecordLookupProvider api={API} projectId="project-1">
        <ConditionRow
          entity={entity}
          options={options}
          customFields={[]}
          condition={{ value: undefined, ...condition }}
          onChange={() => {}}
          onRemove={() => {}}
        />
      </RecordLookupProvider>
    </I18nextProvider>
  )
}

const I18N = createI18n('uk')
const API = fakeFilterMenuApi()

const renderRow = (...args: Parameters<typeof row>) => render(row(...args))

/** Поля-ссылки на запись (организация, контакт, сделка) — у всех сущностей. */
const RECORD_FIELDS = [
  'organization',
  'contact',
  'deal',
  'contact.organization',
  'deal.organization',
  'deal.contact',
]

const idFields = (entity: ConditionEntity) =>
  Object.entries(FILTER_FIELDS[entity] as Record<string, FilterFieldSpec>).filter(
    ([, spec]) => spec.type === 'id',
  )

describe('условия-ссылки: ни одного текстового поля для id', () => {
  it('полей `type: id` у каждой сущности хватает для перебора', () => {
    expect(idFields('deals').map(([f]) => f)).toEqual(
      expect.arrayContaining(['organization', 'contact', 'lostReason', 'task.type', 'product']),
    )
    expect(idFields('tasks').map(([f]) => f)).toEqual(
      expect.arrayContaining(['type', 'deal', 'organization', 'contact', 'deal.product']),
    )
  })

  // Одна строка на сущность: поле и оператор меняются перерисовкой — так быстрее, чем по
  // отдельной отрисовке на каждый случай.
  const cases = (['deals', 'contacts', 'organizations', 'tasks'] as const).flatMap((entity) => [
    { entity, loaded: true },
    { entity, loaded: false },
  ])

  it.each(cases)(
    '$entity (справочники пришли: $loaded): каждое поле-ссылка, каждый оператор',
    ({ entity, loaded }) => {
      const options = optionsOf(entity, loaded)
      const [first] = idFields(entity)
      const { container, rerender } = render(
        row(entity, options, { field: first?.[0] ?? '', op: 'eq' }),
      )
      for (const [field, spec] of idFields(entity)) {
        for (const op of operatorsOf(spec).filter((o) => !VALUELESS_OPERATORS.includes(o))) {
          rerender(row(entity, options, { field, op }))
          const fieldset = container.querySelector('fieldset') as HTMLElement
          expect(within(fieldset).queryByRole('textbox'), `${field} ${op}`).toBeNull()
          const value = within(fieldset).getByLabelText('Значення')
          const kind = RECORD_FIELDS.includes(field) ? 'combobox' : 'SELECT'
          expect(value.getAttribute('role') ?? value.tagName, `${field} ${op}`).toBe(kind)
        }
      }
    },
  )
})

describe('условия-ссылки: справочники и «запис недоступний»', () => {
  it('тип задачи и товар — списком с названиями, id не из справочника — «запис недоступний»', () => {
    renderRow('contacts', optionsOf('contacts', true), {
      field: 'product',
      op: 'in',
      value: [MENU_PRODUCT.id, GONE],
    })
    // Несколько значений — чипами (тикет crm-pipedrive-look/65).
    const chosen = screen.getByRole('group', { name: 'Вибрані значення' })
    expect(Array.from(chosen.children, (chip) => chip.firstChild?.textContent)).toEqual([
      'Курс англійської',
      'запис недоступний',
    ])
    cleanup()
    renderRow('organizations', optionsOf('organizations', true), {
      field: 'task.type',
      op: 'eq',
      value: MENU_TASK_TYPE.id,
    })
    const types = screen.getByLabelText('Значення') as HTMLSelectElement
    expect(types.selectedOptions[0]?.textContent).toBe('Передзвонити')
  })

  it('причина проигрыша сделки — списком и у контактов', () => {
    renderRow('contacts', optionsOf('contacts', true), { field: 'deal.lostReason', op: 'eq' })
    const select = screen.getByLabelText('Значення') as HTMLSelectElement
    expect(Array.from(select.options, (o) => o.textContent)).toEqual(['Оберіть…', 'Дорого'])
  })
})

describe('поиск записи', () => {
  function renderPicker(props: { value?: unknown; multiple?: boolean; disabled?: boolean } = {}) {
    const onChange = vi.fn()
    const api = fakeFilterMenuApi()
    const search = vi.spyOn(api, 'searchRecords')
    const utils = render(
      <I18nextProvider i18n={createI18n('uk')}>
        <RecordLookupProvider api={api} projectId="project-1">
          <RecordPicker
            kind="organization"
            value={props.value}
            multiple={props.multiple ?? false}
            disabled={props.disabled ?? false}
            onChange={onChange}
          />
        </RecordLookupProvider>
      </I18nextProvider>,
    )
    return { onChange, search, ...utils }
  }

  it('от 2 символов — подсказки по названию; выбор сохраняет id', async () => {
    const { onChange, search } = renderPicker()
    const input = screen.getByRole('combobox', { name: 'Значення' })
    fireEvent.change(input, { target: { value: 'В' } })
    expect(await screen.findByText('Введіть щонайменше 2 символи')).toBeTruthy()
    // Дольше паузы перед поиском: одна буква запроса не шлёт.
    await act(() => new Promise((resolve) => setTimeout(resolve, 400)))
    expect(search).not.toHaveBeenCalled()
    fireEvent.change(input, { target: { value: 'Виг' } })
    const option = await screen.findByRole('option', { name: 'ТОВ Вигадка' })
    expect(search).toHaveBeenCalledWith('project-1', 'organization', 'Виг', expect.anything())
    expect(search).not.toHaveBeenCalledWith('project-1', 'organization', 'В', expect.anything())
    fireEvent.mouseDown(option)
    expect(onChange).toHaveBeenCalledWith(MENU_ORGANIZATION.id)
  })

  it('нічого не знайдено — так и сказано', async () => {
    renderPicker()
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'Омега' } })
    expect(await screen.findByText('Нічого не знайдено')).toBeTruthy()
  })

  it('«одне з»: несколько записей, выбранные — названиями, убрать — кнопкой', async () => {
    const { onChange } = renderPicker({ value: [MENU_ORGANIZATION.id], multiple: true })
    const chosen = screen.getByRole('group', { name: 'Вибрані записи' })
    expect(await within(chosen).findByText('ТОВ Вигадка')).toBeTruthy()
    // Сначала поле поиска с подписью «Значення», выбранные — под ним.
    const search = screen.getByRole('combobox', { name: 'Значення' })
    expect(search.compareDocumentPosition(chosen) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'Ал' } })
    fireEvent.mouseDown(await screen.findByRole('option', { name: 'Альфа' }))
    expect(onChange).toHaveBeenLastCalledWith([
      MENU_ORGANIZATION.id,
      '00000000-0000-4000-9700-0000000000e4',
    ])
    fireEvent.click(within(chosen).getByRole('button', { name: 'Прибрати «ТОВ Вигадка»' }))
    expect(onChange).toHaveBeenLastCalledWith(undefined)
  })

  it('несколько выбранных записей — чипы с × у каждого; × убирает только свою (тикет crm-pipedrive-look/65)', async () => {
    const ALPHA = '00000000-0000-4000-9700-0000000000e4'
    const { onChange } = renderPicker({ value: [MENU_ORGANIZATION.id, ALPHA], multiple: true })
    const chosen = screen.getByRole('group', { name: 'Вибрані записи' })
    await waitFor(() =>
      expect(Array.from(chosen.children, (chip) => chip.textContent)).toEqual([
        'ТОВ Вигадка×',
        'Альфа×',
      ]),
    )
    expect(
      within(chosen)
        .getAllByRole('button')
        .map((button) => button.getAttribute('aria-label')),
    ).toEqual(['Прибрати «ТОВ Вигадка»', 'Прибрати «Альфа»'])
    fireEvent.click(within(chosen).getByRole('button', { name: 'Прибрати «Альфа»' }))
    expect(onChange).toHaveBeenLastCalledWith([MENU_ORGANIZATION.id])
  })

  it('удалённая или невидимая запись — «запис недоступний», не id', async () => {
    renderPicker({ value: [GONE, MENU_ORGANIZATION.id], multiple: true, disabled: true })
    const chosen = screen.getByRole('group', { name: 'Вибрані записи' })
    await waitFor(() =>
      expect(Array.from(chosen.children, (chip) => chip.textContent)).toEqual([
        'запис недоступний',
        'ТОВ Вигадка',
      ]),
    )
    expect(screen.queryByText(GONE)).toBeNull()
    // Только чтение: ни поиска, ни «прибрати».
    expect(screen.queryByRole('combobox')).toBeNull()
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('отказ API при названии — «запис недоступний», строка не падает', async () => {
    const api = fakeFilterMenuApi()
    api.recordLabel = () => Promise.reject(new Error('збій'))
    await act(async () => {
      render(
        <I18nextProvider i18n={createI18n('uk')}>
          <RecordLookupProvider api={api} projectId="project-1">
            <RecordPicker
              kind="contact"
              value={MENU_CONTACT.id}
              multiple={false}
              disabled={false}
              onChange={() => {}}
            />
          </RecordLookupProvider>
        </I18nextProvider>,
      )
    })
    expect(await screen.findByText('запис недоступний')).toBeTruthy()
  })
})
