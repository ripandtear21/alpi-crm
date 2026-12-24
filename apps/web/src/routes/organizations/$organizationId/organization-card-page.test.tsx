import type { MemberSummary } from '@alpi/shared'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  CONTACT_ID,
  type FakeContactsApi,
  fakeContactsApi,
  ORGANIZATION_ID,
  OTHER_CONTACT_ID,
  sampleContact,
  sampleDeal,
} from '../../../components/contact-form/fake-contacts-api.ts'
import { FILLED_ONLY_KEY } from '../../../components/custom-fields/custom-field-groups.tsx'
import { CustomFieldsApiProvider } from '../../../components/custom-fields/custom-fields-api.tsx'
import {
  type FakeCustomFieldsApi,
  fakeCustomFieldsApi,
  fieldDef,
  fieldGroup,
} from '../../../components/custom-fields/fake-custom-fields-api.ts'
import { axeViolations } from '../../../components/filter-menu/axe.ts'
import { fakeProjectsApi } from '../../../components/project-switcher/fake-projects-api.ts'
import {
  type FakeTasksApi,
  fakeTask,
  fakeTasksApi,
} from '../../../components/task-form/fake-tasks-api.ts'
import { TasksApiProvider } from '../../../components/task-form/tasks-api-context.tsx'
import {
  type FakeTimelineApi,
  fakeTimelineApi,
} from '../../../components/timeline/fake-timeline-api.ts'
import { createI18n } from '../../../i18n/index.ts'
import { createAppRouter } from '../../../router.tsx'
import { typeFast } from '../../../test/typing.ts'
import { fakeAuthApi } from '../../auth/fake-auth-api.ts'
import { accessOf } from '../../deals/$dealId/fake-deal-card-api.ts'
import { fakeDealsApi } from '../../deals/fake-deals-api.ts'

// Карточка организации (тикет crm-deals/14) в настоящем дереве маршрутов: вошедший
// пользователь user-1, подставные API контактов и ленты. Имена вымышленные.

async function renderCard({
  api = fakeContactsApi(),
  organizationId = ORGANIZATION_ID,
  fields = fakeCustomFieldsApi(),
  timeline = fakeTimelineApi(),
  tasks = fakeTasksApi(),
}: {
  api?: FakeContactsApi
  organizationId?: string
  /** Пользовательские поля (тикет crm-fields/06); по умолчанию — ни одного. */
  fields?: FakeCustomFieldsApi
  /** Лента и «Фокус» (тикет crm-tasks/06); по умолчанию — пустые. */
  timeline?: FakeTimelineApi
  /** Задачи (тикет crm-tasks/06): клиент задач «Фокуса» и окна задачи. */
  tasks?: FakeTasksApi
} = {}) {
  const queryClient = new QueryClient()
  const router = createAppRouter({
    history: createMemoryHistory({ initialEntries: [`/p/alpi/organizations/${organizationId}`] }),
    auth: fakeAuthApi(),
    projects: fakeProjectsApi(),
    deals: fakeDealsApi(),
    contacts: api,
    timeline,
    queryClient,
  })
  render(
    <I18nextProvider i18n={createI18n('uk')}>
      <QueryClientProvider client={queryClient}>
        <CustomFieldsApiProvider api={fields}>
          <TasksApiProvider api={tasks}>
            <RouterProvider router={router} />
          </TasksApiProvider>
        </CustomFieldsApiProvider>
      </QueryClientProvider>
    </I18nextProvider>,
  )
  await screen.findByRole('heading', { level: 1 })
  return { api, router }
}

const details = () => screen.getByRole('complementary', { name: 'Дані організації' })

describe('карточка организации: поля и права', () => {
  it('с правом «організації: змінювати» поля меняются и сохраняются', async () => {
    const { api } = await renderCard()
    const form = within(details()).getByRole('form', { name: 'Організація' })
    fireEvent.change(within(form).getByLabelText('Адреса'), {
      target: { value: 'Київ, вул. Вигадана, 1' },
    })
    fireEvent.click(within(form).getByRole('button', { name: 'Зберегти' }))
    await waitFor(() => expect(api.calls).toEqual([`updateOrganization:${ORGANIZATION_ID}`]))
    expect(api.organizations[0]?.address).toBe('Київ, вул. Вигадана, 1')
  })

  it('без права «організації: змінювати» поля только для чтения', async () => {
    const api = fakeContactsApi({ access: accessOf('manager') })
    api.me.permissions.actions.organizations = ['view']
    api.organizations[0] = {
      ...api.organizations[0],
      id: ORGANIZATION_ID,
      name: 'ТОВ Вигадана',
      address: 'Львів',
      website: null,
    }
    await renderCard({ api })
    expect(within(details()).queryByRole('form')).toBeNull()
    expect(within(details()).queryByRole('textbox')).toBeNull()
    expect(within(details()).getByText('Львів')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Видалити' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Інші дії з організацією' })).toBeNull()
  })

  it('организация удалённая или несуществующая — «Немає доступу»', async () => {
    await renderCard({ organizationId: '00000000-0000-4000-9400-0000000000ff' })
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Немає доступу')
  })
})

describe('карточка организации: контакты и сделки', () => {
  function withContacts() {
    return fakeContactsApi({
      contacts: [
        sampleContact({ phones: ['+380671234567'] }),
        sampleContact({
          id: OTHER_CONTACT_ID,
          firstName: 'Петро',
          lastName: 'Коваль',
          organizationId: null,
        }),
      ],
      deals: [sampleDeal({ title: 'Ірина — курс' })],
    })
  }

  it('контакты организации со ссылкой и телефоном; сделки организации', async () => {
    await renderCard({ api: withContacts() })
    const contacts = await screen.findByRole('list', { name: 'Контакти' })
    const link = within(contacts).getByRole('link', { name: 'Ірина Мельник' })
    expect(link.getAttribute('href')).toBe(`/p/alpi/contacts/${CONTACT_ID}`)
    // Номер не переносится посередине строки (тикет crm-build/19).
    expect(within(contacts).getByText('+380 67 123 4567').className).toBe('whitespace-nowrap')
    const deals = await screen.findByRole('list', { name: 'Угоди' })
    expect(within(deals).getByRole('link', { name: 'Ірина — курс' })).toBeTruthy()
  })

  it('сделка организации без контакта (тикет crm-deals/21) — в списке, ссылкой на саму сделку', async () => {
    const api = fakeContactsApi({
      deals: [sampleDeal({ title: 'Студія — без людини', primaryContactId: null })],
    })
    api.dealOrganizations = { [api.deals[0]?.id ?? '']: ORGANIZATION_ID }
    await renderCard({ api })
    const deals = await screen.findByRole('list', { name: 'Угоди' })
    expect(within(deals).getByRole('link', { name: 'Студія — без людини' })).toBeTruthy()
    expect(deals.textContent).not.toContain('null')
  })

  it('подсказка с телефоном в поиске контакта — номер без переноса', async () => {
    const api = fakeContactsApi({
      contacts: [sampleContact({ organizationId: null, phones: ['+380671234567'] })],
    })
    await renderCard({ api })
    const search = await screen.findByRole('combobox', { name: 'Додати існуючий контакт' })
    fireEvent.change(search, { target: { value: 'Ірина' } })
    const option = await screen.findByRole('option', { name: /Ірина Мельник/ })
    expect(option.querySelector('.whitespace-nowrap')?.textContent).toBe('+380 67 123 4567')
  })

  it('поиск контакта: один запрос на набор; «не найдено» — только после ответа', async () => {
    const { api } = await renderCard({ api: withContacts() })
    const search = vi.spyOn(api, 'searchContacts')
    const field = await screen.findByRole('combobox', { name: 'Додати існуючий контакт' })
    typeFast(field, 'Немає такого')
    expect(screen.queryByText('Нічого не знайдено')).toBeNull()
    expect(await screen.findByText('Нічого не знайдено')).toBeTruthy()
    expect(search.mock.calls.map(([, text]) => text)).toEqual(['Немає такого'])
  })

  it('убрать контакт из организации и добавить существующий', async () => {
    const { api } = await renderCard({ api: withContacts() })
    await screen.findByRole('list', { name: 'Контакти' })
    fireEvent.click(screen.getByRole('button', { name: 'Прибрати Ірина Мельник з організації' }))
    await waitFor(() => expect(api.contacts[0]?.organizationId).toBeNull())
    expect(await screen.findByText('Контактів немає.')).toBeTruthy()

    const search = screen.getByRole('combobox', { name: 'Додати існуючий контакт' })
    fireEvent.change(search, { target: { value: 'Петро' } })
    fireEvent.mouseDown(await screen.findByRole('option', { name: /Петро Коваль/ }))
    await waitFor(() => expect(api.contacts[1]?.organizationId).toBe(ORGANIZATION_ID))
    expect(await screen.findByRole('link', { name: 'Петро Коваль' })).toBeTruthy()
  })

  it('новый контакт из карточки: номер клиента вне доступа — только имя менеджера; создаётся в организации', async () => {
    const { api } = await renderCard()
    api.foreignPhones['+380679990011'] = 'Олена Коваль'
    fireEvent.click(screen.getByRole('button', { name: '+ Новий контакт' }))
    const form = await screen.findByRole('form', { name: 'Новий контакт' })
    const dialog = screen.getByRole('dialog', { name: 'Новий контакт' })
    fireEvent.change(within(form).getByLabelText("Ім'я"), { target: { value: 'Марта' } })
    fireEvent.change(within(form).getByLabelText('Телефон (основний)'), {
      target: { value: '067 999 00 11' },
    })
    expect(
      await within(form).findByText('Такий номер уже є у клієнта, з яким працює Олена Коваль.'),
    ).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }))
    await waitFor(() => expect(api.calls).toEqual(['createContact']))
    expect(api.contacts.at(-1)).toMatchObject({
      firstName: 'Марта',
      organizationId: ORGANIZATION_ID,
      phones: ['067 999 00 11'],
    })
    expect(await screen.findByRole('link', { name: 'Марта' })).toBeTruthy()
  })

  // Тикет crm-pipedrive-look/86: отказ поиска выглядел так же, как ожидание ответа.
  it('новый контакт: поиск организации не удался — об этом сказано у поля; удался — сообщения нет', async () => {
    const { api } = await renderCard()
    fireEvent.click(screen.getByRole('button', { name: '+ Новий контакт' }))
    const form = await screen.findByRole('form', { name: 'Новий контакт' })
    fireEvent.click(within(form).getByRole('button', { name: 'Прибрати організацію' }))
    const search = api.searchOrganizations
    api.searchOrganizations = () => Promise.reject(new Error('500'))
    const field = within(form).getByRole('combobox', { name: 'Знайти організацію' })
    fireEvent.change(field, { target: { value: 'Щось' } })
    const alert = await within(form).findByRole('alert')
    expect(alert.textContent).toBe('Не вдалося знайти організації. Спробуйте ще раз.')
    // Над полем: под ним открыт список с «Створити організацію» и закрыл бы сообщение.
    expect(alert.compareDocumentPosition(field)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
    expect(within(form).queryByText('Нічого не знайдено')).toBeNull()

    api.searchOrganizations = search
    fireEvent.change(field, { target: { value: 'Щось інше' } })
    await waitFor(() => expect(within(form).queryByRole('alert')).toBeNull())
  })

  // Обязательность «всегда» (тикет crm-fields/04): поле — сразу в форме нового контакта.
  it('новый контакт: поле «всегда» в форме; без значения запрос не уходит', async () => {
    const group = fieldGroup({ entity: 'contact' })
    const fields = fakeCustomFieldsApi({
      groups: [group],
      fields: [
        fieldDef({
          groupId: group.id,
          entity: 'contact',
          code: 'source',
          nameUk: 'Джерело',
          required: { mode: 'always' },
        }),
        fieldDef({ groupId: group.id, entity: 'contact', code: 'note', nameUk: 'Нотатка' }),
      ],
    })
    const { api } = await renderCard({ fields })
    fireEvent.click(screen.getByRole('button', { name: '+ Новий контакт' }))
    const form = await screen.findByRole('form', { name: 'Новий контакт' })
    const dialog = screen.getByRole('dialog', { name: 'Новий контакт' })
    fireEvent.change(within(form).getByLabelText("Ім'я"), { target: { value: 'Марта' } })
    const source = await within(form).findByRole('textbox', { name: 'Джерело' })
    expect(within(form).queryByRole('textbox', { name: 'Нотатка' })).toBeNull()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }))
    expect(await within(form).findByText('Заповніть поле.')).toBeTruthy()
    expect(api.calls).toEqual([])
    fireEvent.change(source, { target: { value: 'Instagram' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }))
    await waitFor(() => expect(api.calls).toEqual(['createContact']))
  })

  // Тикет crm-pipedrive-look/68: `/members` без права «користувачі і ролі» не запрашивается.
  it('новый контакт: менеджеру поле «користувач» предлагает людей его охвата', async () => {
    const group = fieldGroup({ entity: 'contact' })
    const fields = fakeCustomFieldsApi({
      members: null,
      groups: [group],
      fields: [
        fieldDef({
          groupId: group.id,
          entity: 'contact',
          code: 'curator',
          nameUk: 'Куратор',
          type: 'user',
          required: { mode: 'always' },
        }),
      ],
    })
    fields.ownerList = [{ id: 'user-1', name: 'Власник' }]
    const members = vi.spyOn(fields, 'members')
    await renderCard({ api: fakeContactsApi({ access: accessOf('manager') }), fields })
    fireEvent.click(screen.getByRole('button', { name: '+ Новий контакт' }))
    const form = await screen.findByRole('form', { name: 'Новий контакт' })
    const curator = await within(form).findByRole('combobox', { name: 'Куратор' })
    expect(await within(curator).findByRole('option', { name: 'Власник' })).toBeTruthy()
    expect(members).not.toHaveBeenCalled()
  })
})

describe('карточка организации: удаление', () => {
  it('предупреждение о числе контактов и сделок; отмена ничего не удаляет, подтверждение — в корзину', async () => {
    const api = fakeContactsApi({ deals: [sampleDeal(), sampleDeal({ status: 'lost' })] })
    const { router } = await renderCard({ api })
    await screen.findByRole('list', { name: 'Угоди' })
    fireEvent.click(screen.getByRole('button', { name: 'Інші дії з організацією' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Видалити' }))
    const dialog = await screen.findByRole('dialog', { name: 'Видалити організацію?' })
    expect(within(dialog).getByText(/контактів — 1, угод — 2/)).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Скасувати' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(api.calls).toEqual([])

    fireEvent.click(screen.getByRole('button', { name: 'Інші дії з організацією' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Видалити' }))
    const again = await screen.findByRole('dialog', { name: 'Видалити організацію?' })
    fireEvent.click(within(again).getByRole('button', { name: 'Видалити' }))
    await waitFor(() => expect(router.state.location.pathname).toBe('/p/alpi/contacts'))
    expect(api.calls).toEqual([`removeOrganization:${ORGANIZATION_ID}`])
  })
})

describe('карточка организации: пользовательские поля (тикет crm-fields/06)', () => {
  // Поля здесь пустые, а их надо открыть для правки: режим «Тільки заповнені» (тикет
  // crm-pipedrive-look/28) выключен, как после нажатия переключателя в этой вкладке.
  beforeEach(() => window.sessionStorage.setItem(FILLED_ONLY_KEY, 'false'))
  afterEach(() => window.sessionStorage.clear())

  it('без права «організації: змінювати» поля организации только для чтения', async () => {
    const access = accessOf('manager')
    access.permissions.actions.organizations = ['view']
    const group = fieldGroup({ entity: 'organization', nameUk: 'Реквізити' })
    const api = fakeContactsApi({ access })
    const fields = fakeCustomFieldsApi({
      groups: [group],
      fields: [
        fieldDef({ entity: 'organization', groupId: group.id, code: 'edrpou', nameUk: 'ЄДРПОУ' }),
      ],
    })
    await renderCard({ api, fields })
    const block = await screen.findByRole('region', { name: 'Реквізити' })
    expect(within(block).getByText('—')).toBeTruthy()
    expect(within(block).queryByRole('button', { name: 'Змінити «ЄДРПОУ»' })).toBeNull()
  })
})

describe('карточка организации: «Фокус» (тикет crm-tasks/06)', () => {
  it('показывает невыполненные задачи организации', async () => {
    const tasks = fakeTasksApi()
    tasks.tasks.push(
      fakeTask({
        subject: 'Задача запису',
        organizationId: ORGANIZATION_ID,
        startDate: '2026-12-10',
      }),
      fakeTask({ subject: 'Задача без запису', startDate: '2026-12-10' }),
    )
    await renderCard({ tasks, timeline: fakeTimelineApi([], { tasks }) })
    const region = await screen.findByRole('region', { name: 'Фокус' })
    expect(await within(region).findByText('Задача запису')).toBeTruthy()
    expect(within(region).queryByText('Задача без запису')).toBeNull()
  })
})

/** Участник проекта для списка `/members` (выдуманные имена). */
function member(userId: string, name: string): MemberSummary {
  return {
    userId,
    email: `${userId}@example.test`,
    name,
    roleId: 'role-1',
    teamId: null,
    teamIds: [],
    acceptsNewDeals: true,
    disabled: false,
  }
}

const MEMBERS = [
  member('user-1', 'Власник'),
  member('user-2', 'Арсен Тестовий'),
  member('user-3', 'Богдана Вигадана'),
]

/** Шапка страницы: строка с названием и действиями (тикет crm-pipedrive-look/56). */
async function pageHead() {
  const heading = await screen.findByRole('heading', { level: 1 })
  return heading.closest('header') as HTMLElement
}

/** Кнопка «Власник: имя ▾» в шапке. */
const ownerButton = (name: string) =>
  screen.findByRole('button', { name: `Власник: ${name} — змінити` })

describe('карточка организации: владелец в шапке (тикеты crm-pipedrive-look/46, 56)', () => {
  function withOwner(ownerId: string | null, access = accessOf('admin')) {
    const api = fakeContactsApi({ access })
    api.organizations[0] = {
      id: ORGANIZATION_ID,
      name: 'ТОВ Вигадана',
      address: null,
      website: null,
      ownerId,
    }
    return api
  }

  it('«Власник: имя ▾» в шапке, не под формой; смена — пунктом меню, сразу', async () => {
    const api = withOwner('user-2')
    await renderCard({ api, fields: fakeCustomFieldsApi({ members: MEMBERS }) })
    const button = await ownerButton('Арсен Тестовий')
    expect(button.closest('header')).toBe(await pageHead())
    expect(within(details()).queryByText('Власник', { selector: 'dt' })).toBeNull()

    fireEvent.click(button)
    const menu = await screen.findByRole('menu', { name: 'Власник: Арсен Тестовий — змінити' })
    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map((item) => [item.textContent, item.getAttribute('aria-disabled')]),
    ).toEqual([
      ['Власник', null],
      ['Арсен Тестовий', 'true'],
      ['Богдана Вигадана', null],
      ['Без власника', null],
    ])
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Богдана Вигадана' }))

    await waitFor(() => expect(api.organizations[0]?.ownerId).toBe('user-3'))
    expect(api.calls).toEqual([`updateOrganization:${ORGANIZATION_ID}`])
    expect(await ownerButton('Богдана Вигадана')).toBeTruthy()
  })

  it('без права «організації: змінювати» — только чтение', async () => {
    const access = accessOf('manager')
    access.permissions.actions.organizations = ['view']
    await renderCard({
      api: withOwner('user-3', access),
      fields: fakeCustomFieldsApi({ members: MEMBERS }),
    })
    const head = await pageHead()
    expect(await within(head).findByText('Богдана Вигадана')).toBeTruthy()
    expect(head.querySelector('.record-card__owner')?.textContent).toBe('Власник: Богдана Вигадана')
    expect(within(head).queryByRole('button', { name: /^Власник:/ })).toBeNull()
  })

  it('менеджер без права «користувачі і ролі»: имя — из списка организаций, `/members` не запрашивается', async () => {
    const fields = fakeCustomFieldsApi({ members: null })
    fields.ownerList = [{ id: 'user-1', name: 'Власник' }]
    fields.ownerNames = { 'organization:user-2': 'Арсен Тестовий' }
    const members = vi.spyOn(fields, 'members')
    const timeline = fakeTimelineApi([
      {
        kind: 'change',
        id: '00000000-0000-4000-9300-700000000001',
        occurredAt: '2026-11-06T10:00:00.000Z',
        actorId: 'user-1',
        actorName: 'Власник',
        change: { field: 'ownerId', before: 'user-9', after: 'user-2' },
      },
    ])
    await renderCard({ api: withOwner('user-2', accessOf('manager')), fields, timeline })
    const history = await screen.findByRole('list', { name: 'Історія' })
    await waitFor(() =>
      expect(history.querySelector('.timeline__change')?.textContent).toBe(
        'Власник: інший менеджер → Арсен Тестовий',
      ),
    )
    fireEvent.click(await ownerButton('Арсен Тестовий'))
    const menu = await screen.findByRole('menu')
    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map((item) => [item.textContent, item.getAttribute('aria-disabled')]),
    ).toEqual([
      ['Власник', null],
      ['Арсен Тестовий', 'true'],
      ['Без власника', null],
    ])
    expect(members).not.toHaveBeenCalled()
  })

  it('axe: шапка с открытым меню владельца — без нарушений', async () => {
    await renderCard({ api: withOwner(null), fields: fakeCustomFieldsApi({ members: MEMBERS }) })
    fireEvent.click(await ownerButton('—'))
    await screen.findByRole('menu')
    expect(await axeViolations(await pageHead())).toEqual([])
  })
})

// Шапка (тикет crm-pipedrive-look/56): «Видалити» — в меню «⋯», как в Pipedrive (§4.5
// docs/research/pipedrive-screens.md); красной кнопки в строке нет.
describe('карточка организации: шапка — «Власник», «Скопіювати посилання», «⋯»', () => {
  it('порядок справа и ни одной главной или красной кнопки в строке', async () => {
    await renderCard({ fields: fakeCustomFieldsApi({ members: MEMBERS }) })
    const head = await pageHead()
    await ownerButton('—')
    const actions = head.querySelector('.record-card__actions') as HTMLElement
    expect(
      within(actions)
        .getAllByRole('button')
        .map((button) => button.getAttribute('aria-label') ?? button.textContent),
    ).toEqual(['Власник: — — змінити', 'Скопіювати посилання', 'Інші дії з організацією'])
    expect(head.querySelector('.ui-button--primary')).toBeNull()
    expect(head.querySelector('.ui-button--danger')).toBeNull()
  })

  it('без права «видаляти» меню «⋯» нет', async () => {
    const api = fakeContactsApi({ access: accessOf('admin') })
    api.me.permissions.actions.organizations = ['view', 'edit']
    await renderCard({ api })
    await pageHead()
    expect(screen.queryByRole('button', { name: 'Інші дії з організацією' })).toBeNull()
  })

  it('axe: шапка с открытым меню «⋯» — без нарушений', async () => {
    await renderCard()
    const head = await pageHead()
    fireEvent.click(within(head).getByRole('button', { name: 'Інші дії з організацією' }))
    await screen.findByRole('menu', { name: 'Інші дії з організацією' })
    expect(await axeViolations(head)).toEqual([])
  })
})
