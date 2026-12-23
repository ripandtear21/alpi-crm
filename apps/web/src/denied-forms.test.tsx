import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { describe, expect, it } from 'vitest'
import {
  CONTACT_ID,
  fakeContactsApi,
  ORGANIZATION_ID,
} from './components/contact-form/fake-contacts-api.ts'
import { CustomFieldsApiProvider } from './components/custom-fields/custom-fields-api.tsx'
import {
  fakeCustomFieldsApi,
  fieldDef,
  fieldGroup,
} from './components/custom-fields/fake-custom-fields-api.ts'
import { DealLabelsApiProvider } from './components/deal-labels/deal-labels-api.tsx'
import { fakeDealLabelsApi } from './components/deal-labels/fake-deal-labels-api.ts'
import { ContactsApiProvider } from './components/organization-form/contacts-api-context.tsx'
import { fakeProjectsApi } from './components/project-switcher/fake-projects-api.ts'
import { fakeSearchApi } from './components/search-bar/fake-search-api.ts'
import { fakeTask, fakeTasksApi } from './components/task-form/fake-tasks-api.ts'
import { TasksApiProvider } from './components/task-form/tasks-api-context.tsx'
import { fakeTimelineApi } from './components/timeline/fake-timeline-api.ts'
import { createI18n } from './i18n/index.ts'
import { createAppRouter } from './router.tsx'
import { fakeAuthApi } from './routes/auth/fake-auth-api.ts'
import { DEAL_ID, fakeDealCardApi } from './routes/deals/$dealId/fake-deal-card-api.ts'
import { fakeDeal, fakeDealsApi } from './routes/deals/fake-deals-api.ts'
import { fakeViewSettingsApi } from './routes/deals/fake-view-settings-api.ts'
import {
  fakeContactRow,
  fakeDealRow,
  fakeListsApi,
  fakeOrganizationRow,
} from './routes/deals/list/fake-lists-api.ts'
import { ViewSettingsApiProvider } from './routes/deals/view-settings-api.ts'
import { fakePipelinesApi } from './routes/settings/fake-pipelines-api.ts'
import { fakeTasksScreenApi } from './routes/tasks/fake-tasks-screen-api.ts'
import { mockNetwork, network, overNetwork } from './test/network.ts'
import { focusTab } from './test/offline-app.tsx'

// Окно создания открыто, введено имя — и сервер отказал в доступе: сессия истекла (401) или право
// отняли (403) (тикет crm-pipedrive-look/83). Закрытое уходит с экрана, а окно с введённым ждёт:
// отправка показывает отказ, а с доступом сохраняет то же самое.

mockNetwork()

const DRAFT = 'Чернетка'
const TODAY = '2026-12-04'
/** Запросы задач после отказа повторяются через секунду: дольше ожидания по умолчанию. */
const PATIENT = { timeout: 10_000 }

function setup() {
  const tasks = fakeTasksApi()
  tasks.tasks.push(fakeTask({ subject: 'Дзвінок Альфі', startDate: TODAY, endDate: TODAY }))
  const deals = fakeDealsApi([fakeDeal({ title: 'Альфа' })])
  return {
    deals,
    tasks,
    contacts: fakeContactsApi(),
    customFields: fakeCustomFieldsApi(),
  }
}
type Apis = ReturnType<typeof setup>

async function renderAt(path: string, apis: Apis) {
  // Ответ идёт не мгновенно: пока доступ возвращается, экраны успевают показать загрузку.
  network.delay = 5
  const queryClient = new QueryClient()
  const lists = fakeListsApi({
    deals: [fakeDealRow({ title: 'Альфа' })],
    contacts: [fakeContactRow({ firstName: 'Ірина', lastName: 'Мельник' })],
    organizations: [fakeOrganizationRow({ name: 'ТОВ Вигадана' })],
  })
  lists.savedColumns.deals = ['title', 'nextTask']
  const router = createAppRouter({
    history: createMemoryHistory({ initialEntries: [path] }),
    auth: fakeAuthApi(),
    projects: fakeProjectsApi(),
    lists: overNetwork(lists),
    deals: overNetwork(apis.deals),
    dealCard: overNetwork(fakeDealCardApi()),
    contacts: overNetwork(apis.contacts),
    timeline: overNetwork(fakeTimelineApi([])),
    search: overNetwork(fakeSearchApi()),
    pipelines: overNetwork(fakePipelinesApi()),
    tasksScreen: overNetwork(fakeTasksScreenApi(apis.tasks, TODAY)),
    queryClient,
  })
  render(
    <I18nextProvider i18n={createI18n('uk')}>
      <QueryClientProvider client={queryClient}>
        <CustomFieldsApiProvider api={overNetwork(apis.customFields)}>
          <ContactsApiProvider api={overNetwork(apis.contacts)}>
            <TasksApiProvider api={overNetwork(apis.tasks)}>
              <DealLabelsApiProvider api={overNetwork(fakeDealLabelsApi())}>
                <ViewSettingsApiProvider api={overNetwork(fakeViewSettingsApi())}>
                  <RouterProvider router={router} />
                </ViewSettingsApiProvider>
              </DealLabelsApiProvider>
            </TasksApiProvider>
          </ContactsApiProvider>
        </CustomFieldsApiProvider>
      </QueryClientProvider>
    </I18nextProvider>,
  )
  await screen.findByRole('heading', { level: 1 })
}

const pressButton = async (name: string | RegExp) => {
  fireEvent.click((await screen.findAllByRole('button', { name }))[0] as HTMLElement)
}

/** Клавиша меню «+» в шапке. */
const quick = (code: string) => async () => {
  await screen.findByRole('button', { name: 'Швидке додавання' })
  fireEvent.keyDown(document.body, { code, key: code })
}

/** «+ Заплануй задачу» окна метки следующей задачи. */
const planFromBadge = async () => {
  await pressButton(/^Наступна задача:/)
  await pressButton('+ Заплануй задачу')
}

/** «+ Заплануй задачу» «Фокуса» в боковой панели сделки. */
const planFromPanel = async () => {
  const panel = await screen.findByRole('dialog', { name: 'Панель угоди' })
  fireEvent.click(await within(panel).findByRole('button', { name: '+ Заплануй задачу' }))
}

/** «Запланувати» подсказки после выигрыша сделки. */
const planAfterWin = async () => {
  await pressButton('Виграно')
  await pressButton('Запланувати')
}

const newFilter = async () => {
  await pressButton(/^Фільтр/)
  await pressButton('+ Новий фільтр')
}

const inDeals = (apis: Apis) => JSON.stringify(apis.deals.calls)
const inContacts = (apis: Apis) => JSON.stringify(apis.contacts.contacts)
const inOrganizations = (apis: Apis) => JSON.stringify(apis.contacts.organizations)
const inTasks = (apis: Apis) => JSON.stringify(apis.tasks.calls.create)

interface Window {
  name: string
  path: string
  open: () => Promise<void>
  title: string
  /** Поле, куда человек пишет. */
  field: string
  /** Кнопка отправки и где искать сохранённое; без неё форме для отправки нужно больше имени. */
  submit?: string
  saved?: (apis: Apis) => string
  /** Что на экране за окном должно исчезнуть после отказа. */
  closed?: string
}

const REPORTS = '/p/alpi/reports'
const DEAL = { title: 'Нова угода', field: "Ім'я", submit: 'Створити угоду', saved: inDeals }
const CONTACT = { title: 'Новий контакт', field: "Ім'я", submit: 'Зберегти', saved: inContacts }
const TASK = { title: 'Нова задача', field: 'Тема', submit: 'Зберегти', saved: inTasks }
const ORGANIZATION = {
  title: 'Нова організація',
  field: 'Назва *',
  submit: 'Зберегти',
  saved: inOrganizations,
}
const FILTER = { title: 'Новий фільтр', field: 'Назва фільтра' }

const WINDOWS: Window[] = [
  { name: '«+» угода', path: REPORTS, open: quick('KeyD'), ...DEAL },
  { name: '«+» задача', path: REPORTS, open: quick('KeyA'), ...TASK },
  { name: '«+» контакт', path: REPORTS, open: quick('KeyP'), ...CONTACT },
  { name: '«+» організація', path: REPORTS, open: quick('KeyO'), ...ORGANIZATION },
  {
    name: '«+» нотатка',
    path: REPORTS,
    open: quick('KeyN'),
    title: 'Нова нотатка',
    field: 'Пошук запису',
  },
  {
    name: 'список сделок «+ Угода»',
    path: '/p/alpi/deals/list',
    open: () => pressButton('+ Угода'),
    closed: 'Альфа',
    ...DEAL,
  },
  {
    name: 'список сделок «+ Заплануй задачу»',
    path: '/p/alpi/deals/list',
    open: planFromBadge,
    closed: 'Альфа',
    ...TASK,
  },
  {
    name: 'список сделок «+ Новий фільтр»',
    path: '/p/alpi/deals/list',
    open: newFilter,
    closed: 'Альфа',
    ...FILTER,
  },
  {
    name: 'контакты «+ Людина»',
    path: '/p/alpi/contacts',
    open: () => pressButton('+ Людина'),
    closed: 'Мельник',
    ...CONTACT,
  },
  {
    name: 'организации «+ Організація»',
    path: '/p/alpi/organizations',
    open: () => pressButton('+ Організація'),
    closed: 'ТОВ Вигадана',
    ...ORGANIZATION,
  },
  {
    name: 'задачи «+ Задача»',
    path: '/p/alpi/tasks',
    open: () => pressButton('Нова задача'),
    ...TASK,
  },
  {
    name: 'канбан «+ Угода»',
    path: '/p/alpi/deals',
    open: () => pressButton('+ Угода'),
    closed: 'Альфа',
    ...DEAL,
  },
  {
    name: 'канбан «+ Заплануй задачу»',
    path: '/p/alpi/deals',
    open: planFromBadge,
    closed: 'Альфа',
    ...TASK,
  },
  {
    name: 'канбан «+ Новий фільтр»',
    path: '/p/alpi/deals',
    open: newFilter,
    closed: 'Альфа',
    ...FILTER,
  },
  {
    name: 'карточка контакта «+ Угода»',
    path: `/p/alpi/contacts/${CONTACT_ID}`,
    open: () => pressButton('+ Угода'),
    closed: 'Мельник',
    ...DEAL,
    field: 'Назва',
  },
  {
    name: 'карточка контакта «+ Заплануй задачу»',
    path: `/p/alpi/contacts/${CONTACT_ID}`,
    open: () => pressButton('+ Заплануй задачу'),
    closed: 'Мельник',
    ...TASK,
  },
  {
    name: 'карточка организации «+ Новий контакт»',
    path: `/p/alpi/organizations/${ORGANIZATION_ID}`,
    open: () => pressButton('+ Новий контакт'),
    closed: 'ТОВ Вигадана',
    ...CONTACT,
  },
  {
    name: 'карточка организации «+ Заплануй задачу»',
    path: `/p/alpi/organizations/${ORGANIZATION_ID}`,
    open: () => pressButton('+ Заплануй задачу'),
    closed: 'ТОВ Вигадана',
    ...TASK,
  },
  {
    name: 'карточка сделки «+ Заплануй задачу»',
    path: `/p/alpi/deals/${DEAL_ID}`,
    open: () => pressButton('+ Заплануй задачу'),
    closed: 'Мельник',
    ...TASK,
  },
  {
    name: 'карточка сделки «Запланувати» после выигрыша',
    path: `/p/alpi/deals/${DEAL_ID}`,
    open: planAfterWin,
    closed: 'Мельник',
    ...TASK,
  },
  {
    name: 'панель сделки на канбане «+ Заплануй задачу»',
    path: `/p/alpi/deals?deal=${DEAL_ID}`,
    open: planFromPanel,
    closed: 'Мельник',
    ...TASK,
  },
]

/** Текст страницы без открытых окон. */
function behind(): string {
  const page = document.body.cloneNode(true) as HTMLElement
  for (const dialog of page.querySelectorAll('dialog')) dialog.remove()
  return page.textContent ?? ''
}

/** Открыть окно и найти поле; имя клиента новой сделки — за «Новий контакт». */
async function openWindow({ open, title, field }: Window) {
  await open()
  const dialog = await screen.findByRole('dialog', { name: title })
  if (title === DEAL.title && field === DEAL.field) {
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Новий контакт' }))
  }
  const input = (await within(dialog).findByLabelText(field)) as HTMLInputElement
  // Пока поля нового контакта грузятся, форма сделки пропускает «Зберегти»: ждём все ответы.
  await waitFor(() => expect(network.open).toBe(0), PATIENT)
  return { dialog, input }
}

describe.each(WINDOWS)('$name', (window) => {
  it.each([401, 403])('%i: введённое на месте, с доступом сохраняется', async (status) => {
    const apis = setup()
    await renderAt(window.path, apis)
    if (window.closed) await waitFor(() => expect(behind()).toContain(window.closed))
    const { dialog, input } = await openWindow(window)
    fireEvent.change(input, { target: { value: DRAFT } })

    network.refused = status
    await focusTab()
    await focusTab()
    expect(input.isConnected).toBe(true)
    expect(input.value).toBe(DRAFT)
    if (window.closed) await waitFor(() => expect(behind()).not.toContain(window.closed), PATIENT)

    const submit = () =>
      fireEvent.click(within(dialog).getByRole('button', { name: window.submit ?? '' }))
    if (window.submit) {
      submit()
      expect(await within(dialog).findByRole('alert')).toBeTruthy()
      expect(input.isConnected).toBe(true)
      expect(input.value).toBe(DRAFT)
      expect(window.saved?.(apis)).not.toContain(DRAFT)
    }

    network.refused = null
    await focusTab()
    await focusTab()
    expect(input.isConnected).toBe(true)
    expect(input.value).toBe(DRAFT)
    if (window.closed) await waitFor(() => expect(behind()).toContain(window.closed), PATIENT)
    if (window.submit) {
      submit()
      await waitFor(() => expect(dialog.isConnected).toBe(false), PATIENT)
      expect(window.saved?.(apis)).toContain(DRAFT)
    }
  })
})

/** Обязательное поле, которое человек заполняет в окне создания. */
const CITY = { code: 'city', nameUk: 'Місто', required: { mode: 'always' as const } }

it.each([
  { entity: 'contact' as const, open: quick('KeyP'), ...CONTACT },
  { entity: 'organization' as const, open: quick('KeyO'), ...ORGANIZATION },
])('обязательное поле окна «$title» остаётся с введённым', async ({ entity, open, ...form }) => {
  const apis = setup()
  const group = fieldGroup({ entity })
  apis.customFields.groupList.push(group)
  apis.customFields.fieldList.push(fieldDef({ ...CITY, entity, groupId: group.id }))
  await renderAt(REPORTS, apis)
  const { dialog, input } = await openWindow({ name: '', path: REPORTS, open, ...form })
  fireEvent.change(input, { target: { value: DRAFT } })
  const city = (await within(dialog).findByLabelText(/^Місто/)) as HTMLInputElement
  fireEvent.change(city, { target: { value: 'Вигадане' } })
  network.refused = 401
  await focusTab()
  await focusTab()
  expect(city.isConnected).toBe(true)
  expect(city.value).toBe('Вигадане')
})

it('обязательное поле окна «Нова угода» остаётся с введённым', async () => {
  const apis = setup()
  apis.deals.customFields.push(fieldDef({ ...CITY, groupId: 'group-1' }))
  await renderAt(REPORTS, apis)
  const { dialog } = await openWindow({ name: '', path: REPORTS, open: quick('KeyD'), ...DEAL })
  const city = (await within(dialog).findByLabelText(/^Місто/)) as HTMLInputElement
  fireEvent.change(city, { target: { value: 'Вигадане' } })
  network.refused = 401
  await focusTab()
  await focusTab()
  expect(city.isConnected).toBe(true)
  expect(city.value).toBe('Вигадане')
})

it('окно закрыли без доступа — кнопки «+» нет, пока доступ не вернулся', async () => {
  await renderAt(REPORTS, setup())
  const { dialog } = await openWindow({ name: '', path: REPORTS, open: quick('KeyP'), ...CONTACT })
  network.refused = 403
  await focusTab()
  fireEvent.click(within(dialog).getByRole('button', { name: 'Скасувати' }))
  await waitFor(() => expect(dialog.isConnected).toBe(false))
  await waitFor(
    () => expect(screen.queryByRole('button', { name: 'Швидке додавання' })).toBeNull(),
    PATIENT,
  )
  fireEvent.keyDown(document.body, { code: 'KeyP', key: 'p' })
  expect(screen.queryByRole('dialog')).toBeNull()

  network.refused = null
  await focusTab()
  expect(await screen.findByRole('button', { name: 'Швидке додавання' })).toBeTruthy()
})
