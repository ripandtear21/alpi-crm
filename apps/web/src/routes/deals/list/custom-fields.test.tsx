import {
  type ConditionEntity,
  type FieldDefinitionSummary,
  type FieldEntity,
  type FieldType,
  fullPermissions,
} from '@alpi/shared'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { afterEach, describe, expect, it } from 'vitest'
import { customFieldOf, objectOf } from '../../../components/filter-menu/condition-row.tsx'
import { fakeFilter } from '../../../components/filter-menu/fake-filter-menu-api.ts'
import { fakeProjectsApi } from '../../../components/project-switcher/fake-projects-api.ts'
import { createI18n } from '../../../i18n/index.ts'
import { createAppRouter } from '../../../router.tsx'
import { fakeAuthApi } from '../../auth/fake-auth-api.ts'
import { fakeDeal, fakeDealsApi, PIPELINE_ID } from '../fake-deals-api.ts'
import { type FakeListsApi, fakeDealRow, fakeListsApi } from './fake-lists-api.ts'

// Пользовательские поля в списке сделок, фильтре, сохранённых фильтрах и на карточке канбана
// (тикет crm-fields/07) в настоящем дереве маршрутов; поиск по базе и права проверяет API
// (apps/api/src/filters/custom-fields.test.ts).

let counter = 0
function fakeField(
  code: string,
  type: FieldType,
  fields: Partial<FieldDefinitionSummary> = {},
  entity: FieldEntity = 'deal',
): FieldDefinitionSummary {
  counter += 1
  return {
    id: `00000000-0000-4000-9700-${String(counter).padStart(12, '0')}`,
    entity,
    groupId: '00000000-0000-4000-9700-000000009999',
    code,
    type,
    nameUk: `Поле ${code}`,
    nameRu: null,
    position: counter,
    pipelines: 'all',
    required: { mode: 'none' },
    isImportant: false,
    isFrequentlyFiltered: false,
    firstValueAt: null,
    convertingTo: null,
    archivedAt: null,
    purgeRequestedAt: null,
    options: [],
    indexState: null,
    indexError: null,
    ...fields,
  } as FieldDefinitionSummary
}

const option = (id: string, nameUk: string) => ({
  id,
  nameUk,
  nameRu: null,
  position: 1,
  archivedAt: null,
})

const SMALL = '00000000-0000-4000-9800-000000000001'
const BIG = '00000000-0000-4000-9800-000000000002'

async function renderAt(path: string, api: FakeListsApi, deals = fakeDealsApi()) {
  const queryClient = new QueryClient()
  const router = createAppRouter({
    history: createMemoryHistory({ initialEntries: [path] }),
    auth: fakeAuthApi(),
    projects: fakeProjectsApi(),
    lists: api,
    deals,
    queryClient,
  })
  render(
    <I18nextProvider i18n={createI18n('uk')}>
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </I18nextProvider>,
  )
  await screen.findByRole('heading', { level: 1 })
  return api
}

const table = () => screen.findByRole('table', { name: /за фільтром/ })

/** Редактор условий из меню «Фільтр» (тикет crm-filters/08): «+ Новий фільтр». */
async function openEditor(): Promise<HTMLElement> {
  fireEvent.click(await screen.findByRole('button', { name: /^Фільтр: / }))
  fireEvent.click(await screen.findByRole('button', { name: '+ Новий фільтр' }))
  return screen.findByRole('dialog', { name: 'Новий фільтр' })
}

async function titles(): Promise<string[]> {
  const rows = within(await table())
    .getAllByRole('row')
    .slice(1)
  return rows.map((row) => within(row).getAllByRole('cell')[1]?.textContent ?? '')
}

function listWithFields() {
  const score = fakeField('score', 'number')
  const size = fakeField('size', 'single_option', {
    options: [option(SMALL, 'Мала'), option(BIG, 'Велика')],
  })
  const api = fakeListsApi({
    deals: [
      fakeDealRow({ title: 'Альфа', custom: { score: 5, size: BIG } }),
      fakeDealRow({ title: 'Бета', custom: { score: 12 } }),
      fakeDealRow({ title: 'Гама', custom: { score: 8, size: SMALL } }),
    ],
  })
  api.customFields = [score, size]
  return { api, score, size }
}

afterEach(() => {
  window.localStorage.clear()
})

describe('пользовательские поля в списке сделок', () => {
  it('поле — колонкой: значение варианта названием, сортировка по полю уходит в запрос', async () => {
    const { api, score, size } = listWithFields()
    await renderAt('/deals/list', api)
    await waitFor(async () => expect(await titles()).toHaveLength(3))
    fireEvent.click(screen.getByRole('button', { name: 'Налаштування стовпців' }))
    const dialog = await screen.findByRole('dialog', { name: 'Налаштування стовпців' })
    fireEvent.click(within(dialog).getByRole('checkbox', { name: 'Поле size' }))
    fireEvent.click(within(dialog).getByRole('checkbox', { name: 'Поле score' }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }))

    const header = await screen.findByRole('columnheader', { name: /Поле score/ })
    const row = within(await table())
      .getAllByRole('row')
      .find((r) => r.textContent?.includes('Альфа'))
    expect(row?.textContent).toContain('Велика')
    fireEvent.click(within(header).getByRole('button'))
    await waitFor(async () => expect(await titles()).toEqual(['Альфа', 'Гама', 'Бета']))
    expect(api.calls.at(-1)?.value).toMatchObject({ sort: `custom.${score.id}:asc` })
    // Повторное нажатие — в другую сторону (тикет crm-filters/24).
    fireEvent.click(
      within(screen.getByRole('columnheader', { name: /Поле score/ })).getByRole('button'),
    )
    await waitFor(async () => expect(await titles()).toEqual(['Бета', 'Гама', 'Альфа']))
    expect(api.calls.at(-1)?.value).toMatchObject({ sort: `custom.${score.id}:desc` })
    // Колонки полей запоминаются вместе с системными — на сервере (тикет crm-pipedrive-look/14).
    expect(api.savedColumns.deals).toEqual(
      expect.arrayContaining([`custom.${size.id}`, `custom.${score.id}`]),
    )
  }, 15_000)

  it('фильтр «між» по числовому полю уходит условием custom.<id> и сужает список', async () => {
    const { api, score } = listWithFields()
    await renderAt('/deals/list', api)
    await waitFor(async () => expect(await titles()).toHaveLength(3))
    const panel = await openEditor()
    fireEvent.click(
      within(panel).getAllByRole('button', { name: 'Додати умову' })[0] as HTMLElement,
    )
    fireEvent.change(within(panel).getByLabelText('Поле'), {
      target: { value: `custom.${score.id}` },
    })
    const ops = within(within(panel).getByLabelText('Умова'))
      .getAllByRole('option')
      .map((o) => o.textContent)
    expect(ops).toEqual([
      'дорівнює',
      'не дорівнює',
      'раніше / менше',
      'не пізніше / не більше',
      'пізніше / більше',
      'не раніше / не менше',
      'між',
      'порожнє',
      'заповнене',
    ])
    fireEvent.change(within(panel).getByLabelText('Умова'), { target: { value: 'between' } })
    fireEvent.change(within(panel).getByLabelText('Від'), { target: { value: '5' } })
    fireEvent.change(within(panel).getByLabelText('До'), { target: { value: '10' } })
    fireEvent.click(within(panel).getByRole('button', { name: 'Застосувати' }))

    await waitFor(async () => expect((await titles()).sort()).toEqual(['Альфа', 'Гама']))
    expect(api.calls.at(-1)?.value).toMatchObject({
      filter: { and: [{ field: `custom.${score.id}`, op: 'between', value: [5, 10] }] },
    })
  })

  it('незаповнена межа «між» не применяется: подсказка в панели', async () => {
    const { api, score } = listWithFields()
    await renderAt('/deals/list', api)
    const panel = await openEditor()
    fireEvent.click(
      within(panel).getAllByRole('button', { name: 'Додати умову' })[0] as HTMLElement,
    )
    fireEvent.change(within(panel).getByLabelText('Поле'), {
      target: { value: `custom.${score.id}` },
    })
    fireEvent.change(within(panel).getByLabelText('Умова'), { target: { value: 'between' } })
    fireEvent.change(within(panel).getByLabelText('Від'), { target: { value: '5' } })
    fireEvent.click(within(panel).getByRole('button', { name: 'Застосувати' }))
    expect(await within(panel).findByText('Заповніть значення в усіх умовах.')).toBeTruthy()
  })

  it('сохранённый фильтр с недоступным полем: пометка «умова недоступна» в меню и при применении', async () => {
    const { api, score } = listWithFields()
    api.menu.saved.push(
      fakeFilter({
        name: 'Великі',
        visibility: 'project',
        ownerId: 'user-2',
        canEdit: false,
        conditions: { and: [{ field: `custom.${score.id}`, op: 'gt', value: 6 }] },
        unavailableConditions: 1,
      }),
    )
    await renderAt('/p/alpi/deals/list', api)
    fireEvent.click(await screen.findByRole('button', { name: 'Фільтр: Усі угоди' }))
    const popup = await screen.findByRole('dialog', { name: 'Фільтр' })
    fireEvent.click(within(popup).getByRole('tab', { name: 'Фільтри' }))
    const row = await within(popup).findByRole('group', { name: 'Великі' })
    expect(within(row).getByText('умова недоступна')).toBeTruthy()
    fireEvent.click(within(row).getByRole('menuitemradio', { name: 'Великі' }))
    expect(await screen.findByText(/Умова недоступна: поле в архіві або приховане/)).toBeTruthy()
    await waitFor(async () => expect((await titles()).sort()).toEqual(['Бета', 'Гама']))
  })
})

describe('поля на карточке канбана', () => {
  it('под карточкой — значения выбранных полей, пустое поле не показывается', async () => {
    const city = fakeField('city', 'text')
    const vip = fakeField('vip', 'boolean')
    const note = fakeField('note', 'text')
    const deals = fakeDealsApi([
      fakeDeal({ title: 'Ірина — вебінар', custom: { city: 'Київ', vip: true, note: 'x' } }),
      fakeDeal({ title: 'Марко — курс', custom: { vip: false } }),
    ])
    deals.customFields = [city, vip, note]
    deals.cardFieldIds = { [PIPELINE_ID]: [city.id, vip.id] }
    await renderAt('/deals', fakeListsApi(), deals)

    const first = await screen.findByRole('article', { name: 'Ірина — вебінар' })
    const card = first.parentElement as HTMLElement
    await waitFor(() => expect(within(card).getByText('Київ')).toBeTruthy())
    expect(within(card).getByText('Поле city')).toBeTruthy()
    expect(within(card).getByText('Так')).toBeTruthy()
    // Поле не с карточки не показывается, даже если значение есть.
    expect(within(card).queryByText('Поле note')).toBeNull()
    const second = (await screen.findByRole('article', { name: 'Марко — курс' }))
      .parentElement as HTMLElement
    expect(within(second).queryByText('Поле city')).toBeNull()
    expect(within(second).getByText('Ні')).toBeTruthy()
  })
})

describe('поля связанных записей в условиях (crm-filters/34)', () => {
  const lastRow = (panel: HTMLElement) =>
    Array.from(panel.querySelectorAll<HTMLElement>('fieldset.filter-condition')).at(
      -1,
    ) as HTMLElement

  /**
   * Подписи полей объекта `object` в выборе «Поле» последней строки условия (тикет
   * crm-pipedrive-look/65): объект выбирают первым, в «Поле» — только его поля, подписи без
   * записи впереди; системные — сами по себе, пользовательские — в группе «Додаткові поля».
   */
  function objectFields(
    panel: HTMLElement,
    object: string,
  ): { system: string[]; custom: string[] } {
    const row = lastRow(panel)
    fireEvent.change(within(row).getByLabelText("Об'єкт"), { target: { value: object } })
    const select = within(row).getByLabelText('Поле') as HTMLSelectElement
    const labels = (options: Iterable<Element>) => Array.from(options, (o) => o.textContent ?? '')
    return {
      system: labels(select.querySelectorAll(':scope > option')),
      custom: labels(select.querySelectorAll('optgroup[label="Додаткові поля"] > option')),
    }
  }

  /** Поле `field` в последней строке условия: сначала его объект. */
  function chooseField(panel: HTMLElement, entity: ConditionEntity, field: string) {
    const row = lastRow(panel)
    fireEvent.change(within(row).getByLabelText("Об'єкт"), {
      target: { value: objectOf(entity, field) },
    })
    fireEvent.change(within(row).getByLabelText('Поле'), { target: { value: field } })
  }

  function addCondition(panel: HTMLElement) {
    fireEvent.click(
      within(panel).getAllByRole('button', { name: 'Додати умову' })[0] as HTMLElement,
    )
  }

  it('контакты: в «Угода» — пользовательские поля сделки и «Угода: Реєстрація: …»; условие сохраняется с ключом deal.custom.<id> и снова открывается с подписью поля', async () => {
    const channel = fakeField('channel', 'text', { nameUk: 'Канал угоди' }, 'deal')
    const age = fakeField('age', 'number', { nameUk: 'Вік' }, 'contact')
    const size = fakeField('size', 'number', { nameUk: 'Розмір' }, 'organization')
    const api = fakeListsApi()
    api.customFields = [channel, age, size]
    await renderAt('/contacts', api)
    const panel = await openEditor()
    addCondition(panel)
    await waitFor(() => expect(objectFields(panel, 'deal').custom).toContain('Канал угоди'))
    expect(objectFields(panel, 'deal').system).toEqual(
      expect.arrayContaining([
        'Етап',
        'Реєстрація: Дата реєстрації',
        'Реєстрація: UTM source',
        'Реєстрація: Сторінка',
      ]),
    )
    expect(objectFields(panel, 'organization').custom).toContain('Розмір')
    // Свои поля — в «Додаткові поля» объекта самого списка, поля связанных записей там не
    // повторяются.
    expect(objectFields(panel, objectOf('contacts', `custom.${age.id}`)).custom).toEqual(['Вік'])

    chooseField(panel, 'contacts', `deal.custom.${channel.id}`)
    expect(
      within(within(panel).getByLabelText('Умова'))
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toContain('містить')
    fireEvent.change(within(panel).getByLabelText('Значення'), { target: { value: 'партнер' } })
    addCondition(panel)
    chooseField(panel, 'contacts', 'deal.registration.utmSource')
    fireEvent.change(within(panel).getAllByLabelText('Значення').at(-1) as HTMLElement, {
      target: { value: 'facebook' },
    })
    // Название — поле самого окна, «Зберегти» — в его подвале (тикет crm-pipedrive-look/65).
    fireEvent.change(within(panel).getByLabelText('Назва фільтра'), {
      target: { value: 'Партнери' },
    })
    fireEvent.click(within(panel).getByRole('button', { name: 'Зберегти' }))

    expect(await screen.findByRole('button', { name: 'Фільтр: Партнери' })).toBeTruthy()
    const created = api.menu.saved.find((f) => f.name === 'Партнери')
    expect(created?.conditions).toEqual({
      and: [
        { field: `deal.custom.${channel.id}`, op: 'eq', value: 'партнер' },
        { field: 'deal.registration.utmSource', op: 'eq', value: 'facebook' },
      ],
    })

    fireEvent.click(screen.getByRole('button', { name: 'Фільтр: Партнери' }))
    const popup = await screen.findByRole('dialog', { name: 'Фільтр' })
    fireEvent.click(within(popup).getByRole('tab', { name: 'Фільтри' }))
    fireEvent.click(await within(popup).findByRole('menuitem', { name: 'Змінити «Партнери»' }))
    const again = await screen.findByRole('dialog', { name: 'Редагувати фільтр «Партнери»' })
    const selected = (label: string) =>
      within(again)
        .getAllByLabelText(label)
        .map((s) => (s as HTMLSelectElement).selectedOptions[0]?.textContent)
    expect(selected("Об'єкт")).toEqual(['Угода', 'Угода'])
    expect(selected('Поле')).toEqual(['Канал угоди', 'Реєстрація: UTM source'])
    // Полная подпись поля — с записью впереди — в подписи строки условия.
    const legends = Array.from(
      again.querySelectorAll('fieldset.filter-condition > legend'),
      (legend) => legend.textContent,
    )
    expect(legends).toEqual(['Угода: Канал угоди', 'Угода: Реєстрація: UTM source'])
  }, 15_000)

  it('поле связанной записи — только по ключу с её префиксом, своё — только без префикса', () => {
    const channel = { ...fakeField('channel', 'text', {}, 'deal'), via: 'deal' as const }
    const age = fakeField('age', 'number', {}, 'contact')
    const fields = [channel, age]
    expect(customFieldOf(`deal.custom.${channel.id}`, fields)?.field).toBe(channel)
    expect(customFieldOf('deal.custom.channel', fields)?.field).toBe(channel)
    expect(customFieldOf(`custom.${age.id}`, fields)?.field).toBe(age)
    expect(customFieldOf(`custom.${channel.id}`, fields)).toBeNull()
    expect(customFieldOf(`organization.custom.${channel.id}`, fields)).toBeNull()
    expect(customFieldOf(`deal.custom.${age.id}`, fields)).toBeNull()
  })

  it('сделки: пользовательские поля контакта и организации — в «Контакт» и «Організація»', async () => {
    const { api } = listWithFields()
    const age = fakeField('age', 'number', { nameUk: 'Вік' }, 'contact')
    const size = fakeField('size_org', 'number', { nameUk: 'Розмір' }, 'organization')
    api.customFields.push(age, size)
    await renderAt('/deals/list', api)
    const panel = await openEditor()
    addCondition(panel)
    await waitFor(() => expect(objectFields(panel, 'contact').custom).toContain('Вік'))
    expect(objectFields(panel, 'organization').custom).toContain('Розмір')
    expect(objectFields(panel, 'deal').custom).toEqual(['Поле score', 'Поле size'])
    chooseField(panel, 'deals', `contact.custom.${age.id}`)
    fireEvent.change(within(panel).getByLabelText('Умова'), { target: { value: 'gt' } })
    fireEvent.change(within(panel).getByLabelText('Значення'), { target: { value: '30' } })
    fireEvent.click(within(panel).getByRole('button', { name: 'Застосувати' }))
    await waitFor(() =>
      expect(api.calls.at(-1)?.value).toMatchObject({
        filter: { and: [{ field: `contact.custom.${age.id}`, op: 'gt', value: 30 }] },
      }),
    )
  })

  it('поле сделки, скрытое от роли, и поля сделки без права смотреть сделки не предлагаются', async () => {
    const secretGroup = '00000000-0000-4000-9700-000000008888'
    const open = fakeField('open_channel', 'text', { nameUk: 'Відкрите поле' }, 'deal')
    const secret = fakeField(
      'secret_channel',
      'text',
      { nameUk: 'Таємне поле', groupId: secretGroup },
      'deal',
    )
    const permissions = fullPermissions()
    permissions.fieldGroups[secretGroup] = 'hidden'
    const api = fakeListsApi({}, permissions)
    api.customFields = [open, secret]
    await renderAt('/contacts', api)
    const panel = await openEditor()
    addCondition(panel)
    await waitFor(() => expect(objectFields(panel, 'deal').custom).toContain('Відкрите поле'))
    expect(objectFields(panel, 'deal').custom).not.toContain('Таємне поле')
    cleanup()

    const noDeals = fullPermissions()
    noDeals.actions.deals = []
    const blind = fakeListsApi({}, noDeals)
    const size = fakeField('size_blind', 'number', { nameUk: 'Розмір' }, 'organization')
    blind.customFields = [open, size]
    await renderAt('/contacts', blind)
    const second = await openEditor()
    addCondition(second)
    // Поля организации пришли тем же запросом — значит, отказ по сделкам уже получен.
    await waitFor(() => expect(objectFields(second, 'organization').custom).toContain('Розмір'))
    expect(objectFields(second, 'deal').system).toContain('Етап')
    expect(objectFields(second, 'deal').custom).not.toContain('Відкрите поле')
  })
})
