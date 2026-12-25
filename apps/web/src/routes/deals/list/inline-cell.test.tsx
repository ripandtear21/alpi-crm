import {
  type FieldDefinitionSummary,
  type FieldType,
  fullPermissions,
  type RolePermissions,
} from '@alpi/shared'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { I18nextProvider } from 'react-i18next'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { typePart, typeWhole } from '../../../components/date-input/type-date.ts'
import { axeViolations } from '../../../components/filter-menu/axe.ts'
import {
  MENU_CONTACT,
  MENU_ORGANIZATION,
} from '../../../components/filter-menu/fake-filter-menu-api.ts'
import { projectQueryKey } from '../../../components/project-switcher/current-project.tsx'
import {
  fakeProjectsApi,
  PROJECT_ALPI,
} from '../../../components/project-switcher/fake-projects-api.ts'
import { createI18n, type Language } from '../../../i18n/index.ts'
import { createAppRouter } from '../../../router.tsx'
import { fakeAuthApi } from '../../auth/fake-auth-api.ts'
import { fakeDealsApi } from '../fake-deals-api.ts'
import {
  type FakeListsApi,
  fakeContactRow,
  fakeDealRow,
  fakeListsApi,
  fakeOrganizationRow,
  LIST_COLLEAGUE,
  LIST_ME,
  LIST_STAGE_CALL,
} from './fake-lists-api.ts'
import { ListsApiError } from './lists-api.ts'

// Правка в ячейке списка сделок (тикет crm-pipedrive-look/17): карандаш при наведении и фокусе,
// редактор поля в ячейке, Enter и уход фокуса сохраняют, Escape отменяет; без права — карандаша
// нет; смена этапа с обязательными полями — окно «Заповніть поля…». Настоящее дерево маршрутов,
// подставные API.

const GROUP = '00000000-0000-4000-9700-000000009999'
const READ_ONLY_GROUP = '00000000-0000-4000-9700-000000009998'

let counter = 0
function fakeField(
  code: string,
  type: FieldType,
  fields: Partial<FieldDefinitionSummary> = {},
): FieldDefinitionSummary {
  counter += 1
  return {
    id: `00000000-0000-4000-9710-${String(counter).padStart(12, '0')}`,
    entity: 'deal',
    groupId: GROUP,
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

async function renderList(api: FakeListsApi, language: Language = 'uk') {
  const queryClient = new QueryClient()
  const router = createAppRouter({
    history: createMemoryHistory({ initialEntries: ['/deals/list'] }),
    auth: fakeAuthApi(),
    projects: fakeProjectsApi(),
    lists: api,
    deals: fakeDealsApi(),
    queryClient,
  })
  render(
    <I18nextProvider i18n={createI18n(language)}>
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </I18nextProvider>,
  )
  await screen.findByRole('heading', { level: 1 })
  return queryClient
}

const table = () => screen.findByRole('table', { name: /за фільтром/ })

/** Строка сделки по названию. */
async function rowOf(title: string): Promise<HTMLElement> {
  const found = within(await table())
    .getAllByRole('row')
    .find((row) => row.textContent?.includes(title))
  if (!found) throw new Error(`нет строки «${title}»`)
  return found
}

/** Текст строки: неразрывные и узкие пробелы — обычные. */
const text = (element: HTMLElement) => (element.textContent ?? '').replace(/\s/g, ' ')

/** Карандаш поля в строке. */
const pencil = async (title: string, field: string) =>
  within(await rowOf(title)).findByRole('button', { name: `Змінити «${field}»` })

function setup(options: { permissions?: RolePermissions } = {}) {
  const close = fakeField('close', 'date')
  const note = fakeField('note', 'text')
  const locked = fakeField('locked', 'text', { groupId: READ_ONLY_GROUP })
  const budget = fakeField('budget', 'text')
  const deal = fakeDealRow({ title: 'Альфа', amount: 1000, currency: 'EUR' })
  const api = fakeListsApi(
    { deals: [deal, fakeDealRow({ title: 'Бета' })] },
    options.permissions ?? fullPermissions(),
  )
  api.customFields = [close, note, locked, budget]
  api.permissions.fieldGroups = { ...api.permissions.fieldGroups, [READ_ONLY_GROUP]: 'read' }
  api.savedColumns.deals = [
    'title',
    'stage',
    'amount',
    'owner',
    `custom.${close.id}`,
    `custom.${note.id}`,
    `custom.${locked.id}`,
    'contact.phone',
  ]
  return { api, deal }
}

/** Права без «змінювати» у сделок или контактов. */
function withoutEdit(resource: 'deals' | 'contacts'): RolePermissions {
  const permissions = fullPermissions()
  permissions.actions[resource] = permissions.actions[resource].filter(
    (action) => action !== 'edit',
  )
  return permissions
}

const updates = (api: FakeListsApi, method = 'updateDeal') =>
  api.calls.filter((call) => call.method === method)

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  window.localStorage.clear()
})

describe('правка в ячейке списка сделок (тикет crm-pipedrive-look/17)', () => {
  it('сумма: нажатие на карандаш — поле ввода в ячейке, Enter сохраняет, новая сумма в строке', async () => {
    const { api, deal } = setup()
    await renderList(api)
    fireEvent.click(await pencil('Альфа', 'Сума'))
    const input = within(await rowOf('Альфа')).getByRole('spinbutton', { name: 'Сума' })
    expect(document.activeElement).toBe(input)
    fireEvent.change(input, { target: { value: '1500' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    await waitFor(() => expect(text(screen.getByRole('row', { name: /Альфа/ }))).toMatch(/1 500/))
    expect(updates(api)).toEqual([
      { method: 'updateDeal', entity: deal.id, value: { amount: 1500 } },
    ])
    expect(within(await rowOf('Альфа')).queryByRole('spinbutton')).toBeNull()
  })

  it('своё поле-дата: уход фокуса сохраняет, дата в строке', async () => {
    const { api, deal } = setup()
    await renderList(api)
    fireEvent.click(await pencil('Альфа', 'Поле close'))
    const input = within(await rowOf('Альфа')).getByLabelText('Поле close', { selector: 'input' })
    fireEvent.change(input, { target: { value: '2026-12-20' } })
    fireEvent.blur(input)

    await waitFor(() =>
      expect(text(screen.getByRole('row', { name: /Альфа/ }))).toContain('20.12.2026'),
    )
    expect(updates(api)).toEqual([
      { method: 'updateDeal', entity: deal.id, value: { custom: { close: '2026-12-20' } } },
    ])
  })

  // Тикет crm-pipedrive-look/87.
  it('недописанная дата: ошибка, запроса нет, ячейка открыта; пустое поле очищается', async () => {
    const { api, deal } = setup()
    deal.custom = { close: '2026-11-25' }
    await renderList(api)
    fireEvent.click(await pencil('Альфа', 'Поле close'))
    const input = within(await rowOf('Альфа')).getByLabelText('Поле close', { selector: 'input' })
    typePart(input)
    fireEvent.keyDown(input, { key: 'Enter' })
    expect((await screen.findByRole('alert')).textContent).toBe(
      '«Поле close»: Введіть дату повністю або очистьте поле. Значення не збережено.',
    )
    expect(updates(api)).toEqual([])
    expect(input.isConnected).toBe(true)

    typeWhole(input, '')
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() =>
      expect(updates(api)).toEqual([
        { method: 'updateDeal', entity: deal.id, value: { custom: { close: null } } },
      ]),
    )
  })

  it('часть даты в пустой ячейке — ошибка; Escape закрывает без запроса', async () => {
    const { api } = setup()
    await renderList(api)
    fireEvent.click(await pencil('Альфа', 'Поле close'))
    const input = within(await rowOf('Альфа')).getByLabelText('Поле close', { selector: 'input' })
    typePart(input)
    fireEvent.blur(input)
    expect((await screen.findByRole('alert')).textContent).toContain('Введіть дату повністю')
    expect(input.isConnected).toBe(true)
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(input.isConnected).toBe(false)
    expect(updates(api)).toEqual([])
  })

  it.each(['0026-12-23', '20265-12-23'])('год вне границ (%s): отказ, запроса нет', async (day) => {
    const { api } = setup()
    await renderList(api)
    fireEvent.click(await pencil('Альфа', 'Поле close'))
    const input = within(await rowOf('Альфа')).getByLabelText('Поле close', { selector: 'input' })
    typeWhole(input, day)
    fireEvent.keyDown(input, { key: 'Enter' })
    expect((await screen.findByRole('alert')).textContent).toContain('Рік має бути від 1800')
    expect(updates(api)).toEqual([])
  })

  describe('сообщение ячейки снимается вместе с причиной', () => {
    const PART = '«Поле close»: Введіть дату повністю або очистьте поле. Значення не збережено.'
    const alert = () => screen.queryByRole('alert')?.textContent ?? null
    const openClose = async (title: string) => {
      fireEvent.click(await pencil(title, 'Поле close'))
      return within(await rowOf(title)).getByLabelText('Поле close', { selector: 'input' })
    }
    /** Открыть дату строки, стереть часть и нажать Enter: сообщение на экране. */
    const leavePart = async (title: string) => {
      const input = await openClose(title)
      typePart(input)
      fireEvent.keyDown(input, { key: 'Enter' })
      await waitFor(() => expect(alert()).toBe(PART))
      return input
    }

    it('дату дописали и сохранили', async () => {
      const { api } = setup()
      await renderList(api)
      const input = await leavePart('Альфа')
      typeWhole(input, '2026-12-20')
      fireEvent.keyDown(input, { key: 'Enter' })
      await waitFor(async () => expect(text(await rowOf('Альфа'))).toContain('20.12.2026'))
      await waitFor(() => expect(alert()).toBeNull())
      expect(updates(api)).toHaveLength(1)
    })

    it('Escape; закрытие без изменений', async () => {
      const { api } = setup()
      await renderList(api)
      fireEvent.keyDown(await leavePart('Альфа'), { key: 'Escape' })
      expect(alert()).toBeNull()

      const input = await leavePart('Альфа')
      typeWhole(input, '')
      fireEvent.blur(input)
      await waitFor(() => expect(alert()).toBeNull())
      expect(input.isConnected).toBe(false)
      expect(updates(api)).toEqual([])
    })

    it('отказ закрыл ячейку — сообщение остаётся до удачного сохранения этой ячейки', async () => {
      const { api } = setup()
      await renderList(api)
      const wrong = await openClose('Альфа')
      typeWhole(wrong, '0026-12-20')
      fireEvent.keyDown(wrong, { key: 'Enter' })
      await waitFor(() => expect(alert()).toContain('Рік має бути від 1800'))
      expect(wrong.isConnected).toBe(false)

      const input = await openClose('Альфа')
      expect(alert()).toContain('Рік має бути від 1800')
      typeWhole(input, '2026-12-20')
      fireEvent.keyDown(input, { key: 'Enter' })
      await waitFor(async () => expect(text(await rowOf('Альфа'))).toContain('20.12.2026'))
      await waitFor(() => expect(alert()).toBeNull())
    })

    it('сообщение другой ячейки не тронуто', async () => {
      const { api } = setup()
      await renderList(api)
      const alfa = await leavePart('Альфа')
      // «Бета» отказала позже: на экране её сообщение, «Альфа» закрывается без него.
      const beta = await openClose('Бета')
      typeWhole(beta, '0026-12-20')
      fireEvent.keyDown(beta, { key: 'Enter' })
      await waitFor(() => expect(alert()).toContain('Рік має бути від 1800'))
      fireEvent.keyDown(alfa, { key: 'Escape' })
      expect(alfa.isConnected).toBe(false)
      expect(alert()).toContain('Рік має бути від 1800')

      // Удачное сохранение соседней ячейки чужого сообщения тоже не снимает.
      fireEvent.click(await pencil('Альфа', 'Сума'))
      const amount = within(await rowOf('Альфа')).getByRole('spinbutton', { name: 'Сума' })
      fireEvent.change(amount, { target: { value: '1500' } })
      fireEvent.keyDown(amount, { key: 'Enter' })
      await waitFor(async () => expect(text(await rowOf('Альфа'))).toMatch(/1 500/))
      expect(alert()).toContain('Рік має бути від 1800')
    })

    it('строка ушла из списка с открытой ячейкой', async () => {
      const { api } = setup()
      const queryClient = await renderList(api)
      await leavePart('Альфа')
      api.rows.deals = api.rows.deals.filter((row) => row.title !== 'Альфа')
      const key = projectQueryKey(PROJECT_ALPI.id, 'lists', 'deals')
      void queryClient.invalidateQueries({ queryKey: key })
      await waitFor(() => expect(screen.queryByRole('row', { name: /Альфа/ })).toBeNull())
      expect(alert()).toBeNull()
    })
  })

  // Тикет crm-fields/11: любой отказ повтора — в самом окне, введённое в нём остаётся.
  it.each([
    [
      'контакт уже участник',
      new ListsApiError(409, 'CONTACT_IS_PARTICIPANT'),
      'Етап не змінено: цей контакт — учасник угоди, спершу приберіть його з учасників.',
    ],
    [
      'нет права',
      new ListsApiError(403, 'PERMISSION_DENIED'),
      'Етап не змінено: немає права на цю дію.',
    ],
    [
      'записи заняты',
      new ListsApiError(503, 'RECORDS_BUSY'),
      'Етап не змінено: записи саме змінював хтось інший, спробуйте ще раз.',
    ],
    ['отказ без своего текста', new ListsApiError(500, 'INTERNAL'), 'Етап не змінено. Спробуйте'],
    ['обрыв сети', new TypeError('Failed to fetch'), 'Етап не змінено: Немає мережі.'],
  ])(
    'отказ повтора из окна обязательных полей: %s — окно открыто, введённое на месте',
    async (_name, failure, message) => {
      const online = vi
        .spyOn(window.navigator, 'onLine', 'get')
        .mockReturnValue(failure instanceof ListsApiError)
      const { api } = setup()
      api.stageRequirements[LIST_STAGE_CALL] = ['budget']
      await renderList(api)
      fireEvent.click(await pencil('Альфа', 'Етап'))
      const stage = within(await rowOf('Альфа')).getByRole('combobox', { name: 'Етап' })
      fireEvent.change(stage, { target: { value: LIST_STAGE_CALL } })
      fireEvent.keyDown(stage, { key: 'Enter' })
      const dialog = await screen.findByRole('dialog', { name: /Заповніть поля/ })
      const budget = within(dialog).getByRole('textbox', {
        name: /Поле budget/,
      }) as HTMLInputElement
      fireEvent.change(budget, { target: { value: '15 000' } })
      api.failNext = failure
      fireEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }))
      expect((await within(dialog).findByRole('alert')).textContent).toContain(message)
      expect(budget.isConnected).toBe(true)
      expect(budget.value).toBe('15 000')
      expect(api.rows.deals.find((d) => d.title === 'Альфа')?.stageId).not.toBe(LIST_STAGE_CALL)

      online.mockRestore()
      // Сервер всё записал, а ответ потерялся: повтор с тем же ключом второй раз ничего не пишет.
      api.idempotency.loseNext = true
      fireEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }))
      await waitFor(() =>
        expect(api.rows.deals.find((d) => d.title === 'Альфа')?.stageId).toBe(LIST_STAGE_CALL),
      )
      await within(dialog).findByText('Етап не змінено. Спробуйте ще раз.')
      const written = updates(api, 'changeDealStage').length
      fireEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }))
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      await waitFor(async () => expect(text(await rowOf('Альфа'))).toContain('Дзвінок'))
      expect(screen.queryByRole('alert')).toBeNull()
      expect(updates(api, 'changeDealStage')).toHaveLength(written)
    },
  )

  it('своё текстовое поле: Enter сохраняет; ответственный — выбор из списка', async () => {
    const { api, deal } = setup()
    await renderList(api)
    fireEvent.click(await pencil('Альфа', 'Поле note'))
    const note = within(await rowOf('Альфа')).getByRole('textbox', { name: 'Поле note' })
    fireEvent.change(note, { target: { value: 'Тепла' } })
    fireEvent.keyDown(note, { key: 'Enter' })
    await waitFor(() => expect(text(screen.getByRole('row', { name: /Альфа/ }))).toContain('Тепла'))

    fireEvent.click(await pencil('Альфа', 'Відповідальний'))
    const owner = within(await rowOf('Альфа')).getByRole('combobox', { name: 'Відповідальний' })
    fireEvent.change(owner, { target: { value: LIST_COLLEAGUE.id } })
    fireEvent.keyDown(owner, { key: 'Enter' })
    await waitFor(() =>
      expect(text(screen.getByRole('row', { name: /Альфа/ }))).toContain(LIST_COLLEAGUE.name),
    )
    expect(updates(api)).toEqual([
      { method: 'updateDeal', entity: deal.id, value: { custom: { note: 'Тепла' } } },
      { method: 'updateDeal', entity: deal.id, value: { ownerId: LIST_COLLEAGUE.id } },
    ])
  })

  /** Права без «передачи сделок»; охват изменения — все. */
  const withoutTransfer = () => {
    const permissions = fullPermissions()
    permissions.standalone = permissions.standalone.filter((p) => p !== 'transfer_deals')
    return permissions
  }
  const optionsOf = async (title: string) => {
    const owner = within(await rowOf(title)).getByRole('combobox', { name: 'Відповідальний' })
    return within(owner)
      .getAllByRole('option')
      .map((option) => option.textContent)
  }

  it('менеджер передаёт свою сделку: в ячейке — все участники, строка уходит, сообщение без ошибки', async () => {
    const { api, deal } = setup({ permissions: withoutTransfer() })
    api.ownerList = [LIST_ME]
    const update = api.updateDeal.bind(api)
    api.updateDeal = async (...args) => {
      await update(...args)
      api.rows.deals = api.rows.deals.filter((row) => row.ownerId === LIST_ME.id)
      return { warnings: ['OWNER_PIPELINE_HIDDEN'] }
    }
    const queryClient = await renderList(api)
    // Эти экраны открывали раньше: «назад» не должно показать их прежние данные.
    const seen = [
      projectQueryKey(PROJECT_ALPI.id, 'deal', deal.id),
      projectQueryKey(PROJECT_ALPI.id, 'contact', 'contact-1'),
      projectQueryKey(PROJECT_ALPI.id, 'timeline', 'deals', deal.id, 'all'),
      projectQueryKey(PROJECT_ALPI.id, 'registrations', 'deal', deal.id),
      projectQueryKey(PROJECT_ALPI.id, 'contact-deals', 'contact-1'),
      projectQueryKey(PROJECT_ALPI.id, 'lists', 'contacts', 'rows'),
      // Открытые задачи сделки ушли с ней (тикет crm-pipedrive-look/85).
      projectQueryKey(PROJECT_ALPI.id, 'tasks', 'screen', {}),
      projectQueryKey(PROJECT_ALPI.id, 'task-link-name', 'deal', deal.id),
    ]
    for (const queryKey of seen) queryClient.setQueryData(queryKey, 'прежние данные')
    fireEvent.click(await pencil('Альфа', 'Відповідальний'))
    // Без общей очереди: в неё сервер без «передачи сделок» не вернёт.
    await waitFor(async () =>
      expect(await optionsOf('Альфа')).toEqual([LIST_ME.name, LIST_COLLEAGUE.name]),
    )
    const owner = within(await rowOf('Альфа')).getByRole('combobox', { name: 'Відповідальний' })
    fireEvent.change(owner, { target: { value: LIST_COLLEAGUE.id } })
    fireEvent.keyDown(owner, { key: 'Enter' })
    expect(
      await screen.findByText('Угоду «Альфа» передано. Новий відповідальний — Остап Тестовий.'),
    ).toBeTruthy()
    // Воронка закрыта роли нового ответственного (тикет crm-build/33) — уведомление.
    expect(
      screen.getByText(
        'Відповідальний — Остап Тестовий. Воронку закрито для ролі цього учасника: угоди він не побачить.',
      ),
    ).toBeTruthy()
    expect(seen.filter((queryKey) => queryClient.getQueryData(queryKey) !== undefined)).toEqual([])
    expect(screen.queryByRole('row', { name: /Альфа/ })).toBeNull()
    expect(screen.getByRole('row', { name: /Бета/ })).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(updates(api)).toEqual([
      { method: 'updateDeal', entity: deal.id, value: { ownerId: LIST_COLLEAGUE.id } },
    ])
  })

  it('чужая сделка: без «передачи сделок» не передаётся, с ним — только людям в охвате', async () => {
    const foreign = { ownerId: LIST_COLLEAGUE.id, ownerName: LIST_COLLEAGUE.name }
    const { api, deal } = setup({ permissions: withoutTransfer() })
    Object.assign(deal, foreign)
    await renderList(api)
    await pencil('Альфа', 'Сума')
    expect(
      within(await rowOf('Альфа')).queryByRole('button', { name: 'Змінити «Відповідальний»' }),
    ).toBeNull()
    cleanup()

    const lead = setup()
    Object.assign(lead.deal, foreign)
    lead.api.ownerList = [LIST_COLLEAGUE]
    await renderList(lead.api)
    fireEvent.click(await pencil('Альфа', 'Відповідальний'))
    expect(await optionsOf('Альфа')).toEqual(['Без відповідального', LIST_COLLEAGUE.name])
  })

  it('людей список берёт одним запросом: отключённый — в фильтре, но не среди «кому назначить» (crm-build/28)', async () => {
    const { api, deal } = setup()
    // Чужая сделка: свою передают всем участникам, это другой запрос.
    Object.assign(deal, { ownerId: LIST_COLLEAGUE.id, ownerName: LIST_COLLEAGUE.name })
    api.ownerList = [LIST_ME, LIST_COLLEAGUE, { id: 'user-gone', name: 'Колишній', disabled: true }]
    const people = vi.spyOn(api.menu, 'dealOwners')
    await renderList(api)
    fireEvent.click(await pencil('Альфа', 'Відповідальний'))
    expect(await optionsOf('Альфа')).toEqual([
      'Без відповідального',
      LIST_ME.name,
      LIST_COLLEAGUE.name,
    ])
    fireEvent.click(screen.getByRole('button', { name: /^Фільтр: / }))
    const popup = await screen.findByRole('dialog', { name: 'Фільтр' })
    fireEvent.click(within(popup).getByRole('tab', { name: 'Власники' }))
    expect(
      await within(popup).findByRole('menuitemradio', { name: 'Колишній (вимкнений)' }),
    ).toBeTruthy()
    expect(people).toHaveBeenCalledTimes(1)
  })

  it('массового меню у менеджера нет, «Власники» фильтра прежние', async () => {
    const permissions = withoutTransfer()
    permissions.standalone = permissions.standalone.filter((p) => p !== 'bulk_operations')
    const { api } = setup({ permissions })
    api.ownerList = [LIST_ME]
    await renderList(api)
    await pencil('Альфа', 'Відповідальний')
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Вибрати «Альфа»' }))
    expect(screen.queryByRole('button', { name: 'Масова дія' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /^Фільтр: / }))
    const popup = await screen.findByRole('dialog', { name: 'Фільтр' })
    fireEvent.click(within(popup).getByRole('tab', { name: 'Власники' }))
    expect(await within(popup).findByRole('menuitemradio', { name: LIST_ME.name })).toBeTruthy()
    expect(within(popup).queryByRole('menuitemradio', { name: LIST_COLLEAGUE.name })).toBeNull()
  })

  it('Escape отменяет: запроса нет, прежнее значение, фокус — на карандаше', async () => {
    const { api } = setup()
    await renderList(api)
    const edit = await pencil('Альфа', 'Сума')
    fireEvent.click(edit)
    const input = within(await rowOf('Альфа')).getByRole('spinbutton', { name: 'Сума' })
    fireEvent.change(input, { target: { value: '999' } })
    fireEvent.keyDown(input, { key: 'Escape' })

    expect(within(await rowOf('Альфа')).queryByRole('spinbutton')).toBeNull()
    expect(text(await rowOf('Альфа'))).toMatch(/1 000/)
    expect(document.activeElement).toBe(await pencil('Альфа', 'Сума'))
    expect(updates(api)).toEqual([])
  })

  it('без права «угоди: змінювати» поля сделки не правятся; колонка контакта — по праву на контакт', async () => {
    const { api, deal } = setup({ permissions: withoutEdit('deals') })
    deal.contactPhone = '+380671234567'
    await renderList(api)
    // Карандаш поля контакта есть: право «контакти: змінювати» осталось (пункт 2 тикета).
    const phone = await pencil('Альфа', 'Телефон (Контакт)')
    const row = await rowOf('Альфа')
    const edits = within(row)
      .queryAllByRole('button', { name: /^Змінити/ })
      .map((button) => button.getAttribute('aria-label'))
    expect(edits).toEqual([phone.getAttribute('aria-label')])
    // Заголовок — ссылка на страницу сделки, как раньше.
    expect(within(row).getByRole('link', { name: 'Альфа' })).toBeTruthy()
  })

  it('без права «контакти: змінювати» колонка контакта не правится, поля сделки — да', async () => {
    const { api, deal } = setup({ permissions: withoutEdit('contacts') })
    deal.contactPhone = '+380671234567'
    await renderList(api)
    expect(await pencil('Альфа', 'Сума')).toBeTruthy()
    expect(
      within(await rowOf('Альфа')).queryByRole('button', { name: 'Змінити «Телефон (Контакт)»' }),
    ).toBeNull()
  })

  it('поле группы «только чтение» не правится, остальные — да', async () => {
    const { api } = setup()
    await renderList(api)
    expect(await pencil('Альфа', 'Сума')).toBeTruthy()
    expect(
      within(await rowOf('Альфа')).queryByRole('button', { name: 'Змінити «Поле locked»' }),
    ).toBeNull()
  })

  // Тикет crm-fields/11: пустое поле — «сумма не указана», а не ноль.
  it.each([
    ['стёртая — null', '', null],
    ['введённый 0 — ноль', '0', 0],
  ])('сумма: %s', async (_name, typed, sent) => {
    const { api, deal } = setup()
    await renderList(api)
    fireEvent.click(await pencil('Альфа', 'Сума'))
    const input = within(await rowOf('Альфа')).getByRole('spinbutton', { name: 'Сума' })
    fireEvent.change(input, { target: { value: typed } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() =>
      expect(updates(api)).toEqual([
        { method: 'updateDeal', entity: deal.id, value: { amount: sent } },
      ]),
    )
    await waitFor(async () => expect(text(await rowOf('Альфа'))).not.toMatch(/1 000/))
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('отказ сохранения: значение возвращается, сообщение — в live-области', async () => {
    const { api } = setup()
    api.failNext = new ListsApiError(500, 'INTERNAL')
    await renderList(api)
    fireEvent.click(await pencil('Альфа', 'Сума'))
    const input = within(await rowOf('Альфа')).getByRole('spinbutton', { name: 'Сума' })
    fireEvent.change(input, { target: { value: '1500' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    expect((await screen.findByRole('alert')).textContent).toMatch(/Сума/)
    expect(within(await rowOf('Альфа')).queryByRole('spinbutton')).toBeNull()
    expect(text(await rowOf('Альфа'))).toMatch(/1 000/)
  })

  it.each([
    [
      'uk',
      'Не вдалося зберегти «Відповідальний»: записи саме змінював хтось інший, спробуйте ще раз. Значення повернуто.',
    ],
    [
      'ru',
      'Не удалось сохранить «Владелец»: записи в это время менял кто-то ещё, попробуйте снова. Значение возвращено.',
    ],
  ] as const)(
    'ответственный: сделку всё время меняет кто-то ещё (503 RECORDS_BUSY), %s — просьба повторить (тикет crm-build/27)',
    async (language, message) => {
      const { api } = setup()
      api.failNext = new ListsApiError(503, 'RECORDS_BUSY')
      await renderList(api, language)
      const t = createI18n(language).getFixedT(language, 'lists')
      const field = t('column.deals.owner')
      const row = await screen.findByRole('row', { name: /Альфа/ })
      fireEvent.click(await within(row).findByRole('button', { name: t('inline.edit', { field }) }))
      const owner = within(row).getByRole('combobox', { name: field })
      fireEvent.change(owner, { target: { value: LIST_COLLEAGUE.id } })
      fireEvent.keyDown(owner, { key: 'Enter' })
      expect((await screen.findByRole('alert')).textContent).toContain(message)
    },
  )

  it('заголовок — ссылка на сделку; карандаш у него — отдельная кнопка', async () => {
    const { api, deal } = setup()
    await renderList(api)
    const row = await rowOf('Альфа')
    expect(within(row).getByRole('link', { name: 'Альфа' }).getAttribute('href')).toContain(
      `/deals/${deal.id}`,
    )
    fireEvent.click(await pencil('Альфа', 'Назва'))
    const input = within(await rowOf('Альфа')).getByRole('textbox', { name: 'Назва' })
    fireEvent.change(input, { target: { value: 'Альфа-2' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(await screen.findByRole('link', { name: 'Альфа-2' })).toBeTruthy()
    expect(updates(api)).toEqual([
      { method: 'updateDeal', entity: deal.id, value: { title: 'Альфа-2' } },
    ])
  })

  it('смена этапа с обязательными полями открывает окно «Заповніть поля…»; «Зберегти» меняет этап', async () => {
    const { api, deal } = setup()
    api.stageRequirements[LIST_STAGE_CALL] = ['budget']
    await renderList(api)
    fireEvent.click(await pencil('Альфа', 'Етап'))
    const stage = within(await rowOf('Альфа')).getByRole('combobox', { name: 'Етап' })
    fireEvent.change(stage, { target: { value: LIST_STAGE_CALL } })
    fireEvent.keyDown(stage, { key: 'Enter' })

    const dialog = await screen.findByRole('dialog', { name: /Заповніть поля для етапу «Дзвінок»/ })
    fireEvent.change(within(dialog).getByRole('textbox', { name: /Поле budget/ }), {
      target: { value: '15 000' },
    })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }))

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await waitFor(async () => expect(text(await rowOf('Альфа'))).toContain('Дзвінок'))
    expect(updates(api, 'changeDealStage').map((call) => call.value)).toEqual([
      { stageId: LIST_STAGE_CALL, custom: undefined },
      { stageId: LIST_STAGE_CALL, custom: { budget: '15 000' } },
    ])
    expect(api.rows.deals.find((d) => d.id === deal.id)?.stageId).toBe(LIST_STAGE_CALL)
  })

  it('смена этапа с обязательным системным полем (тикет crm-fields/11): значение уходит вместе с этапом', async () => {
    const { api, deal } = setup()
    api.failNext = new ListsApiError(422, 'STAGE_REQUIREMENTS_MISSING', {
      fields: [],
      names: [],
      hiddenCount: 0,
      system: [{ code: 'amount', fillable: true }],
    })
    await renderList(api)
    fireEvent.click(await pencil('Альфа', 'Етап'))
    const stage = within(await rowOf('Альфа')).getByRole('combobox', { name: 'Етап' })
    fireEvent.change(stage, { target: { value: LIST_STAGE_CALL } })
    fireEvent.keyDown(stage, { key: 'Enter' })

    const dialog = await screen.findByRole('dialog', { name: /Заповніть поля для етапу «Дзвінок»/ })
    fireEvent.change(within(dialog).getByLabelText('Сума * (EUR)'), { target: { value: '1200' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(updates(api, 'changeDealStage').at(-1)?.value).toEqual({
      stageId: LIST_STAGE_CALL,
      custom: {},
      fill: { amount: 1200 },
    })
    expect(api.rows.deals.find((d) => d.id === deal.id)?.stageId).toBe(LIST_STAGE_CALL)
  })

  it('ответственный из формы полей сделки не увидит — уведомление (тикет crm-build/33)', async () => {
    const { api } = setup()
    api.failNext = new ListsApiError(422, 'STAGE_REQUIREMENTS_MISSING', {
      fields: [],
      names: [],
      hiddenCount: 0,
      system: [{ code: 'ownerId', fillable: true }],
    })
    const change = api.changeDealStage.bind(api)
    api.changeDealStage = async (...args) => ({
      ...(await change(...args)),
      warnings: ['OWNER_PIPELINE_HIDDEN'],
    })
    await renderList(api)
    fireEvent.click(await pencil('Альфа', 'Етап'))
    const stage = within(await rowOf('Альфа')).getByRole('combobox', { name: 'Етап' })
    fireEvent.change(stage, { target: { value: LIST_STAGE_CALL } })
    fireEvent.keyDown(stage, { key: 'Enter' })
    const dialog = await screen.findByRole('dialog', { name: /Заповніть поля для етапу «Дзвінок»/ })
    const owner = within(dialog).getByLabelText('Відповідальний *') as HTMLSelectElement
    await waitFor(() => expect(owner.options.length).toBeGreaterThan(1))
    fireEvent.change(owner, { target: { value: LIST_COLLEAGUE.id } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }))
    expect(
      await screen.findByText(/Відповідальний — Остап Тестовий\. Воронку закрито/),
    ).toBeTruthy()
  })

  it('с клавиатуры: Tab до ячейки суммы, Enter, ввод, Enter', async () => {
    const { api, deal } = setup()
    await renderList(api)
    const target = await pencil('Альфа', 'Сума')
    const user = userEvent.setup()
    for (let i = 0; i < 80 && document.activeElement !== target; i += 1) await user.tab()
    expect(document.activeElement).toBe(target)
    await user.keyboard('{Enter}')
    const input = within(await rowOf('Альфа')).getByRole('spinbutton', { name: 'Сума' })
    expect(document.activeElement).toBe(input)
    await user.clear(input)
    await user.type(input, '2500{Enter}')

    await waitFor(() => expect(text(screen.getByRole('row', { name: /Альфа/ }))).toMatch(/2 500/))
    expect(updates(api)).toEqual([
      { method: 'updateDeal', entity: deal.id, value: { amount: 2500 } },
    ])
  })

  it('организация сделки: поиск записи в ячейке, выбор, Enter — новая организация в строке', async () => {
    const { api, deal } = setup()
    api.rows.organizations = [
      fakeOrganizationRow({ id: MENU_ORGANIZATION.id, name: MENU_ORGANIZATION.label }),
    ]
    api.savedColumns.deals = ['title', 'organization']
    await renderList(api)
    fireEvent.click(await pencil('Альфа', 'Організація'))
    const group = within(await rowOf('Альфа')).getByRole('group', { name: 'Організація' })
    const search = within(group).getByRole('combobox')
    fireEvent.change(search, { target: { value: 'Виг' } })
    fireEvent.mouseDown(await screen.findByRole('option', { name: MENU_ORGANIZATION.label }))
    fireEvent.keyDown(search, { key: 'Enter' })

    await waitFor(async () =>
      expect(
        within(await rowOf('Альфа')).getByRole('link', { name: MENU_ORGANIZATION.label }),
      ).toBeTruthy(),
    )
    expect(updates(api)).toEqual([
      { method: 'updateDeal', entity: deal.id, value: { organizationId: MENU_ORGANIZATION.id } },
    ])
  })

  // Доработка PR #486: Enter, которым выбран вариант, ячейку не закрывает.
  describe.each([
    {
      column: 'organization',
      label: 'Організація',
      field: 'organizationId',
      hit: MENU_ORGANIZATION,
    },
    { column: 'contact', label: 'Контакт', field: 'primaryContactId', hit: MENU_CONTACT },
  ])('поиск записи с клавиатуры: $label', ({ column, label, field, hit }) => {
    const HINT = 'Enter або натискання поза полем — зберегти, Esc — скасувати.'
    async function openSearch(current: string | null = null) {
      const deal = fakeDealRow({
        title: 'Альфа',
        organizationId: current,
        organizationName: current && hit.label,
        primaryContactId: current,
        contactName: current && hit.label,
      })
      const api = fakeListsApi({ deals: [deal] })
      api.rows.organizations = [fakeOrganizationRow({ id: hit.id, name: hit.label })]
      api.rows.contacts = [fakeContactRow({ id: hit.id, firstName: 'Ірина', lastName: 'Тестова' })]
      api.savedColumns.deals = ['title', column]
      await renderList(api)
      fireEvent.click(await pencil('Альфа', label))
      const group = within(await rowOf('Альфа')).getByRole('group', { name: label })
      return { api, deal, group, search: within(group).getByRole('combobox') }
    }
    async function chooseByKeys() {
      const opened = await openSearch()
      const user = userEvent.setup()
      expect(within(opened.group).queryByText(HINT)).toBeNull()
      await user.type(opened.search, hit.label.slice(0, 3))
      await screen.findByRole('option', { name: hit.label })
      await user.keyboard('{ArrowDown}{Enter}')
      // Редактор открыт, выбранное видно, запроса ещё нет; рядом — как сохранить.
      expect(
        within(opened.group).getByRole('button', { name: `Прибрати «${hit.label}»` }),
      ).toBeTruthy()
      expect(within(opened.group).getByText(HINT).getAttribute('role')).toBe('status')
      expect(document.activeElement).toBe(opened.search)
      expect(updates(opened.api)).toEqual([])
      return { ...opened, user }
    }
    const saved = (deal: { id: string }, value: string | null) => [
      { method: 'updateDeal', entity: deal.id, value: { [field]: value } },
    ]

    it('стрелка и Enter выбирают, второй Enter сохраняет', async () => {
      const { api, deal, user } = await chooseByKeys()
      await user.keyboard('{Enter}')
      await waitFor(() => expect(updates(api)).toEqual(saved(deal, hit.id)))
      expect(
        await within(await rowOf('Альфа')).findByRole('link', { name: hit.label }),
      ).toBeTruthy()
    })

    it('выбранное с клавиатуры: уход из поля сохраняет', async () => {
      const { api, deal, user } = await chooseByKeys()
      await user.click(document.body)
      await waitFor(() => expect(updates(api)).toEqual(saved(deal, hit.id)))
    })

    it('выбранное с клавиатуры: Escape отменяет', async () => {
      const { api, user } = await chooseByKeys()
      await user.keyboard('{Escape}')
      expect(within(await rowOf('Альфа')).queryByRole('group', { name: label })).toBeNull()
      expect(within(await rowOf('Альфа')).queryByRole('link', { name: hit.label })).toBeNull()
      expect(updates(api)).toEqual([])
    })

    it('«×» возвращает фокус в поиск, щелчок мимо сохраняет пустое', async () => {
      const { api, deal, group, search } = await openSearch(hit.id)
      const user = userEvent.setup()
      await user.click(
        await within(group).findByRole('button', { name: `Прибрати «${hit.label}»` }),
      )
      expect(document.activeElement).toBe(search)
      expect(updates(api)).toEqual([])
      await user.click(document.body)
      await waitFor(() => expect(updates(api)).toEqual(saved(deal, null)))
    })
  })

  // Тикет crm-deals/21.
  describe('контакт сделки', () => {
    const CONTACT_NAME = MENU_CONTACT.label
    function withContact(fields: Partial<Parameters<typeof fakeDealRow>[0]> = {}) {
      const deal = fakeDealRow({
        title: 'Альфа',
        primaryContactId: null,
        contactName: null,
        ...fields,
      })
      const api = fakeListsApi({
        deals: [deal],
        contacts: [
          fakeContactRow({ id: MENU_CONTACT.id, firstName: 'Ірина', lastName: 'Тестова' }),
        ],
      })
      api.savedColumns.deals = ['title', 'contact', 'contact.phone']
      return { api, deal }
    }
    const openContact = async () => {
      fireEvent.click(await pencil('Альфа', 'Контакт'))
      return within(await rowOf('Альфа')).getByRole('group', { name: 'Контакт' })
    }

    it('пустой контакт ставится на месте; телефон без контакта не правится', async () => {
      const { api, deal } = withContact()
      await renderList(api)
      const group = await openContact()
      expect(
        within(await rowOf('Альфа')).queryByRole('button', { name: 'Змінити «Телефон (Контакт)»' }),
      ).toBeNull()
      const search = within(group).getByRole('combobox')
      fireEvent.change(search, { target: { value: 'Тест' } })
      fireEvent.mouseDown(await screen.findByRole('option', { name: CONTACT_NAME }))
      fireEvent.keyDown(search, { key: 'Enter' })
      await waitFor(async () =>
        expect(
          within(await rowOf('Альфа'))
            .getByRole('link', { name: CONTACT_NAME })
            .getAttribute('href'),
        ).toBe(`/p/alpi/contacts/${MENU_CONTACT.id}`),
      )
      expect(updates(api)).toEqual([
        { method: 'updateDeal', entity: deal.id, value: { primaryContactId: MENU_CONTACT.id } },
      ])
    })

    it('контакт убирается — в ячейке прочерк', async () => {
      const { api, deal } = withContact({
        primaryContactId: MENU_CONTACT.id,
        contactName: CONTACT_NAME,
      })
      await renderList(api)
      const group = await openContact()
      fireEvent.click(
        await within(group).findByRole('button', { name: `Прибрати «${CONTACT_NAME}»` }),
      )
      fireEvent.keyDown(within(group).getByRole('combobox'), { key: 'Enter' })
      await waitFor(async () =>
        expect(within(await rowOf('Альфа')).getByText('Контакту немає')).toBeTruthy(),
      )
      expect(updates(api)).toEqual([
        { method: 'updateDeal', entity: deal.id, value: { primaryContactId: null } },
      ])
    })

    it('скрытый от роли контакт и роль без права видеть контакты — ячейка не правится', async () => {
      const { api } = withContact({ primaryContactId: MENU_CONTACT.id })
      await renderList(api)
      const noPencil = async () =>
        expect(
          within(await rowOf('Альфа')).queryByRole('button', { name: 'Змінити «Контакт»' }),
        ).toBeNull()
      await pencil('Альфа', 'Назва')
      await noPencil()
      cleanup()

      const blind = withContact().api
      blind.permissions.actions.contacts = []
      await renderList(blind)
      await pencil('Альфа', 'Назва')
      await noPencil()
    })

    it('контакт уже участник сделки — причина в сообщении, прежнее значение на месте', async () => {
      const { api } = withContact()
      await renderList(api)
      const search = within(await openContact()).getByRole('combobox')
      fireEvent.change(search, { target: { value: 'Тест' } })
      fireEvent.mouseDown(await screen.findByRole('option', { name: CONTACT_NAME }))
      api.failNext = new ListsApiError(409, 'CONTACT_IS_PARTICIPANT')
      fireEvent.keyDown(search, { key: 'Enter' })
      expect(await screen.findByText(/цей контакт — учасник угоди/)).toBeTruthy()
      expect(within(await rowOf('Альфа')).getByText('Контакту немає')).toBeTruthy()
    })
  })

  it('колонка контакта правится как поле контакта: телефон основного контакта', async () => {
    const { api, deal } = setup()
    deal.contactPhone = '+380671234567'
    await renderList(api)
    fireEvent.click(await pencil('Альфа', 'Телефон (Контакт)'))
    const input = within(await rowOf('Альфа')).getByRole('textbox', { name: 'Телефон (Контакт)' })
    fireEvent.change(input, { target: { value: '+380501112233' } })
    fireEvent.keyDown(input, { key: 'Enter' })

    await waitFor(async () => expect(text(await rowOf('Альфа'))).toContain('+380 50 111 2233'))
    expect(updates(api, 'updateRelated')).toEqual([
      {
        method: 'updateRelated',
        entity: `contact:${deal.primaryContactId}`,
        value: { phone: '+380501112233' },
      },
    ])
  })

  // Тикет crm-deals/33: те же подсказки, что в форме и карточке контакта.
  describe('подсказки о телефоне контакта', () => {
    const PAVLO = { id: '00000000-0000-4000-9600-0000000000a1', firstName: 'Павло', lastName: null }
    function withPhone() {
      const deal = fakeDealRow({ title: 'Альфа', contactPhone: '+380671234567' })
      const api = fakeListsApi({
        deals: [
          deal,
          fakeDealRow({
            title: 'Бета',
            contactPhone: '093 555 66 77',
            primaryContactId: PAVLO.id,
          }),
        ],
        contacts: [
          fakeContactRow({ id: MENU_CONTACT.id, firstName: 'Ірина', lastName: 'Тестова' }),
        ],
      })
      api.savedColumns.deals = ['title', 'contact', 'contact.phone']
      return api
    }
    const status = async (title: string) => within(await rowOf(title)).queryByRole('status')
    async function typePhone(phone: string, title = 'Альфа') {
      fireEvent.click(await pencil(title, 'Телефон (Контакт)'))
      const input = within(await rowOf(title)).getByRole('textbox', { name: 'Телефон (Контакт)' })
      fireEvent.change(input, { target: { value: phone } })
      return input
    }
    /** Записать `phone` в ячейке: одно нажатие Enter. */
    async function savePhone(phone: string, title = 'Альфа') {
      fireEvent.keyDown(await typePhone(phone, title), { key: 'Enter' })
      await waitFor(async () =>
        expect(within(await rowOf(title)).getByRole('link', { name: phone })).toBeTruthy(),
      )
    }

    it('неполный номер: подсказка под полем, Enter сохраняет с первого раза', async () => {
      const api = withPhone()
      await renderList(api)
      const input = await typePhone('067 123')
      const hint = await within(await rowOf('Альфа')).findByRole('status')
      expect(hint.textContent).toBe('Схоже, номер неповний.')
      expect(input.getAttribute('aria-describedby')).toBe(hint.id)
      fireEvent.keyDown(input, { key: 'Enter' })
      await waitFor(async () =>
        expect(within(await rowOf('Альфа')).getByRole('link', { name: '067 123' })).toBeTruthy(),
      )
      expect(updates(api, 'updateRelated')).toHaveLength(1)
    })

    it('Enter сразу после набора: «неповний» — под записанным номером, и вместе с «уже є»; полный номер убирает', async () => {
      const api = withPhone()
      await renderList(api)
      await savePhone('067 123')
      expect((await status('Альфа'))?.textContent).toBe('Схоже, номер неповний.')
      expect(updates(api, 'updateRelated')).toHaveLength(1)

      api.phoneMatch = { contacts: [PAVLO], hasMore: false, outOfScope: null }
      await savePhone('093 555 66 7')
      const both = within(await rowOf('Альфа')).getAllByRole('status')
      expect(both.map((note) => note.textContent)).toEqual([
        'Схоже, номер неповний.',
        expect.stringMatching(/^Такий номер уже є у клієнта Павло/),
      ])

      api.phoneMatch = null
      await savePhone('050 999 88 77')
      expect(await status('Альфа')).toBeNull()
    })

    it('другому клиенту записали новый номер в соседней строке — его в сообщении больше нет', async () => {
      const api = withPhone()
      const oksana = { ...PAVLO, id: '00000000-0000-4000-9600-0000000000a2', firstName: 'Оксана' }
      api.phoneMatch = { contacts: [PAVLO, oksana], hasMore: false, outOfScope: null }
      await renderList(api)
      await savePhone('093 555 66 77')
      expect((await status('Альфа'))?.textContent).toContain('Павло')

      api.phoneMatch = null
      await savePhone('050 999 88 77', 'Бета')
      const left = (await status('Альфа'))?.textContent
      expect(left).toContain('Оксана')
      expect(left).not.toContain('Павло')

      api.phoneMatch = { contacts: [PAVLO], hasMore: false, outOfScope: null }
      await savePhone('093 555 66 78')
      expect((await status('Альфа'))?.textContent).toContain('Павло')
      api.phoneMatch = null
      await savePhone('050 999 88 76', 'Бета')
      expect(await status('Альфа')).toBeNull()
    })

    it.each([
      ['сменили основной, а этот — его второй номер', '050 999 88 77', ['0935556677']],
      ['записали тот же номер в другом виде', '+38 093 555 66 77', []],
    ])('другому клиенту %s — сообщение о нём остаётся', async (_label, phone, others) => {
      const api = withPhone()
      api.phoneMatch = { contacts: [PAVLO], hasMore: false, outOfScope: null }
      await renderList(api)
      await savePhone('093 555 66 77')
      api.phoneMatch = null
      const update = api.updateRelated.bind(api)
      api.updateRelated = async (...args) => {
        const saved = await update(...args)
        return saved && { ...saved, phones: [...saved.phones, ...others] }
      }
      await savePhone(phone, 'Бета')
      expect((await status('Альфа'))?.textContent).toContain('Павло')
    })

    it('номер другого клиента: записан, под ним — ссылка на клиента, в других строках её нет', async () => {
      const api = withPhone()
      api.phoneMatch = { contacts: [PAVLO], hasMore: false, outOfScope: null }
      await renderList(api)
      await savePhone('093 555 66 77')
      const note = (await status('Альфа')) as HTMLElement
      expect(note.textContent).toMatch(/^Такий номер уже є у клієнта Павло/)
      expect(within(note).getByRole('link').getAttribute('href')).toBe(
        `/p/alpi/contacts/${PAVLO.id}`,
      )
      expect(updates(api, 'updateRelated')).toHaveLength(1)
      expect(await status('Бета')).toBeNull()
      expect(await axeViolations(await table())).toEqual([])

      api.phoneMatch = null
      await savePhone('050 999 88 77')
      expect(await status('Альфа')).toBeNull()
    })

    it('номер клиента вне доступа: назван только менеджер, ссылки нет', async () => {
      const api = withPhone()
      api.phoneMatch = {
        contacts: [],
        hasMore: false,
        outOfScope: { managerName: 'Олена Коваль' },
      }
      await renderList(api)
      await savePhone('067 999 00 11')
      const note = (await status('Альфа')) as HTMLElement
      expect(note.textContent).toBe('Такий номер уже є у клієнта, з яким працює Олена Коваль.')
      expect(within(note).queryByRole('link')).toBeNull()
    })

    it('номер сменили в другом месте — сообщение о прежнем номере не остаётся', async () => {
      const api = withPhone()
      api.phoneMatch = { contacts: [PAVLO], hasMore: false, outOfScope: null }
      const queryClient = await renderList(api)
      await savePhone('093 555 66 77')
      expect(await status('Альфа')).not.toBeNull()

      api.rows.deals = api.rows.deals.map((deal) =>
        deal.title === 'Альфа' ? { ...deal, contactPhone: '050 999 88 77' } : deal,
      )
      await queryClient.invalidateQueries({ queryKey: projectQueryKey(PROJECT_ALPI.id, 'lists') })
      await waitFor(async () => expect(text(await rowOf('Альфа'))).toContain('050 999 88 77'))
      expect(await status('Альфа')).toBeNull()
    })

    it('у сделки сменили контакт — сообщение о прежнем контакте не остаётся', async () => {
      const api = withPhone()
      api.phoneMatch = { contacts: [PAVLO], hasMore: false, outOfScope: null }
      await renderList(api)
      await savePhone('093 555 66 77')
      expect(await status('Альфа')).not.toBeNull()

      fireEvent.click(await pencil('Альфа', 'Контакт'))
      const group = within(await rowOf('Альфа')).getByRole('group', { name: 'Контакт' })
      const search = within(group).getByRole('combobox')
      fireEvent.change(search, { target: { value: 'Тест' } })
      fireEvent.mouseDown(await screen.findByRole('option', { name: MENU_CONTACT.label }))
      fireEvent.keyDown(search, { key: 'Enter' })
      const row = await rowOf('Альфа')
      await waitFor(() =>
        expect(within(row).getByRole('link', { name: MENU_CONTACT.label })).toBeTruthy(),
      )
      // Номер у нового контакта тот же, и сообщение было бы о нём самом.
      expect(within(row).getByRole('link', { name: '093 555 66 77' })).toBeTruthy()
      expect(await status('Альфа')).toBeNull()
    })
  })

  it('таблица с карандашами и с открытым редактором — без нарушений axe', async () => {
    const { api } = setup()
    await renderList(api)
    await pencil('Альфа', 'Сума')
    expect(await axeViolations(await table())).toEqual([])
    fireEvent.click(await pencil('Альфа', 'Сума'))
    expect(await axeViolations(await table())).toEqual([])
  })
})
