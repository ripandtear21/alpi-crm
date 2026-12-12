import type { FieldDefinitionSummary } from '@alpi/shared'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { afterEach, describe, expect, it } from 'vitest'
import { fakeFilter } from '../../../components/filter-menu/fake-filter-menu-api.ts'
import { fakeProjectsApi } from '../../../components/project-switcher/fake-projects-api.ts'
import { createI18n } from '../../../i18n/index.ts'
import { createAppRouter } from '../../../router.tsx'
import { fakeAuthApi } from '../../auth/fake-auth-api.ts'
import { fakeDealsApi } from '../fake-deals-api.ts'
import {
  type FakeListsApi,
  fakeDealRow,
  fakeListsApi,
  LIST_ME,
  LIST_PIPELINE,
} from './fake-lists-api.ts'

// Столбцы, сохранённые с фильтром, в списке сделок (тикет crm-filters/23) в настоящем дереве
// маршрутов: выбор фильтра со столбцами ставит их вместо текущих и запоминает на сервере (тикет
// crm-pipedrive-look/14), колонки фильтра главнее сохранённых там;
// фильтр без столбцов столбцы не меняет; столбец удалённого поля пропускается; «Зберегти» с
// галочкой отправляет текущие столбцы; «Попередній перегляд» не меняет список. Имена
// вымышленные.

const SCORE = '00000000-0000-4000-9750-000000000001'
/** Поле, которого больше нет (удалено или скрыто от роли): в `fields` его нет. */
const GONE = '00000000-0000-4000-9750-000000000002'
/** Вторая воронка — только у сделок, в списке воронок её нет. */
const OTHER_PIPELINE = '00000000-0000-4000-9400-000000000002'

const score = {
  id: SCORE,
  entity: 'deal',
  groupId: '00000000-0000-4000-9750-000000009999',
  code: 'score',
  type: 'number',
  nameUk: 'Бал',
  nameRu: null,
  position: 1,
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
} as FieldDefinitionSummary

async function renderAt(path: string, api: FakeListsApi) {
  const queryClient = new QueryClient()
  const router = createAppRouter({
    history: createMemoryHistory({ initialEntries: [path] }),
    auth: fakeAuthApi(),
    projects: fakeProjectsApi(),
    lists: api,
    deals: fakeDealsApi(),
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
}

const table = () => screen.findByRole('table', { name: /за фільтром/ })

/** Подписи столбцов таблицы по порядку (без столбца выбора строк). */
async function headers(): Promise<string[]> {
  return within(await table())
    .getAllByRole('columnheader')
    .filter((th) => !th.classList.contains('list-table__check'))
    .map((th) => (th.textContent ?? '').replace(/[↑↓↕]/g, '').trim())
}

/** Выбрать сохранённый фильтр на вкладке «Фільтри» меню. */
async function choose(name: string) {
  fireEvent.click(await screen.findByRole('button', { name: /^Фільтр: / }))
  const popup = await screen.findByRole('dialog', { name: 'Фільтр' })
  fireEvent.click(within(popup).getByRole('tab', { name: 'Фільтри' }))
  fireEvent.click(await within(popup).findByRole('menuitemradio', { name }))
  await screen.findByRole('button', { name: `Фільтр: ${name}` })
}

function setup() {
  const api = fakeListsApi({
    deals: [
      fakeDealRow({ title: 'Альфа', amount: 100, custom: { score: 5 } }),
      fakeDealRow({ title: 'Бета', amount: 200, custom: { score: 7 } }),
    ],
  })
  api.customFields = [score]
  const withColumns = fakeFilter({
    name: 'Зі стовпцями',
    conditions: { and: [] },
    columns: ['amount', `custom.${GONE}`, 'title', `custom.${SCORE}`],
  })
  const without = fakeFilter({ name: 'Без стовпців', conditions: { and: [] } })
  api.menu.saved.push(withColumns, without)
  return api
}

afterEach(() => {
  window.localStorage.clear()
})

describe('столбцы фильтра в списке сделок', () => {
  it('выбор фильтра со столбцами ставит их по порядку, столбец удалённого поля пропущен', async () => {
    const api = setup()
    await renderAt('/deals/list', api)
    await waitFor(async () =>
      expect(await headers()).toEqual([
        'Назва',
        'Етап',
        'Статус',
        'Сума',
        'Відповідальний',
        'Контакт',
        'Створено',
      ]),
    )
    await choose('Зі стовпцями')
    await waitFor(async () => expect(await headers()).toEqual(['Сума', 'Назва', 'Бал']))
    // Как ручной выбор — в настройке вида пользователя на сервере (тикет crm-pipedrive-look/14),
    // без столбца удалённого поля: сервер такой ключ не примет.
    await waitFor(() =>
      expect(api.savedColumns.deals).toEqual(['amount', 'title', `custom.${SCORE}`]),
    )
    expect(window.localStorage.getItem(`alpi.list.columns.${LIST_ME.id}.deals`)).toBeNull()
  })

  it('колонки фильтра главнее настройки на сервере (тикет crm-pipedrive-look/14)', async () => {
    const api = setup()
    api.savedColumns = { deals: ['stage', 'title'] }
    await renderAt('/deals/list', api)
    await waitFor(async () => expect(await headers()).toEqual(['Етап', 'Назва']))
    await choose('Зі стовпцями')
    await waitFor(async () => expect(await headers()).toEqual(['Сума', 'Назва', 'Бал']))
    // Фильтр без столбцов — столбцы остаются фильтра; на сервере — они же.
    await choose('Без стовпців')
    await waitFor(async () => expect(await headers()).toEqual(['Сума', 'Назва', 'Бал']))
    expect(api.savedColumns.deals).toEqual(['amount', 'title', `custom.${SCORE}`])
  })

  it('сменить столбцы и выбрать фильтр без столбцов — столбцы не меняются; вернуться — столбцы фильтра', async () => {
    await renderAt('/deals/list', setup())
    await choose('Зі стовпцями')
    await waitFor(async () => expect(await headers()).toEqual(['Сума', 'Назва', 'Бал']))

    fireEvent.click(screen.getByRole('button', { name: 'Налаштування стовпців' }))
    const dialog = await screen.findByRole('dialog', { name: 'Налаштування стовпців' })
    fireEvent.click(within(dialog).getByRole('checkbox', { name: 'Сума' }))
    // Отмеченная в панели колонка встаёт в конец видимых (тикет crm-pipedrive-look/15).
    fireEvent.click(within(dialog).getByRole('checkbox', { name: 'Етап' }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }))
    await waitFor(async () => expect(await headers()).toEqual(['Назва', 'Бал', 'Етап']))

    await choose('Без стовпців')
    await waitFor(async () => expect(await headers()).toEqual(['Назва', 'Бал', 'Етап']))

    await choose('Зі стовпцями')
    await waitFor(async () => expect(await headers()).toEqual(['Сума', 'Назва', 'Бал']))
  })

  it('«Зберегти» с галочкой отправляет текущие столбцы списка', async () => {
    const api = setup()
    await renderAt('/deals/list', api)
    await waitFor(async () => expect(await headers()).toHaveLength(7))
    fireEvent.click(screen.getByRole('button', { name: /^Фільтр: / }))
    fireEvent.click(await screen.findByRole('button', { name: '+ Новий фільтр' }))
    // Имя и галочка — в самом окне редактора (тикет crm-pipedrive-look/65).
    const panel = await screen.findByRole('dialog', { name: 'Новий фільтр' })
    fireEvent.change(within(panel).getByLabelText('Назва фільтра'), {
      target: { value: 'Мій набір' },
    })
    fireEvent.click(
      within(panel).getByRole('checkbox', { name: 'Зберегти вибрані стовпці з фільтром' }),
    )
    fireEvent.click(within(panel).getByRole('button', { name: 'Зберегти' }))
    await waitFor(() =>
      expect(api.menu.calls.find((call) => call.method === 'POST')?.body).toMatchObject({
        name: 'Мій набір',
        columns: ['title', 'stage', 'status', 'amount', 'owner', 'contact', 'createdAt'],
      }),
    )
  })

  it('«Зберегти як новий» в окне создаёт второй фильтр, исходный не меняется (тикет crm-pipedrive-look/65)', async () => {
    const api = setup()
    await renderAt('/deals/list', api)
    await waitFor(async () => expect(await headers()).toHaveLength(7))
    fireEvent.click(screen.getByRole('button', { name: /^Фільтр: / }))
    const popup = await screen.findByRole('dialog', { name: 'Фільтр' })
    fireEvent.click(within(popup).getByRole('tab', { name: 'Фільтри' }))
    fireEvent.click(await within(popup).findByRole('menuitem', { name: 'Змінити «Без стовпців»' }))
    const panel = await screen.findByRole('dialog', {
      name: 'Редагувати фільтр «Без стовпців»',
    })
    fireEvent.change(within(panel).getByLabelText('Назва фільтра'), {
      target: { value: 'Копія без стовпців' },
    })
    fireEvent.click(
      within(panel).getByRole('checkbox', { name: 'Зберегти вибрані стовпці з фільтром' }),
    )
    fireEvent.click(within(panel).getByRole('button', { name: 'Зберегти як новий' }))
    await screen.findByRole('button', { name: 'Фільтр: Копія без стовпців' })
    const changes = api.menu.calls.filter((call) => call.method !== 'GET')
    expect(changes.map((call) => call.method)).toEqual(['POST'])
    expect(changes[0]?.body).toMatchObject({
      name: 'Копія без стовпців',
      columns: ['title', 'stage', 'status', 'amount', 'owner', 'contact', 'createdAt'],
    })
    expect(api.menu.saved.filter((filter) => filter.name === 'Без стовпців')).toHaveLength(1)
  })

  it('«Попередній перегляд» показывает записи и число, список и выбор меню не меняются', async () => {
    const api = setup()
    await renderAt('/deals/list', api)
    await waitFor(async () =>
      expect(
        within(await table())
          .getAllByRole('row')
          .slice(1),
      ).toHaveLength(2),
    )
    fireEvent.click(screen.getByRole('button', { name: /^Фільтр: / }))
    fireEvent.click(await screen.findByRole('button', { name: '+ Новий фільтр' }))
    const panel = await screen.findByRole('dialog', { name: 'Новий фільтр' })
    fireEvent.click(
      within(panel).getAllByRole('button', { name: 'Додати умову' })[0] as HTMLElement,
    )
    fireEvent.change(within(panel).getByLabelText('Поле'), { target: { value: 'title' } })
    fireEvent.change(within(panel).getByLabelText('Умова'), { target: { value: 'contains' } })
    fireEvent.change(within(panel).getByLabelText('Значення'), { target: { value: 'Бет' } })
    fireEvent.click(within(panel).getByRole('button', { name: 'Попередній перегляд' }))

    const region = await within(panel).findByRole('region', { name: 'Попередній перегляд' })
    expect(await within(region).findByText('1 угода')).toBeTruthy()
    expect(within(region).getByText('Бета')).toBeTruthy()
    expect(within(region).queryByText('Альфа')).toBeNull()
    // Список за редактором — прежний: обе сделки, выбор меню «Усі угоди».
    expect(
      within(await table())
        .getAllByRole('row')
        .slice(1),
    ).toHaveLength(2)
    expect(screen.getByRole('button', { name: 'Фільтр: Усі угоди' })).toBeTruthy()
    expect(api.menu.calls.filter((call) => call.method !== 'GET')).toEqual([])
    // Запрос перегляда — тот же список с `filter` и `limit=10`, без filter_id.
    expect(
      api.calls.find(
        (call) => call.method === 'page' && (call.value as { limit?: number }).limit === 10,
      )?.value,
    ).toMatchObject({
      filter: { and: [{ field: 'title' }] },
      limit: 10,
    })
  })
})

describe('«Попередній перегляд» и воронка списка (тикет crm-filters/36)', () => {
  /**
   * Сделки в двух воронках: в ALPI «Альфа» (2000), «Альпа» (500) и «Бета» (3000), во второй —
   * «Альта» (5000).
   */
  function twoPipelines() {
    const api = fakeListsApi({
      deals: [
        fakeDealRow({ title: 'Альфа', pipelineId: LIST_PIPELINE, amount: 2000 }),
        fakeDealRow({ title: 'Альпа', pipelineId: LIST_PIPELINE, amount: 500 }),
        fakeDealRow({ title: 'Бета', pipelineId: LIST_PIPELINE, amount: 3000 }),
        fakeDealRow({ title: 'Альта', pipelineId: OTHER_PIPELINE, amount: 5000 }),
      ],
    })
    // Подставной счётчик в `calls` не пишется — записываем его запросы здесь.
    const count = api.count
    api.count = (projectId, entity, scope) => {
      api.calls.push({ method: 'count', entity, value: scope })
      return count(projectId, entity, scope)
    }
    return api
  }

  /** Новый фильтр «Назва містить Аль» в редакторе и «Попередній перегляд»; панель редактора. */
  async function previewAl(): Promise<HTMLElement> {
    fireEvent.click(screen.getByRole('button', { name: /^Фільтр: / }))
    fireEvent.click(await screen.findByRole('button', { name: '+ Новий фільтр' }))
    const panel = await screen.findByRole('dialog', { name: 'Новий фільтр' })
    fireEvent.click(
      within(panel).getAllByRole('button', { name: 'Додати умову' })[0] as HTMLElement,
    )
    fireEvent.change(within(panel).getByLabelText('Поле'), { target: { value: 'title' } })
    fireEvent.change(within(panel).getByLabelText('Умова'), { target: { value: 'contains' } })
    fireEvent.change(within(panel).getByLabelText('Значення'), { target: { value: 'Аль' } })
    fireEvent.click(within(panel).getByRole('button', { name: 'Попередній перегляд' }))
    return panel
  }

  const previewCalls = (api: FakeListsApi) =>
    api.calls.filter(
      (call) =>
        call.method === 'count' ||
        (call.method === 'page' && (call.value as { limit?: number }).limit === 10),
    )

  const rows = async () =>
    within(await table())
      .getAllByRole('row')
      .slice(1)

  it('воронка и быстрое условие — страница и счётчик с ними; число как в списке после сохранения', async () => {
    const api = twoPipelines()
    const big = { field: 'amount', op: 'gt', value: 1000 }
    await renderAt(
      `/deals/list?pipeline=${LIST_PIPELINE}&q=${encodeURIComponent(JSON.stringify([big]))}`,
      api,
    )
    // Список: ALPI и «Сума > 1000» — «Альфа» и «Бета».
    await waitFor(async () => expect(await rows()).toHaveLength(2), { timeout: 10_000 })
    const before = api.calls.length
    const panel = await previewAl()

    const region = await within(panel).findByRole('region', { name: 'Попередній перегляд' })
    expect(await within(region).findByText('1 угода')).toBeTruthy()
    expect(within(region).getByText('Альфа')).toBeTruthy()
    expect(within(region).queryByText('Альта')).toBeNull()
    expect(within(region).queryByText('Альпа')).toBeNull()
    const calls = previewCalls({ ...api, calls: api.calls.slice(before) })
    expect(calls.map((call) => call.method).sort()).toEqual(['count', 'page'])
    for (const call of calls) {
      expect((call.value as { filter: unknown }).filter).toEqual({
        and: [
          { field: 'pipeline', op: 'eq', value: LIST_PIPELINE },
          { field: 'title', op: 'contains', value: 'Аль' },
          big,
        ],
      })
    }

    // Сохранённый фильтр становится выбором меню; воронка и быстрое условие остаются в выдаче —
    // в списке столько же строк, сколько в предпросмотре.
    fireEvent.change(within(panel).getByLabelText('Назва фільтра'), { target: { value: 'Аль' } })
    fireEvent.click(within(panel).getByRole('button', { name: 'Зберегти' }))
    await screen.findByRole('button', { name: 'Фільтр: Аль' })
    await waitFor(async () => expect(await rows()).toHaveLength(1), { timeout: 10_000 })
    expect(within(await table()).getByText('Альфа')).toBeTruthy()
  })

  it('«Усі воронки» — условия редактора без условия воронки, как раньше', async () => {
    const api = twoPipelines()
    await renderAt('/deals/list', api)
    await waitFor(async () => expect(await rows()).toHaveLength(4), { timeout: 10_000 })
    const before = api.calls.length
    const panel = await previewAl()

    const region = await within(panel).findByRole('region', { name: 'Попередній перегляд' })
    expect(await within(region).findByText('3 угоди')).toBeTruthy()
    const calls = previewCalls({ ...api, calls: api.calls.slice(before) })
    expect(calls.map((call) => call.method).sort()).toEqual(['count', 'page'])
    for (const call of calls) {
      expect((call.value as { filter: unknown }).filter).toEqual({
        and: [{ field: 'title', op: 'contains', value: 'Аль' }],
      })
    }
  })
})
