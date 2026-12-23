import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { describe, expect, it } from 'vitest'
import { fakeContactsApi } from './components/contact-form/fake-contacts-api.ts'
import { ContactsApiProvider } from './components/organization-form/contacts-api-context.tsx'
import { fakeProjectsApi } from './components/project-switcher/fake-projects-api.ts'
import { fakeTasksApi } from './components/task-form/fake-tasks-api.ts'
import { TasksApiProvider } from './components/task-form/tasks-api-context.tsx'
import { createI18n, type Language } from './i18n/index.ts'
import { isOffline, serverAnswered } from './offline.ts'
import { createAppRouter } from './router.tsx'
import { fakeAuthApi } from './routes/auth/fake-auth-api.ts'
import { DealsApiError } from './routes/deals/deals-api.ts'
import { fakeDeal, fakeDealsApi } from './routes/deals/fake-deals-api.ts'
import { fakeContactRow, fakeDealRow, fakeListsApi } from './routes/deals/list/fake-lists-api.ts'
import { ListsApiError } from './routes/deals/list/lists-api.ts'
import { fakePipelinesApi } from './routes/settings/fake-pipelines-api.ts'
import { fakeFieldsApi } from './routes/settings/fields/fake-fields-api.ts'
import { RolesApiError } from './routes/settings/roles-api.ts'
import { goOffline, goOnline, mockNetwork, network, overNetwork } from './test/network.ts'

// Правка без сети в списке, на канбане, массовым действием и в настройках (тикет
// crm-pipedrive-look/83): текст один на всех и тот же, что у карточки сделки
// (deal-card-offline.test.tsx), прежнее значение на месте, сама правка потом не уходит. Ответ
// сервера с ошибкой — прежний текст. Настоящее дерево маршрутов, подставные API.

const OFFLINE = 'Немає мережі. Повторіть, коли зв’язок з’явиться.'

mockNetwork()

function setup() {
  const lists = fakeListsApi({
    deals: [fakeDealRow({ title: 'Альфа', amount: 1000, currency: 'EUR' })],
    contacts: [fakeContactRow({ firstName: 'Ірина', lastName: 'Вигадана' })],
  })
  lists.savedColumns.deals = ['title', 'stage', 'amount']
  return {
    lists,
    deals: fakeDealsApi([fakeDeal({ title: 'Альфа' })]),
    contacts: fakeContactsApi({ contacts: [] }),
    pipelines: fakePipelinesApi(),
  }
}

type Apis = ReturnType<typeof setup>

async function renderAt(path: string, apis: Apis, language: Language = 'uk') {
  const queryClient = new QueryClient()
  const router = createAppRouter({
    history: createMemoryHistory({ initialEntries: [path] }),
    auth: fakeAuthApi(),
    projects: fakeProjectsApi(),
    lists: overNetwork(apis.lists),
    deals: overNetwork(apis.deals),
    pipelines: overNetwork(apis.pipelines),
    fields: fakeFieldsApi(),
    queryClient,
  })
  render(
    <I18nextProvider i18n={createI18n(language)}>
      <QueryClientProvider client={queryClient}>
        <ContactsApiProvider api={overNetwork(apis.contacts)}>
          <TasksApiProvider api={fakeTasksApi()}>
            <RouterProvider router={router} />
          </TasksApiProvider>
        </ContactsApiProvider>
      </QueryClientProvider>
    </I18nextProvider>,
  )
  await screen.findByRole('heading', { level: 1 })
}

const alert = async () => (await screen.findByRole('alert')).textContent

const listRow = async (text: string) => {
  const table = await screen.findByRole('table', { name: /за фільтром/ })
  const row = within(table)
    .getAllByRole('row')
    .find((item) => item.textContent?.includes(text))
  if (!row) throw new Error(`нет строки «${text}»`)
  return row
}

/** Новая сумма в ячейке списка сделок. */
async function editAmount() {
  await screen.findByRole('table', { name: /за фільтром/ })
  fireEvent.click(await screen.findByRole('button', { name: 'Змінити «Сума»' }))
  const input = screen.getByRole('spinbutton', { name: 'Сума' })
  fireEvent.change(input, { target: { value: '1500' } })
  return () => fireEvent.keyDown(input, { key: 'Enter' })
}

const amount = async () => ((await listRow('Альфа')).textContent ?? '').replace(/\s/g, ' ')

const calls = (apis: Apis, method: string) =>
  apis.lists.calls.filter((call) => call.method === method)

describe('список сделок без сети (тикет crm-pipedrive-look/83)', () => {
  it('ячейка: текст о сети, прежнее значение; сеть появилась — запрос не ушёл', async () => {
    const apis = setup()
    await renderAt('/deals/list', apis)
    const save = await editAmount()
    await goOffline()
    save()
    expect(await alert()).toBe(`Не вдалося зберегти «Сума»: ${OFFLINE} Значення повернуто.`)
    expect(screen.queryByRole('spinbutton', { name: 'Сума' })).toBeNull()
    expect(await amount()).toMatch(/1 000/)
    await goOnline()
    expect(calls(apis, 'updateDeal')).toEqual([])
    expect(await amount()).toMatch(/1 000/)
  })

  it('ячейка: ответ сервера 500 и 429 — прежний текст, даже если браузер говорит «сети нет»', async () => {
    const apis = setup()
    await renderAt('/deals/list', apis)
    for (const status of [500, 429]) {
      apis.lists.failNext = new ListsApiError(status, 'ANY')
      const save = await editAmount()
      network.reported = false
      save()
      await waitFor(() => expect(screen.queryByRole('spinbutton', { name: 'Сума' })).toBeNull())
      expect(await alert()).toBe('Не вдалося зберегти «Сума»: значення повернуто.')
      network.reported = true
    }
  })

  it('ячейка списка контактов — своя правка, правило то же', async () => {
    const apis = setup()
    await renderAt('/contacts', apis)
    fireEvent.click(await screen.findByRole('button', { name: "Змінити «Ім'я»" }))
    const input = screen.getByRole('textbox', { name: 'Прізвище' })
    fireEvent.change(input, { target: { value: 'Інша' } })
    await goOffline()
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(await alert()).toBe(`Не вдалося зберегти «Ім'я»: ${OFFLINE} Значення повернуто.`)
    expect((await listRow('Вигадана')).textContent).toContain('Ірина')
  })

  it.each([
    ['без сети — текст о сети', null, OFFLINE],
    ['ответ 500 — прежний текст', new ListsApiError(500, 'INTERNAL'), 'Не вдалося запустити дію.'],
  ])('массовое действие: %s, выбор на месте', async (_name, answer, expected) => {
    const apis = setup()
    await renderAt('/deals/list', apis)
    await listRow('Альфа')
    fireEvent.click(screen.getByRole('checkbox', { name: 'Вибрати всі на сторінці' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Масова дія' }))
    const dialog = await screen.findByRole('dialog', { name: 'Масова дія' })
    if (answer) apis.lists.startBulk = () => Promise.reject(answer)
    else await goOffline()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Запустити' }))
    expect((await within(dialog).findByRole('alert')).textContent).toBe(expected)
    await goOnline()
    expect(calls(apis, 'startBulk')).toEqual([])
    expect(within(dialog).getByRole('button', { name: 'Запустити' })).toBeTruthy()
    expect(within(dialog).getByText(/1/, { selector: 'p' })).toBeTruthy()
  })
})

const column = (name: string) => screen.findByRole('region', { name: `Етап ${name}` })
const cardIn = async (name: string) =>
  within(await column(name)).findByRole('article', { name: 'Альфа' })

async function dragToContact() {
  const card = await cardIn('Новий лід')
  const target = await column('Контакт')
  fireEvent.dragStart(card)
  fireEvent.dragOver(target)
  fireEvent.drop(target)
  fireEvent.dragEnd(card)
}

async function moveByMenu() {
  const card = await cardIn('Новий лід')
  fireEvent.click(within(card).getByRole('button', { name: /Дії/ }))
  fireEvent.click(await screen.findByRole('menuitem', { name: 'На етап «Контакт»' }))
}

describe('канбан без сети (тикет crm-pipedrive-look/83)', () => {
  it.each([
    ['перетаскивание', dragToContact],
    ['меню карточки', moveByMenu],
  ])('%s: текст о сети, карточка на прежнем этапе; потом сама не уходит', async (_name, move) => {
    const apis = setup()
    await renderAt('/p/alpi/deals', apis)
    await cardIn('Новий лід')
    await goOffline()
    await move()
    expect(await alert()).toBe(OFFLINE)
    expect(await cardIn('Новий лід')).toBeTruthy()
    await goOnline()
    expect(apis.deals.calls.filter((call) => call.action === 'changeStage')).toEqual([])
    expect(await cardIn('Новий лід')).toBeTruthy()
  })

  it('ответ сервера 500 — прежний текст', async () => {
    const apis = setup()
    await renderAt('/p/alpi/deals', apis)
    await cardIn('Новий лід')
    apis.deals.failNext = new DealsApiError(500, 'INTERNAL')
    await dragToContact()
    expect(await alert()).toBe('Не вдалося зберегти. Спробуйте ще раз.')
    expect(await cardIn('Новий лід')).toBeTruthy()
  })

  it('браузер об обрыве не сообщил: общий текст, канбан с карточкой на месте, а не «не вдалося завантажити»', async () => {
    const apis = setup()
    await renderAt('/p/alpi/deals', apis)
    await cardIn('Новий лід')
    network.connected = false
    await dragToContact()
    await screen.findByText('Не вдалося зберегти. Спробуйте ще раз.')
    // Перечитывание после отказа уже закончилось.
    await new Promise((done) => setTimeout(done, 50))
    expect(await cardIn('Новий лід')).toBeTruthy()
    expect(screen.getAllByRole('alert')).toHaveLength(1)
  })
})

describe('канбан: следующая страница колонки (тикет crm-pipedrive-look/83)', () => {
  it('обрыв без ответа — ошибка в колонке, как раньше, без повторов', async () => {
    const apis = setup()
    apis.deals.pageSize = 1
    apis.deals.deals.push(fakeDeal({ title: 'Бета' }))
    let refused = 0
    const page = apis.deals.stagePage
    apis.deals.stagePage = (projectId, query) => {
      if (query.cursor === undefined) return page(projectId, query)
      refused += 1
      return Promise.reject(new TypeError('Failed to fetch'))
    }
    await renderAt('/p/alpi/deals', apis)
    const more = await within(await column('Новий лід')).findByRole('button', {
      name: 'Завантажити ще',
    })
    fireEvent.click(more)
    expect(await alert()).toMatch(/Не вдалося завантажити/)
    await new Promise((done) => setTimeout(done, 50))
    expect(refused).toBe(1)
  })
})

const LOST_REASONS_LOADED = 'Причини програшу'

async function renameGroup(value: string) {
  const input = (await screen.findAllByRole('textbox'))[0] as HTMLInputElement
  fireEvent.change(input, { target: { value } })
  fireEvent.submit(input.closest('form') as HTMLFormElement)
}

describe('настройка без сети: причины проигрыша (тикет crm-pipedrive-look/83)', () => {
  const UNKNOWN = 'Не вдалося виконати дію. Спробуйте ще раз.'

  it.each([
    ['браузер знает, что сети нет', false, OFFLINE],
    ['браузер об обрыве не сообщил', true, UNKNOWN],
  ])(
    '%s: сообщение, загруженный список и введённое на месте',
    async (_name, reported, expected) => {
      const apis = setup()
      await renderAt('/settings/lost-reasons', apis)
      const cards = (await screen.findAllByRole('article')).length
      if (reported) network.connected = false
      else await goOffline()
      await renameGroup('Без мережі')
      expect(await alert()).toBe(expected)
      await new Promise((done) => setTimeout(done, 50))
      expect(screen.getAllByRole('article')).toHaveLength(cards)
      expect(screen.getAllByRole('alert')).toHaveLength(1)
      expect(screen.getByDisplayValue('Без мережі')).toBeTruthy()
      expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(LOST_REASONS_LOADED)
    },
  )

  it('ответ сервера 500 — прежний текст; отказ списка 403 прежние данные убирает', async () => {
    const apis = setup()
    await renderAt('/settings/lost-reasons', apis)
    await screen.findAllByRole('article')
    apis.pipelines.updateGroup = () => Promise.reject(new RolesApiError(500, 'INTERNAL'))
    await renameGroup('Помилка сервера')
    expect(await alert()).toBe(UNKNOWN)
    expect(screen.getAllByRole('article').length).toBeGreaterThan(0)

    apis.pipelines.listLostReasons = () =>
      Promise.reject(new RolesApiError(403, 'PERMISSION_DENIED'))
    await renameGroup('Уже без права')
    await waitFor(() => expect(screen.queryAllByRole('article')).toEqual([]))
    expect(await alert()).not.toBe(UNKNOWN)
  })

  it('русский интерфейс', async () => {
    const apis = setup()
    await renderAt('/settings/lost-reasons', apis, 'ru')
    await screen.findAllByRole('article')
    await goOffline()
    await renameGroup('Без сети')
    expect(await alert()).toBe('Нет сети. Повторите, когда связь появится.')
  })
})

describe('правило «нет сети» (offline.ts)', () => {
  it('ответ сервера — любая ошибка с кодом ответа; без сети — только без него', () => {
    network.reported = false
    for (const status of [400, 403, 429, 500, 503]) {
      expect(serverAnswered(new ListsApiError(status, 'ANY'))).toBe(true)
      expect(isOffline(new ListsApiError(status, 'ANY'))).toBe(false)
    }
    expect(isOffline(new TypeError('Failed to fetch'))).toBe(true)
    expect(isOffline(null)).toBe(false)
  })

  it('причина запоминается: сеть появилась или пропала — показанный текст не меняется', () => {
    network.reported = false
    const lost = new TypeError('Failed to fetch')
    expect(isOffline(lost)).toBe(true)
    network.reported = true
    expect(isOffline(lost)).toBe(true)
    const unknown = new TypeError('Failed to fetch')
    expect(isOffline(unknown)).toBe(false)
    network.reported = false
    expect(isOffline(unknown)).toBe(false)
  })
})
