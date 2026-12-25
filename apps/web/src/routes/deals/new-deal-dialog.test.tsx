import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { describe, expect, it, vi } from 'vitest'
import {
  CONTACT_ID,
  type FakeContactsApi,
  fakeContactsApi,
  sampleContact,
} from '../../components/contact-form/fake-contacts-api.ts'
import { CustomFieldsApiProvider } from '../../components/custom-fields/custom-fields-api.tsx'
import {
  fakeCustomFieldsApi,
  fieldDef,
} from '../../components/custom-fields/fake-custom-fields-api.ts'
import { typePart, typeWhole } from '../../components/date-input/type-date.ts'
import { DealLabelsApiProvider } from '../../components/deal-labels/deal-labels-api.tsx'
import {
  dealLabel,
  type FakeDealLabelsApi,
  fakeDealLabelsApi,
} from '../../components/deal-labels/fake-deal-labels-api.ts'
import { axeViolations } from '../../components/filter-menu/axe.ts'
import { ContactsApiProvider } from '../../components/organization-form/contacts-api-context.tsx'
import { fakeProjectsApi } from '../../components/project-switcher/fake-projects-api.ts'
import { fakeTasksApi } from '../../components/task-form/fake-tasks-api.ts'
import { TasksApiProvider } from '../../components/task-form/tasks-api-context.tsx'
import { fakeTimelineApi } from '../../components/timeline/fake-timeline-api.ts'
import {
  type FakeValueListsApi,
  fakeValueListsApi,
} from '../../components/value-lists/fake-value-lists-api.ts'
import { ValueListsApiProvider } from '../../components/value-lists/value-lists-api.tsx'
import { createI18n, type Language } from '../../i18n/index.ts'
import { createAppRouter } from '../../router.tsx'
import { typeFast } from '../../test/typing.ts'
import { fakeAuthApi } from '../auth/fake-auth-api.ts'
import { fakeMergesApi } from '../contacts/merge/fake-merges-api.ts'
import { MergesApiProvider } from '../contacts/merge/merges-api.tsx'
import { fakeRegistrationsApi } from './$dealId/registrations/fake-registrations-api.ts'
import { RegistrationsApiProvider } from './$dealId/registrations/registrations-api.tsx'
import { DealsApiError } from './deals-api.ts'
import {
  type FakeDealsApi,
  fakeDeal,
  fakeDealsApi,
  ORGANIZATION_ID,
  PIPELINE_ID,
} from './fake-deals-api.ts'

// Окно «Нова угода» (тикет crm-pipedrive-look/22): организация (по умолчанию — организация
// выбранного контакта, новая — из поиска), ожидаемая дата закрытия и метки уходят в
// `POST /v1/deals`; отказ API по этим полям показывается у поля. Окно открывается кнопкой
// «+ Угода» канбана в настоящем дереве маршрутов (вошедший пользователь, подставные API).

const HOT = dealLabel({ name: 'Гарячий клієнт', color: 'red', position: 1 })
const VIP = dealLabel({ name: 'VIP', color: 'purple', position: 2 })

async function openDialog({
  api = fakeDealsApi(),
  labels = fakeDealLabelsApi({ labels: [HOT, VIP] }),
  language = 'uk',
  contacts = fakeContactsApi(),
  valueLists = fakeValueListsApi(),
}: {
  api?: FakeDealsApi
  /** Клиент контактов: у кого ещё есть номер нового контакта. */
  contacts?: FakeContactsApi
  labels?: FakeDealLabelsApi
  language?: Language
  /** Справочники: язык нового контакта. */
  valueLists?: FakeValueListsApi
} = {}) {
  const queryClient = new QueryClient()
  const router = createAppRouter({
    history: createMemoryHistory({ initialEntries: ['/p/alpi/deals'] }),
    auth: fakeAuthApi(),
    projects: fakeProjectsApi(),
    deals: api,
    queryClient,
  })
  render(
    <I18nextProvider i18n={createI18n(language)}>
      <QueryClientProvider client={queryClient}>
        <TasksApiProvider api={fakeTasksApi()}>
          <DealLabelsApiProvider api={labels}>
            <ContactsApiProvider api={contacts}>
              <ValueListsApiProvider api={valueLists}>
                <RouterProvider router={router} />
              </ValueListsApiProvider>
            </ContactsApiProvider>
          </DealLabelsApiProvider>
        </TasksApiProvider>
      </QueryClientProvider>
    </I18nextProvider>,
  )
  // Первый показ канбана (дерево маршрутов, воронки, колонки) под нагрузкой дольше секунды.
  const button = await screen.findByRole(
    'button',
    { name: language === 'uk' ? '+ Угода' : '+ Сделка' },
    { timeout: 5000 },
  )
  fireEvent.click(button)
  const form = await screen.findByRole('form', {
    name: language === 'uk' ? 'Нова угода' : 'Новая сделка',
  })
  return { api, labels, form }
}

/** Контакт «Марко Вигаданий» из поиска подставного API (его организация — ORGANIZATION_ID). */
async function chooseMarko(form: HTMLElement) {
  fireEvent.change(within(form).getByRole('combobox', { name: 'Контакт' }), {
    target: { value: 'Мар' },
  })
  fireEvent.mouseDown(await within(form).findByRole('option', { name: /Марко Вигаданий/ }))
}

/** Поле «Мітки» — закрытый выбор (кнопка с подписью поля в имени) с подписью и ошибкой. */
async function labelsField(form: HTMLElement, name = 'Мітки') {
  const control = await within(form).findByRole('button', { name: new RegExp(`^${name} `) })
  return control.closest('.ui-field') as HTMLElement
}

/** Открыть выбор меток, отметить метки и закрыть список Escape (окно остаётся открытым). */
async function chooseLabels(form: HTMLElement, names: string[]) {
  const control = within(await labelsField(form)).getByRole('button', { name: /^Мітки / })
  fireEvent.click(control)
  for (const name of names) {
    fireEvent.click(await within(form).findByRole('checkbox', { name }))
  }
  fireEvent.keyDown(within(form).getByRole('searchbox', { name: 'Пошук мітки' }), {
    key: 'Escape',
  })
  expect(within(form).queryByRole('checkbox')).toBeNull()
  return control
}

const submit = () => fireEvent.click(screen.getByRole('button', { name: 'Створити угоду' }))

describe('окно «Нова угода»: организация, дата закрытия, метки', { timeout: 20_000 }, () => {
  it('организация подставляется от контакта; метки и дата уходят в POST, созданная сделка их имеет', async () => {
    const { api, form } = await openDialog()
    // До выбора контакта организации нет — поле поиска.
    expect(within(form).getByRole('combobox', { name: 'Організація' })).toBeTruthy()
    await chooseMarko(form)
    expect(await within(form).findByText('ТОВ «Вигадана школа»')).toBeTruthy()
    expect(within(form).queryByRole('combobox', { name: 'Організація' })).toBeNull()

    const labels = await chooseLabels(form, ['VIP', 'Гарячий клієнт'])
    // Закрытый выбор показывает выбранные метки чипами, в порядке справочника.
    expect(
      Array.from(labels.querySelectorAll('.deal-label-chip'), (chip) => chip.textContent),
    ).toEqual(['Гарячий клієнт', 'VIP'])
    expect(screen.getByRole('dialog')).toBeTruthy()
    fireEvent.change(within(form).getByLabelText('Очікувана дата закриття'), {
      target: { value: '2026-12-31' },
    })
    submit()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(api.calls[0]?.value).toMatchObject({
      contactId: '00000000-0000-4000-9400-000000000002',
      organizationId: ORGANIZATION_ID,
      expectedCloseDate: '2026-12-31',
      // В порядке справочника, а не нажатий.
      labelIds: [HOT.id, VIP.id],
    })
    const created = api.deals[0]
    expect(created?.organizationName).toBe('ТОВ «Вигадана школа»')
    expect(created?.labelIds).toEqual([HOT.id, VIP.id])
    // Карточка канбана созданной сделки — с организацией и полоской меток.
    const card = await within(
      await screen.findByRole('region', { name: 'Етап Новий лід' }),
    ).findByRole('article', { name: 'Марко Вигаданий' })
    expect(within(card).getByText('ТОВ «Вигадана школа»')).toBeTruthy()
    expect(await within(card).findByRole('img', { name: 'Гарячий клієнт, VIP' })).toBeTruthy()
  })

  // Тикет crm-pipedrive-look/81: до ответа сервера «ничего не найдено» — неправда.
  it.each(['Контакт', 'Організація'])(
    'поле «%s»: «Нічого не знайдено» — только после ответа сервера',
    async (label) => {
      const api = fakeDealsApi()
      api.me.permissions.actions.organizations = []
      const { form } = await openDialog({ api })
      let answer: (() => void) | undefined
      const search = () =>
        new Promise<never[]>((resolve) => {
          answer = () => resolve([])
        })
      api.searchContacts = search
      api.searchOrganizations = search
      fireEvent.change(within(form).getByRole('combobox', { name: label }), {
        target: { value: 'Щось' },
      })
      // Запрос уходит после паузы в наборе (тикет crm-deals/19).
      await waitFor(() => expect(answer).toBeDefined())
      expect(within(form).queryByText('Нічого не знайдено')).toBeNull()
      answer?.()
      expect(await within(form).findByText('Нічого не знайдено')).toBeTruthy()
    },
  )

  // Тикет crm-deals/19: клиент ищется по имени, телефону и email; телефон нового — как введён.
  it.each([
    ['имя', 'вигад', '+380 67 123 4567'],
    ['часть номера', '123 45', '+380 67 123 4567'],
    ['номер в другой записи', '(067) 123-45-67', '+380 67 123 4567'],
    ['второй номер контакта', '212 34', '032 212 34 56'],
    ['email', 'marko@', '+380 67 123 4567'],
  ])('поиск контакта, %s: находится, в строке видны email и номер', async (_label, q, phone) => {
    const api = fakeDealsApi()
    const marko = api.contacts.find((item) => item.firstName === 'Марко')
    if (!marko) throw new Error('нет Марко')
    marko.phones = ['+380671234567', '032 212 34 56']
    marko.emails = ['marko@example.test']
    const { form } = await openDialog({ api })
    fireEvent.change(within(form).getByRole('combobox', { name: 'Контакт' }), {
      target: { value: q },
    })
    const option = await within(form).findByRole('option', { name: /Марко/ })
    expect(option.textContent).toBe(`Марко Вигаданийmarko@example.test · ${phone}`)
  })

  it('поиск контакта: один запрос на набор; ответ на прежний текст новый не затирает', async () => {
    const api = fakeDealsApi()
    const [marko] = api.contacts
    if (!marko) throw new Error('нет контакта')
    const asked: { text: string; answer: (firstName: string) => void }[] = []
    api.searchContacts = (_projectId, text) =>
      new Promise((resolve) => {
        asked.push({
          text,
          answer: (firstName) => resolve([{ ...marko, id: firstName, firstName }]),
        })
      })
    const { form } = await openDialog({ api })
    const search = within(form).getByRole('combobox', { name: 'Контакт' })
    typeFast(search, 'Марк')
    await waitFor(() => expect(asked).toHaveLength(1))
    fireEvent.change(search, { target: { value: 'Марко' } })
    await waitFor(() => expect(asked.map(({ text }) => text)).toEqual(['Марк', 'Марко']))

    asked[1]?.answer('Свіжий')
    await within(form).findByRole('option', { name: /Свіжий/ })
    asked[0]?.answer('Старий')
    await new Promise((done) => setTimeout(done, 50))
    expect(within(form).getByRole('option', { name: /Свіжий/ })).toBeTruthy()
    expect(within(form).queryByRole('option', { name: /Старий/ })).toBeNull()
  })

  async function newContact(form: HTMLElement, phone: string) {
    fireEvent.click(within(form).getByRole('button', { name: 'Новий контакт' }))
    fireEvent.change(within(form).getByRole('textbox', { name: "Ім'я" }), {
      target: { value: 'Ірина' },
    })
    fireEvent.change(within(form).getByLabelText('Телефон'), { target: { value: phone } })
  }

  it.each([
    ['украинский', '067 555 44 33'],
    ['иностранный', '612 345 678'],
    ['короткий', '12-34'],
    ['с добавочным', '032 212 34 56 доб. 12'],
  ])('новый контакт, телефон %s уходит как введён', async (_label, phone) => {
    const { api, form } = await openDialog()
    await newContact(form, phone)
    submit()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(api.calls[0]?.value).toMatchObject({ contact: { phones: [phone] } })
  })

  it('новый контакт, телефон без цифр: причина у поля, запрос не уходит', async () => {
    const { api, form } = await openDialog()
    await newContact(form, 'не сказав')
    submit()
    const field = within(form).getByLabelText('Телефон').closest('.ui-field') as HTMLElement
    expect(within(field).getByRole('alert').textContent).toBe(
      'У номері має бути хоча б одна цифра, а весь текст — не довший за 100 знаків.',
    )
    expect(api.calls).toEqual([])
    fireEvent.change(within(form).getByLabelText('Телефон'), { target: { value: '12-34' } })
    expect(within(field).queryByRole('alert')).toBeNull()
    expect((await within(field).findByRole('status')).textContent).toBe('Схоже, номер неповний.')
  })

  it('новый контакт: номер есть у других клиентов — подсказка с именами, сделка создаётся', async () => {
    const contacts = fakeContactsApi({
      contacts: ['Ганна', 'Петро', 'Олег', 'Марта'].map((firstName, n) =>
        sampleContact({ id: `contact-${n}`, firstName, lastName: null, phones: ['0671234567'] }),
      ),
    })
    contacts.foreignPhones['+380671234567'] = 'Олена Коваль'
    const { api, form } = await openDialog({ contacts })
    await newContact(form, '+380 67 123 45 67')
    const hint = await within(form).findByRole('status')
    expect([...hint.children].map((part) => part.textContent)).toEqual([
      'Такий номер уже є у клієнтів Ганна, Петро, Олег та інших.',
      'Такий номер уже є у клієнта, з яким працює Олена Коваль.',
    ])
    submit()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(api.deals).toHaveLength(1 + fakeDealsApi().deals.length)
  })

  it('новая организация создаётся из поиска и уходит в POST; пустые поля не отправляются', async () => {
    const { api, form } = await openDialog()
    fireEvent.click(within(form).getByRole('button', { name: 'Новий контакт' }))
    fireEvent.change(within(form).getByRole('textbox', { name: "Ім'я" }), {
      target: { value: 'Ірина' },
    })
    fireEvent.change(within(form).getByRole('combobox', { name: 'Організація' }), {
      target: { value: 'Нова школа' },
    })
    fireEvent.mouseDown(
      await within(form).findByRole('option', { name: 'Створити організацію «Нова школа»' }),
    )
    expect(await within(form).findByText('Нова школа')).toBeTruthy()
    const createdOrganization = api.organizations.find((org) => org.name === 'Нова школа')
    expect(api.calls).toEqual([{ action: 'createOrganization', value: 'Нова школа' }])
    submit()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    const sent = api.calls[1]?.value as Record<string, unknown>
    expect(sent.organizationId).toBe(createdOrganization?.id)
    // Тикет crm-deals/35: этап может требовать организацию контакта — она и у него.
    expect(sent.contact).toMatchObject({ organizationId: createdOrganization?.id })
    expect(sent).not.toHaveProperty('expectedCloseDate')
    expect(sent).not.toHaveProperty('labelIds')
  })

  it('новый контакт: об организации сказано; убрали — нет её ни у сделки, ни у контакта', async () => {
    const { api, form } = await openDialog()
    fireEvent.click(within(form).getByRole('button', { name: 'Новий контакт' }))
    fireEvent.change(within(form).getByRole('textbox', { name: "Ім'я" }), {
      target: { value: 'Ірина' },
    })
    fireEvent.change(within(form).getByRole('combobox', { name: 'Організація' }), {
      target: { value: 'Вигад' },
    })
    fireEvent.mouseDown(await within(form).findByRole('option', { name: 'ТОВ «Вигадана школа»' }))
    expect(within(form).getByText('Її отримає й новий контакт.')).toBeTruthy()
    fireEvent.click(within(form).getByRole('button', { name: 'Прибрати організацію' }))
    expect(within(form).queryByText('Її отримає й новий контакт.')).toBeNull()
    submit()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    const sent = api.calls[0]?.value as Record<string, unknown>
    expect(sent).not.toHaveProperty('organizationId')
    expect(sent.contact).not.toHaveProperty('organizationId')
  })

  it('имеющийся контакт: организация уходит только в сделку', async () => {
    const { api, form } = await openDialog()
    fireEvent.change(within(form).getByRole('combobox', { name: 'Організація' }), {
      target: { value: 'Вигад' },
    })
    fireEvent.mouseDown(await within(form).findByRole('option', { name: 'ТОВ «Вигадана школа»' }))
    await chooseMarko(form)
    expect(within(form).queryByText('Її отримає й новий контакт.')).toBeNull()
    submit()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(api.calls[0]?.value).toMatchObject({ organizationId: ORGANIZATION_ID })
    expect(api.calls[0]?.value).not.toHaveProperty('contact')
  })

  it('выбранная вручную организация не меняется при смене контакта; «Прибрати» — без организации', async () => {
    const { api, form } = await openDialog()
    fireEvent.change(within(form).getByRole('combobox', { name: 'Організація' }), {
      target: { value: 'Вигад' },
    })
    fireEvent.mouseDown(await within(form).findByRole('option', { name: 'ТОВ «Вигадана школа»' }))
    fireEvent.click(within(form).getByRole('button', { name: 'Прибрати організацію' }))
    await chooseMarko(form)
    // Пользователь сам убрал организацию — организация контакта не возвращается.
    expect(within(form).getByRole('combobox', { name: 'Організація' })).toBeTruthy()
    submit()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(api.calls[0]?.value).not.toHaveProperty('organizationId')
  })

  it('отказ API по меткам (422) — у поля «Мітки», по дате (400) — у поля даты', async () => {
    const { api, form } = await openDialog()
    await chooseMarko(form)
    await chooseLabels(form, ['VIP'])
    api.failNext = new DealsApiError(422, 'DEAL_LABEL_LIMIT_REACHED')
    submit()
    const labelsGroup = await labelsField(form)
    expect((await within(labelsGroup).findByRole('alert')).textContent).toBe(
      'Угоді можна поставити не більше 100 міток.',
    )

    api.failNext = new DealsApiError(400, 'INVALID_DEAL', { path: 'expectedCloseDate' })
    const date = within(form).getByLabelText('Очікувана дата закриття')
    fireEvent.change(date, { target: { value: '2026-12-31' } })
    submit()
    await waitFor(() => expect(date.getAttribute('aria-invalid')).toBe('true'))
    expect(within(labelsGroup).queryByRole('alert')).toBeNull()
    const note = document.getElementById(date.getAttribute('aria-describedby') ?? '')
    expect(note?.textContent).toBe('Перевірте поле «очікувана дата закриття».')
  })

  // Тикет crm-pipedrive-look/87.
  it('недописанная дата, год 0026 и 20265 — ошибка у поля, сделка не создаётся; пустая — создаётся', async () => {
    const { api, form } = await openDialog()
    await chooseMarko(form)
    const date = within(form).getByLabelText('Очікувана дата закриття')
    const note = () => document.getElementById(date.getAttribute('aria-describedby') ?? '')
    typePart(date)
    submit()
    expect(note()?.textContent).toBe('Введіть дату повністю або очистьте поле.')
    for (const day of ['0026-12-31', '20265-12-31']) {
      typeWhole(date, day)
      expect(note()).toBeNull()
      submit()
      expect(note()?.textContent).toBe('Рік має бути від 1800 до 2999.')
    }
    expect(api.calls).toEqual([])
    typeWhole(date, '')
    submit()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(api.calls[0]?.value).not.toHaveProperty('expectedCloseDate')
  })

  it('организации больше нет (404) — у поля «Організація»', async () => {
    const { api, form } = await openDialog()
    await chooseMarko(form)
    await within(form).findByText('ТОВ «Вигадана школа»')
    api.failNext = new DealsApiError(404, 'ORGANIZATION_NOT_FOUND')
    submit()
    const organization = within(form).getByRole('group', { name: 'Організація' })
    expect((await within(organization).findByRole('alert')).textContent).toBe(
      'Організації більше немає. Виберіть іншу.',
    )
  })

  it('порядок полей — как в Pipedrive: контакт, организация, название, сумма, воронка и этап, метки, дата', async () => {
    const { form } = await openDialog()
    const labels = await labelsField(form)
    const order = [
      within(form).getByRole('combobox', { name: 'Контакт' }),
      within(form).getByRole('combobox', { name: 'Організація' }),
      within(form).getByRole('textbox', { name: 'Назва' }),
      within(form).getByRole('textbox', { name: 'Сума' }),
      within(form).getByRole('combobox', { name: 'Воронка' }),
      within(form).getByRole('combobox', { name: 'Етап' }),
      labels,
      within(form).getByLabelText('Очікувана дата закриття'),
    ]
    for (let index = 1; index < order.length; index += 1) {
      const previous = order[index - 1] as HTMLElement
      const next = order[index] as HTMLElement
      expect(previous.compareDocumentPosition(next) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    }
  })

  it('по-русски — подписи новых полей', async () => {
    const { form } = await openDialog({ language: 'ru' })
    expect(within(form).getByRole('combobox', { name: 'Организация' })).toBeTruthy()
    expect((await labelsField(form, 'Метки')).textContent).toContain('Метки')
    expect(within(form).getByLabelText('Ожидаемая дата закрытия')).toBeTruthy()
  })

  it('axe: окно с организацией, метками и датой без нарушений', async () => {
    const { form } = await openDialog()
    await chooseMarko(form)
    await within(form).findByText('ТОВ «Вигадана школа»')
    const labels = await chooseLabels(form, ['VIP'])
    expect(await axeViolations(screen.getByRole('dialog'))).toEqual([])
    // И с открытым списком меток.
    fireEvent.click(labels)
    await within(form).findByRole('checkbox', { name: 'VIP' })
    expect(await axeViolations(screen.getByRole('dialog'))).toEqual([])
  })
})

// Полное ревью тикета crm-deals/17: правило «одна открытая сделка» больше не останавливает второе
// нажатие после потерянного ответа — его останавливает Idempotency-Key (create-attempt.tsx).
describe('окно «Нова угода»: повтор после потерянного ответа', { timeout: 20_000 }, () => {
  const setTitle = (form: HTMLElement, title: string) =>
    fireEvent.change(within(form).getByRole('textbox', { name: 'Назва' }), {
      target: { value: title },
    })
  /** Сервер записал сделку, ответ не дошёл: окно открыто, отказ показан. */
  async function lostAnswer(api: FakeDealsApi) {
    api.idempotency.loseNext = true
    const { form } = await openDialog({ api })
    await chooseMarko(form)
    setTitle(form, 'Марко — курс')
    submit()
    expect((await within(form).findByRole('alert')).textContent).toBe(
      'Не вдалося зберегти. Спробуйте ще раз.',
    )
    expect(api.deals).toHaveLength(1)
    return form
  }

  it('нажали ещё раз — сделка одна, окно закрыто; открыли заново с теми же данными — вторая создаётся', async () => {
    const api = fakeDealsApi([])
    await lostAnswer(api)
    submit()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(api.deals).toHaveLength(1)
    const [first, again] = api.idempotency.keys
    expect(again).toBe(first)

    fireEvent.click(screen.getByRole('button', { name: '+ Угода' }))
    const form = await screen.findByRole('form', { name: 'Нова угода' })
    await chooseMarko(form)
    setTitle(form, 'Марко — курс')
    submit()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(api.deals.map((deal) => deal.title)).toEqual(['Марко — курс', 'Марко — курс'])
  })

  it.each(['uk', 'ru'] as const)(
    '%s: поля изменили — молча второй нет, показана ссылка на созданную; следующее нажатие создаёт ещё одну',
    async (language) => {
      const api = fakeDealsApi([])
      api.idempotency.loseNext = true
      const { form } = await openDialog({ api, language })
      await chooseMarko(form)
      const title = within(form).getByRole('textbox', {
        name: language === 'uk' ? 'Назва' : 'Заголовок',
      })
      const create = screen.getByRole('button', {
        name: language === 'uk' ? 'Створити угоду' : 'Создать сделку',
      })
      fireEvent.change(title, { target: { value: 'Марко — курс' } })
      fireEvent.click(create)
      await within(form).findByRole('alert')
      fireEvent.change(title, { target: { value: 'Марко — інший курс' } })
      fireEvent.click(create)
      const link = await within(await within(form).findByRole('alert')).findByRole('link', {
        name: 'Марко — курс',
      })
      expect(link.getAttribute('href')).toBe(`/p/alpi/deals/${api.deals[0]?.id}`)
      expect(within(form).getByRole('alert').textContent).toBe(
        language === 'uk'
          ? 'Угоду вже створила попередня спроба, відповідь на яку не дійшла: Марко — курс. Змін, внесених після неї, там немає. Щоб створити ще одну угоду, натисніть кнопку створення ще раз.'
          : 'Сделку уже создала предыдущая попытка, ответ на которую не дошёл: Марко — курс. Изменений, внесённых после неё, там нет. Чтобы создать ещё одну сделку, нажмите кнопку создания ещё раз.',
      )
      expect(api.deals).toHaveLength(1)
      fireEvent.click(create)
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      expect(api.deals.map((deal) => deal.title)).toEqual(['Марко — інший курс', 'Марко — курс'])
    },
  )

  it('ответ 403 потерян, поля исправили — исправленные уходят, сделка создаётся', async () => {
    const api = fakeDealsApi([])
    api.idempotency.loseNext = true
    api.idempotency.refuseNext = { status: 403, code: 'PERMISSION_DENIED' }
    const { form } = await openDialog({ api })
    await chooseMarko(form)
    submit()
    await within(form).findByRole('alert')
    setTitle(form, 'Марко — курс')
    submit()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(api.deals.map((deal) => deal.title)).toEqual(['Марко — курс'])
  })

  it('сервер отказал — тот же запрос уходит с новым ключом и проходит, когда причины больше нет', async () => {
    const api = fakeDealsApi([])
    api.failNext = new DealsApiError(403, 'PERMISSION_DENIED')
    const { form } = await openDialog({ api })
    await chooseMarko(form)
    submit()
    await within(form).findByRole('alert')
    submit()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(api.deals).toHaveLength(1)
    expect(new Set(api.idempotency.keys).size).toBe(2)
  })
})

// Телефон и email контакта в предложенное название не попадают (тикет crm-integrations-api/21).
// Тикет crm-deals/17: у клиента может быть несколько открытых сделок в воронке — окно
// предупреждает, но создать не мешает.
describe('окно «Нова угода»: открытые сделки клиента', { timeout: 20_000 }, () => {
  const MARKO_ID = '00000000-0000-4000-9400-000000000002'
  const TITLE = {
    uk: 'У клієнта вже є відкриті угоди в цій воронці:',
    ru: 'У клиента уже есть открытые сделки в этой воронке:',
  }
  const openOf = (title: string, fields: Parameters<typeof fakeDeal>[0] = {}) =>
    fakeDeal({ title, primaryContactId: MARKO_ID, ...fields })

  it.each(['uk', 'ru'] as const)(
    '%s: ссылки на открытые сделки, в новой вкладке',
    async (language) => {
      const first = openOf('Курс А')
      const second = openOf('Курс Б')
      const { form } = await openDialog({ api: fakeDealsApi([first, second]), language })
      expect(within(form).queryByRole('status')).toBeNull()
      await chooseMarko(form)
      const hint = await within(form).findByRole('status')
      expect(hint.textContent).toBe(`${TITLE[language]}Курс АКурс Б`)
      const links = within(hint).getAllByRole('link')
      expect(links.map((link) => link.getAttribute('href'))).toEqual([
        `/p/alpi/deals/${first.id}`,
        `/p/alpi/deals/${second.id}`,
      ])
      // Введённое в окне не пропадает.
      expect(links.map((link) => link.getAttribute('target'))).toEqual(['_blank', '_blank'])
      expect(await axeViolations(form)).toEqual([])
    },
  )

  it('закрытые, чужого контакта и другой воронки не показаны; сделок нет — подсказки нет', async () => {
    const api = fakeDealsApi([
      openOf('Виграна', { status: 'won' }),
      openOf('Інша воронка', { pipelineId: '00000000-0000-4000-9200-0000000000ff' }),
      fakeDeal({ title: 'Інший клієнт' }),
    ])
    const asked: string[] = []
    const read = api.openDeals
    api.openDeals = (...args) => {
      asked.push(args[1])
      return read(...args)
    }
    const { form } = await openDialog({ api })
    await chooseMarko(form)
    await waitFor(() => expect(asked).toEqual([MARKO_ID]))
    expect(within(form).queryByText(TITLE.uk)).toBeNull()
  })

  it('больше пяти — пять последних и строка, что есть и другие', async () => {
    const api = fakeDealsApi([1, 2, 3, 4, 5, 6].map((n) => openOf(`Курс ${n}`)))
    const { form } = await openDialog({ api })
    await chooseMarko(form)
    const hint = await within(form).findByRole('status')
    expect(within(hint).getAllByRole('link')).toHaveLength(5)
    expect(hint.textContent).toContain('Є й інші, тут — останні змінені.')
  })

  it.each([
    ['ещё загружается', () => new Promise<never>(() => {})],
    ['не загрузился', () => Promise.reject(new DealsApiError(500, 'UNKNOWN'))],
  ])('список %s — подсказки нет, кнопка не ждёт, сделка создаётся', async (_name, openDeals) => {
    const api = fakeDealsApi([openOf('Курс А')])
    api.openDeals = openDeals
    const { form } = await openDialog({ api })
    await chooseMarko(form)
    submit()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(api.deals).toHaveLength(2)
  })
})

describe('окно «Нова угода»: предложенное название', { timeout: 20_000 }, () => {
  const titleField = (form: HTMLElement) =>
    within(form).getByRole('textbox', { name: 'Назва' }) as HTMLInputElement

  /** Контакт из поиска; его имя — `firstName`, фамилии по умолчанию нет. */
  async function chooseNamed(firstName: string, lastName: string | null = null) {
    const api = fakeDealsApi()
    api.contacts = [
      {
        id: '00000000-0000-4000-9400-000000000009',
        firstName,
        lastName,
        phones: ['+380677654321'],
        emails: ['olena@example.com'],
        organizationId: null,
      },
    ]
    const { form } = await openDialog({ api })
    fireEvent.change(within(form).getByRole('combobox', { name: 'Контакт' }), {
      target: { value: firstName },
    })
    fireEvent.mouseDown(
      await within(form).findByRole('option', { name: (text) => text.startsWith(firstName) }),
    )
    return { api, form }
  }

  it.each(['+380 67 765 4321', 'olena@example.com', 'Олена 067 765 43 21'])(
    'у контакта вместо имени «%s» — «Без імені — », сделка создаётся как «Без імені»',
    async (firstName) => {
      const { api, form } = await chooseNamed(firstName)
      expect(titleField(form).value).toBe('Без імені — ')
      submit()
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      expect(api.calls[0]?.value).toMatchObject({ title: 'Без імені' })
    },
  )

  it('телефон поделён между именем и фамилией — «Без імені — »', async () => {
    const { form } = await chooseNamed('+380', '67 765 43 21')
    expect(titleField(form).value).toBe('Без імені — ')
  })

  it('у обычного контакта — его имя', async () => {
    const { form } = await chooseNamed('Олена 1985')
    expect(titleField(form).value).toBe('Олена 1985 — ')
  })

  it('новый контакт с телефоном в поле имени — «Без імені — »', async () => {
    const { form } = await openDialog()
    fireEvent.click(within(form).getByRole('button', { name: 'Новий контакт' }))
    fireEvent.change(within(form).getByRole('textbox', { name: "Ім'я" }), {
      target: { value: '067 765 43 21' },
    })
    expect(titleField(form).value).toBe('Без імені — ')
  })

  it('введённое человеком название остаётся, даже с телефоном', async () => {
    const { api, form } = await openDialog()
    fireEvent.change(titleField(form), { target: { value: 'Дзвінок 067 765 43 21' } })
    await chooseMarko(form)
    expect(titleField(form).value).toBe('Дзвінок 067 765 43 21')
    submit()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(api.calls[0]?.value).toMatchObject({ title: 'Дзвінок 067 765 43 21' })
  })

  // Тикет crm-pipedrive-look/79: недописанная подсказка сохраняется без тире и пробелов в конце.
  it.each([
    ['Анна — Марія', 'Вигадана-Тестова'],
    ['Анна', 'Вигадана —'],
  ])('подсказку не дописали: тире в самом имени «%s %s» остаётся', async (firstName, lastName) => {
    const { api, form } = await chooseNamed(firstName, lastName)
    expect(titleField(form).value).toBe(`${firstName} ${lastName} — `)
    submit()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(api.calls[0]?.value).toMatchObject({ title: `${firstName} ${lastName}` })
  })

  it.each([
    ['дописано', 'Марко Вигаданий — вебінар', 'Марко Вигаданий — вебінар'],
    ['стёрто, введено своё', '  Вебінар – весна ', 'Вебінар – весна'],
    ['своё с тире в конце — как введено', 'Вебінар — ', 'Вебінар —'],
    ['стёрт только пробел подсказки', 'Марко Вигаданий —', 'Марко Вигаданий'],
    ['стёрто тире подсказки', 'Марко Вигаданий ', 'Марко Вигаданий'],
  ])('%s: «%s» сохраняется как «%s»', async (_case, typed, saved) => {
    const { api, form } = await openDialog()
    await chooseMarko(form)
    fireEvent.change(titleField(form), { target: { value: typed } })
    expect(titleField(form).value).toBe(typed)
    submit()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(api.calls[0]?.value).toMatchObject({ title: saved })
  })

  it('дописали и стёрли до подсказки — как недописанная', async () => {
    const { api, form } = await openDialog()
    await chooseMarko(form)
    fireEvent.change(titleField(form), { target: { value: 'Марко Вигаданий — вебінар' } })
    fireEvent.change(titleField(form), { target: { value: 'Марко Вигаданий — ' } })
    submit()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(api.calls[0]?.value).toMatchObject({ title: 'Марко Вигаданий' })
  })

  it('стёрто всё — без названия сделка не создаётся', async () => {
    const { api, form } = await openDialog()
    await chooseMarko(form)
    fireEvent.change(titleField(form), { target: { value: ' ' } })
    submit()
    expect((await within(form).findByRole('alert')).textContent).toBe('Введіть назву угоди.')
    expect(api.calls).toEqual([])
  })

  it('окно из карточки контакта: подсказку не дописали — имя без тире', async () => {
    const api = fakeDealsApi()
    const contacts = fakeContactsApi()
    const queryClient = new QueryClient()
    const router = createAppRouter({
      history: createMemoryHistory({ initialEntries: [`/p/alpi/contacts/${CONTACT_ID}`] }),
      auth: fakeAuthApi(),
      projects: fakeProjectsApi(),
      deals: api,
      contacts,
      timeline: fakeTimelineApi(),
      queryClient,
    })
    render(
      <I18nextProvider i18n={createI18n('uk')}>
        <QueryClientProvider client={queryClient}>
          <CustomFieldsApiProvider api={fakeCustomFieldsApi()}>
            <MergesApiProvider api={fakeMergesApi({ contacts: () => contacts.contacts })}>
              <RegistrationsApiProvider api={fakeRegistrationsApi()}>
                <TasksApiProvider api={fakeTasksApi()}>
                  <RouterProvider router={router} />
                </TasksApiProvider>
              </RegistrationsApiProvider>
            </MergesApiProvider>
          </CustomFieldsApiProvider>
        </QueryClientProvider>
      </I18nextProvider>,
    )
    fireEvent.click(await screen.findByRole('button', { name: '+ Угода' }, { timeout: 5000 }))
    const form = await screen.findByRole('form', { name: 'Нова угода' })
    expect(titleField(form).value).toBe('Ірина Мельник — ')
    submit()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(api.calls[0]?.value).toMatchObject({ contactId: CONTACT_ID, title: 'Ірина Мельник' })
  })
})

// Тикет crm-pipedrive-look/58: поля окна на одной сетке — «Новий контакт» справа в строке
// подписи «Контакт», метки — закрытым выбором, все поля обычной высоты.
// Тикет crm-deals/21: обязательно только название.
describe('окно «Нова угода»: без контакта', { timeout: 20_000 }, () => {
  const typeTitle = (form: HTMLElement, value = 'Франшиза, запит') =>
    fireEvent.change(within(form).getByRole('textbox', { name: 'Назва' }), { target: { value } })
  const closed = () => waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

  it('только название: сделка создаётся без контакта и организации, об открытых сделках не спрашивали', async () => {
    const { api, form } = await openDialog()
    const openDeals = vi.spyOn(api, 'openDeals')
    typeTitle(form)
    submit()
    await closed()
    const [call] = api.calls
    expect(call?.value).toMatchObject({ title: 'Франшиза, запит' })
    expect(call?.value).not.toHaveProperty('contactId')
    expect(call?.value).not.toHaveProperty('contact')
    expect(call?.value).not.toHaveProperty('organizationId')
    // Сумму не ввели: 0 значил бы «указали ноль» (тикет crm-fields/11).
    expect(call?.value).not.toHaveProperty('amount')
    expect(api.deals[0]?.primaryContactId).toBeNull()
    expect(openDeals).not.toHaveBeenCalled()
  })

  it('имя набрали, а контакт не выбрали — причина в окне, сделка без него молча не создаётся', async () => {
    const { api, form } = await openDialog()
    typeTitle(form)
    const contact = within(form).getByRole('combobox', { name: 'Контакт' })
    fireEvent.change(contact, { target: { value: 'Мар' } })
    submit()
    expect((await within(form).findByRole('alert')).textContent).toBe(
      'Виберіть контакт зі списку або очистіть поле: угоду можна створити і без контакту.',
    )
    expect(api.calls).toEqual([])
    fireEvent.change(contact, { target: { value: '' } })
    submit()
    await closed()
    expect(api.deals[0]?.primaryContactId).toBeNull()
  })

  function withCity() {
    const api = fakeDealsApi()
    api.contactCustomFields = [
      fieldDef({
        groupId: 'contact-group',
        entity: 'contact',
        code: 'city',
        nameUk: 'Місто',
        required: { mode: 'always' },
      }),
    ]
    return api
  }

  it('поле нового контакта ввели и стёрли — сделка без контакта; введённое — нужно имя', async () => {
    const { api, form } = await openDialog({ api: withCity() })
    typeTitle(form)
    fireEvent.click(within(form).getByRole('button', { name: 'Новий контакт' }))
    const city = await within(form).findByRole('textbox', { name: 'Місто' })
    fireEvent.change(city, { target: { value: 'Львів' } })
    submit()
    expect((await within(form).findByRole('alert')).textContent).toBe(
      "Введіть ім'я нового контакту.",
    )
    expect(api.calls).toEqual([])

    // Пробелы — тоже пусто: так же их видит сервер.
    fireEvent.change(city, { target: { value: ' ' } })
    submit()
    await closed()
    expect(api.calls[0]?.value).not.toHaveProperty('contact')
    expect(api.deals[0]?.primaryContactId).toBeNull()
  })

  it('«Новий контакт» открыли и не заполнили — без контакта, даже с обязательным полем контакта', async () => {
    const { api, form } = await openDialog({ api: withCity() })
    typeTitle(form)
    fireEvent.click(within(form).getByRole('button', { name: 'Новий контакт' }))
    submit()
    await closed()
    expect(api.calls[0]?.value).not.toHaveProperty('contact')
    expect(api.calls[0]?.value).not.toHaveProperty('contactId')
  })

  it('у нового контакта введён только телефон — нужно имя, введённое не пропадает', async () => {
    const { api, form } = await openDialog()
    typeTitle(form)
    fireEvent.click(within(form).getByRole('button', { name: 'Новий контакт' }))
    fireEvent.change(within(form).getByLabelText('Телефон'), { target: { value: '067 123' } })
    submit()
    expect((await within(form).findByRole('alert')).textContent).toBe(
      "Введіть ім'я нового контакту.",
    )
    expect(api.calls).toEqual([])
  })
})

describe('окно «Нова угода»: одна сетка полей', { timeout: 20_000 }, () => {
  it('«Новий контакт» — в строке подписи «Контакт» и открывает поля нового контакта, как раньше', async () => {
    const { api, form } = await openDialog()
    const newContact = within(form).getByRole('button', { name: 'Новий контакт' })
    const row = newContact.closest('.new-deal__label-row') as HTMLElement
    expect(row.querySelector('.ui-field__label')?.textContent).toBe('Контакт')
    // Строка подписи — над полем поиска контакта, в том же поле формы.
    const search = within(form).getByRole('combobox', { name: 'Контакт' })
    expect(row.closest('.ui-field')?.contains(search)).toBe(true)

    fireEvent.click(newContact)
    expect(within(form).queryByRole('combobox', { name: 'Контакт' })).toBeNull()
    const firstName = within(form).getByRole('textbox', { name: "Ім'я" })
    // Вернуться к поиску — справа в строке подписи «Ім'я».
    const existing = within(form).getByRole('button', { name: 'Вибрати наявний контакт' })
    const firstNameRow = existing.closest('.new-deal__label-row')
    expect(firstNameRow?.querySelector('label')?.textContent).toBe("Ім'я")
    fireEvent.change(firstName, { target: { value: 'Ірина' } })
    fireEvent.change(within(form).getByRole('textbox', { name: 'Прізвище' }), {
      target: { value: 'Нова' },
    })
    submit()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(api.calls[0]?.value).toMatchObject({
      contact: { firstName: 'Ірина', lastName: 'Нова' },
    })
  })

  it('все поля — обычной высоты, «Організація» — поле формы с подписью поля', async () => {
    const { form } = await openDialog()
    await labelsField(form)
    expect(form.querySelector('.ui-input--sm, .ui-select--sm')).toBeNull()
    // Группа «Організація» — поле формы с подписью поля (legend без своих отступов, CSS окна).
    const organization = within(form).getByRole('group', { name: 'Організація' })
    expect(organization.className).toBe('ui-field new-deal__group')
    expect(organization.querySelector('legend')?.className).toBe('ui-field__label')
  })
})

/** CSS файла по пути от теста, без комментариев. */
function cssOf(relative: string): string {
  return readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8').replace(
    /\/\*[\s\S]*?\*\//g,
    '',
  )
}

/** Тело правила с селектором ровно `selector` (первое такое). */
function rule(css: string, selector: string): string {
  const found = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].find(
    (match) => (match[1] ?? '').trim().replace(/\s+/g, ' ') === selector,
  )?.[2]
  expect(found, selector).toBeDefined()
  return found ?? ''
}

// Тикет crm-pipedrive-look/66 (решение владельца 2026-12-07): подписи окна «Нова угода» — 13 px,
// жирность 600, цвет --ink, как в форме задачи; общая подпись поля дизайн-системы не меняется.
describe('окно «Нова угода»: подписи как в форме задачи', { timeout: 20_000 }, () => {
  it('правило окна — 13 px / 600 / --ink, общая .ui-field__label — прежние 14 px / 500', () => {
    const label = rule(cssOf('./new-deal-dialog.css'), '.new-deal .ui-field__label')
    expect(label).toMatch(/color:\s*var\(--ink\);/)
    expect(label).toMatch(/font-size:\s*13px;/)
    expect(label).toMatch(/font-weight:\s*600;/)
    // Высота строки подписи — прежняя, от 14 px: шаг полей сетки тикета 58 не меняется.
    expect(label).toMatch(/line-height:\s*calc\(var\(--fs-ui\) \* var\(--lh-body\)\);/)
    // Тот же стиль, что у подписей формы задачи (тикет 58).
    const task = rule(
      cssOf('../../components/task-form/task-form.css'),
      '.task-form__label, .task-form .ui-field__label',
    )
    expect(task).toMatch(/font-size:\s*13px;/)
    expect(task).toMatch(/font-weight:\s*600;/)
    const common = rule(cssOf('../../ui/ui.css'), '.ui-field__label')
    expect(common).toMatch(/font-size:\s*var\(--fs-ui\);/)
    expect(common).toMatch(/font-weight:\s*500;/)
  })

  it('подписи полей, legend «Організація» и подписи в строках с действием — под правилом окна', async () => {
    const { form } = await openDialog()
    await labelsField(form)
    expect(form.classList.contains('new-deal')).toBe(true)
    // Видимая подпись с этим текстом (скрытые подписи для читалки — не в счёт).
    const label = (text: string) =>
      Array.from(form.querySelectorAll('label, legend, span')).find(
        (element) => element.textContent === text && !element.closest('.visually-hidden'),
      )
    for (const text of ['Контакт', 'Організація', 'Мітки']) {
      expect(label(text)?.className, text).toBe('ui-field__label')
    }
    // Строка подписи «Ім'я» с «Вибрати наявний контакт» и обычные поля нового контакта.
    fireEvent.click(within(form).getByRole('button', { name: 'Новий контакт' }))
    for (const text of ["Ім'я", 'Прізвище']) {
      expect(label(text)?.className, text).toBe('ui-field__label')
    }
  })
})

describe('«Стан і дати» (тикет crm-deals/28)', () => {
  const type = (form: HTMLElement, label: string, value: string) =>
    fireEvent.change(within(form).getByLabelText(label), { target: { value } })
  const submit = () => fireEvent.click(screen.getByRole('button', { name: 'Створити угоду' }))
  const created = (api: FakeDealsApi) => api.calls.find((call) => call.action === 'create')?.value

  it('свёрнуто; без изменений в запросе нет ни статуса, ни дат', async () => {
    const { api, form } = await openDialog()
    const summary = await within(form).findByText('Стан і дати')
    expect((summary.closest('details') as HTMLDetailsElement).open).toBe(false)
    type(form, 'Назва', 'Звичайна')
    submit()
    await waitFor(() => expect(created(api)).toBeTruthy())
    for (const key of ['status', 'createdAt', 'wonAt', 'lostAt']) {
      expect(created(api)).not.toHaveProperty(key)
    }
  })

  it('сразу выигранная задним числом: статус и обе даты — моментами в поясе проекта', async () => {
    const { api, form } = await openDialog()
    fireEvent.click(await within(form).findByText('Стан і дати'))
    type(form, 'Назва', 'Минулий місяць')
    type(form, 'Дата створення', '2026-10-20T12:30')
    type(form, 'Стан', 'won')
    type(form, 'Дата виграшу', '2026-11-02T12:30')
    submit()
    await waitFor(() =>
      expect(created(api)).toMatchObject({
        status: 'won',
        createdAt: '2026-10-20T09:30:00.000Z',
        wonAt: '2026-11-02T10:30:00.000Z',
      }),
    )
  })

  it.each([
    ['won', 'Дата виграшу'],
    ['lost', 'Дата програшу'],
  ])(
    'недописанная дата в свёрнутом разделе (%s): раздел раскрыт, ошибка у поля, фокус в нём',
    async (status, label) => {
      const { api, form } = await openDialog()
      const summary = await within(form).findByText('Стан і дати')
      const section = summary.closest('details') as HTMLDetailsElement
      type(form, 'Назва', 'Недописана')
      type(form, 'Стан', status)
      const closing = within(form).getByLabelText(label)
      typePart(closing)
      expect(section.open).toBe(false)
      submit()
      await waitFor(() => expect(closing.getAttribute('aria-invalid')).toBe('true'))
      expect(section.open).toBe(true)
      expect(document.activeElement).toBe(closing)

      // Недописаны обе — фокус в первой по форме.
      section.open = false
      const since = within(form).getByLabelText('Дата створення')
      typePart(since)
      submit()
      await waitFor(() => expect(since.getAttribute('aria-invalid')).toBe('true'))
      expect(section.open).toBe(true)
      expect(document.activeElement).toBe(since)
      expect(created(api)).toBeUndefined()

      typeWhole(since, '2026-10-20T12:30')
      typeWhole(closing, '2026-11-02T12:30')
      submit()
      await waitFor(() =>
        expect(created(api)).toMatchObject({ status, createdAt: '2026-10-20T09:30:00.000Z' }),
      )
    },
  )

  it('сразу выигранная требует полей с правилом «при виграші», открытая — нет', async () => {
    const api = fakeDealsApi()
    api.customFields = [
      fieldDef({
        groupId: 'g',
        code: 'contract',
        nameUk: 'Договір',
        required: { mode: 'stages', stages: [{ pipelineId: PIPELINE_ID, stageId: null }] },
      }),
    ]
    const { form } = await openDialog({ api })
    await within(form).findByText('Стан і дати')
    type(form, 'Назва', 'З договором')
    expect(within(form).queryByRole('textbox', { name: 'Договір' })).toBeNull()
    type(form, 'Стан', 'won')
    const contract = await within(form).findByRole('textbox', { name: 'Договір' })
    submit()
    expect(await within(form).findByText('Заповніть поле.')).toBeTruthy()
    expect(created(api)).toBeUndefined()
    fireEvent.change(contract, { target: { value: '№ 7' } })
    submit()
    await waitFor(() =>
      expect(created(api)).toMatchObject({ status: 'won', custom: { contract: '№ 7' } }),
    )
  })

  it('проигранная: обязательная причина ждёт выбора, затем уходит с датой и комментарием', async () => {
    const api = fakeDealsApi()
    api.reasonRequired = true
    const { form } = await openDialog({ api })
    fireEvent.click(await within(form).findByText('Стан і дати'))
    type(form, 'Назва', 'Програна')
    type(form, 'Стан', 'lost')
    const reason = await within(form).findByRole('combobox', { name: 'Причина програшу' })
    submit()
    expect((await within(form).findByRole('alert')).textContent).toBe(
      'Виберіть причину програшу зі списку.',
    )
    expect(created(api)).toBeUndefined()
    fireEvent.change(reason, { target: { value: 'Переїхав' } })
    fireEvent.mouseDown(await within(form).findByRole('option', { name: 'Інша причина: Переїхав' }))
    type(form, 'Дата програшу', '2026-11-02T12:30')
    type(form, "Коментар (необов'язково)", 'Навесні')
    submit()
    await waitFor(() =>
      expect(created(api)).toMatchObject({
        status: 'lost',
        lostAt: '2026-11-02T10:30:00.000Z',
        lostReasonText: 'Переїхав',
        lostComment: 'Навесні',
      }),
    )
  })

  it('без права менять сделки раздела нет', async () => {
    const api = fakeDealsApi()
    api.me.permissions.actions.deals = ['view', 'create']
    const { form } = await openDialog({ api })
    await within(form).findByRole('button', { name: /^Мітки / })
    expect(within(form).queryByText('Стан і дати')).toBeNull()
  })
})

describe('«Показати всі поля» (тикет crm-deals/31)', { timeout: 20_000 }, () => {
  const sent = (api: FakeDealsApi) => api.calls.find((call) => call.action === 'create')?.value
  const set = (field: HTMLElement, value: string) => fireEvent.change(field, { target: { value } })
  const more = (form: HTMLElement) =>
    fireEvent.click(within(form).getByRole('button', { name: 'Показати всі поля' }))
  const less = (form: HTMLElement) =>
    fireEvent.click(within(form).getByRole('button', { name: 'Показати менше полів' }))

  async function addProduct(form: HTMLElement, name = 'Курс') {
    fireEvent.focus(await within(form).findByRole('combobox', { name: 'Додати товар' }))
    fireEvent.mouseDown(await within(form).findByRole('option', { name: new RegExp(`^${name}`) }))
    const lines = await within(form).findAllByRole('group', { name: `Рядок «${name}»` })
    return lines.at(-1) as HTMLElement
  }
  const openTerms = (line: HTMLElement) =>
    fireEvent.click(within(line).getByRole('button', { name: /^Знижка, податок, примітка/ }))

  /** Окно с необязательными своими полями: сделки (в воронке, вне её, только чтение) и контакта. */
  function apiWithFields(): FakeDealsApi {
    const api = fakeDealsApi()
    api.customFields = [
      fieldDef({ groupId: 'g', code: 'source', nameUk: 'Джерело', required: { mode: 'always' } }),
      fieldDef({ groupId: 'g', code: 'note', nameUk: 'Нотатка' }),
      fieldDef({ groupId: 'g', code: 'budget', nameUk: 'Бюджет', type: 'number' }),
      fieldDef({ groupId: 'g', code: 'other', nameUk: 'Інша воронка', pipelines: ['p-2'] }),
      fieldDef({ groupId: 'g-read', code: 'contract', nameUk: 'Договір' }),
    ]
    api.contactCustomFields = [
      fieldDef({ groupId: 'c', entity: 'contact', code: 'hobby', nameUk: 'Хобі' }),
    ]
    api.me.permissions.fieldGroups['g-read'] = 'read'
    return api
  }

  it('свёрнуто: прежние поля и обязательные; раскрыто: email, телефоны, товары, свои поля роли', async () => {
    const { form } = await openDialog({ api: apiWithFields() })
    const toggle = await within(form).findByRole('button', { name: 'Показати всі поля' })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(within(form).getByLabelText('Джерело *')).toBeTruthy()
    expect(within(form).getByLabelText('Очікувана дата закриття')).toBeTruthy()
    expect(within(form).queryByLabelText('Нотатка')).toBeNull()
    expect(within(form).queryByRole('combobox', { name: 'Додати товар' })).toBeNull()

    more(form)
    expect(within(form).getByLabelText('Нотатка')).toBeTruthy()
    expect(within(form).getByLabelText('Бюджет')).toBeTruthy()
    expect(within(form).getAllByLabelText(/^Джерело/)).toHaveLength(1)
    // Поле другой воронки и группы «только чтение»: заполнить их здесь нельзя.
    expect(within(form).queryByLabelText('Інша воронка')).toBeNull()
    expect(within(form).queryByLabelText('Договір')).toBeNull()
    expect(within(form).getByRole('combobox', { name: 'Додати товар' })).toBeTruthy()
    // Поля контакта — только у нового.
    expect(within(form).queryByLabelText('Email')).toBeNull()
    fireEvent.click(within(form).getByRole('button', { name: 'Новий контакт' }))
    expect(within(form).getByLabelText('Email')).toBeTruthy()
    expect(within(form).getByLabelText('Хобі')).toBeTruthy()
    less(form)
    expect(within(form).queryByLabelText('Нотатка')).toBeNull()
  })

  it('всё заполненное уходит одним запросом, в том числе после «Показати менше полів»', async () => {
    const { api, form } = await openDialog({ api: apiWithFields() })
    fireEvent.click(within(form).getByRole('button', { name: 'Новий контакт' }))
    set(within(form).getByRole('textbox', { name: "Ім'я" }), 'Ірина')
    set(within(form).getByLabelText('Телефон'), '067 555 44 33')
    set(await within(form).findByLabelText('Джерело *'), 'Сайт')
    more(form)
    fireEvent.click(within(form).getByRole('button', { name: '+ Телефон' }))
    set(within(form).getAllByLabelText('Телефон')[1] as HTMLElement, '032 212 34 56')
    set(within(form).getByLabelText('Email'), 'iryna@example.com')
    fireEvent.click(within(form).getByRole('button', { name: '+ Email' }))
    set(within(form).getAllByLabelText('Email')[1] as HTMLElement, 'shkola@example.com')
    set(within(form).getByLabelText('Хобі'), 'Шахи')
    set(within(form).getByLabelText('Нотатка'), 'Передзвонити')

    const line = await addProduct(form)
    set(within(line).getByLabelText('Кількість'), '1,5')
    openTerms(line)
    set(within(line).getByLabelText('Знижка'), '10')
    set(within(line).getByLabelText('Податок, %'), '20')
    set(within(line).getByLabelText('Як рахувати податок'), 'exclusive')
    set(within(line).getByLabelText('Примітка'), 'Подарунок')
    // 1,5 × 100 − 10 % + 20 % = 162.
    expect(within(form).getByTestId('products-total').textContent).toBe('162\u00a0€')
    fireEvent.click(within(form).getByRole('button', { name: 'Підставити' }))
    expect((within(form).getByLabelText('Сума') as HTMLInputElement).value).toBe('162')
    expect(within(form).queryByRole('button', { name: 'Підставити' })).toBeNull()
    set(within(await addProduct(form)).getByLabelText('Ціна'), '80')

    less(form)
    submit()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(sent(api)).toMatchObject({
      amount: 162,
      contact: {
        phones: ['067 555 44 33', '032 212 34 56'],
        emails: ['iryna@example.com', 'shkola@example.com'],
        custom: { hobby: 'Шахи' },
      },
      custom: { source: 'Сайт', note: 'Передзвонити' },
      products: [
        {
          productId: api.catalogue[0]?.id,
          quantity: 1.5,
          discount: 10,
          discountType: 'percentage',
          tax: 20,
          taxMethod: 'exclusive',
          comment: 'Подарунок',
        },
        { productId: api.catalogue[0]?.id, quantity: 1, unitPrice: 80 },
      ],
    })
    const [first] = (sent(api) as { products: object[] }).products
    expect(first).not.toHaveProperty('unitPrice')
  })

  it('пустые необязательные поля не отправляются', async () => {
    const { api, form } = await openDialog()
    await within(form).findByRole('button', { name: 'Показати всі поля' })
    more(form)
    set(within(form).getByLabelText('Назва'), 'Лише назва')
    submit()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    for (const key of ['products', 'custom', 'contact']) {
      expect(sent(api)).not.toHaveProperty(key)
    }
  })

  it('отказ по строке товара — у неё; введённое остаётся, исправленная сделка создаётся', async () => {
    const { api, form } = await openDialog()
    await within(form).findByRole('button', { name: 'Показати всі поля' })
    more(form)
    set(within(form).getByLabelText('Назва'), 'З товарами')
    await addProduct(form)
    const second = await addProduct(form)
    openTerms(second)
    set(within(second).getByLabelText('Знижка'), '5')
    less(form)
    api.failNext = new DealsApiError(422, 'DISCOUNT_TOO_LARGE', { path: 'products.1.discount' })
    submit()
    // Блок раскрылся сам, фокус — на поле с ошибкой.
    const lines = await within(form).findAllByRole('group', { name: 'Рядок «Курс»' })
    expect(within(lines[0] as HTMLElement).queryByRole('alert')).toBeNull()
    expect(within(lines[1] as HTMLElement).getByRole('alert').textContent).toBe(
      'Знижка більша за суму рядка.',
    )
    const discount = within(lines[1] as HTMLElement).getByLabelText('Знижка') as HTMLInputElement
    expect(discount.value).toBe('5')
    await waitFor(() => expect(document.activeElement).toBe(discount))
    expect((within(form).getByLabelText('Назва') as HTMLInputElement).value).toBe('З товарами')

    set(discount, '4')
    expect(within(form).queryByRole('alert')).toBeNull()
    submit()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(api.deals).toHaveLength(1 + fakeDealsApi().deals.length)
  })

  it('ошибка в поле товара, email, телефоне и своём поле видна до запроса', async () => {
    const { api, form } = await openDialog({ api: apiWithFields() })
    fireEvent.click(within(form).getByRole('button', { name: 'Новий контакт' }))
    set(within(form).getByRole('textbox', { name: "Ім'я" }), 'Ірина')
    set(await within(form).findByLabelText('Джерело *'), 'Сайт')
    more(form)
    set(within(form).getByLabelText('Email'), 'iryna')
    less(form)
    submit()
    const email = await within(form).findByLabelText('Email')
    await waitFor(() => expect(document.activeElement).toBe(email))
    expect(within(form).getByRole('alert').textContent).toBe('Не схоже на email.')
    set(email, 'iryna@example.com')

    // Цены в долларах в каталоге нет.
    set(within(form).getByLabelText('Валюта'), 'USD')
    const line = await addProduct(form)
    set(within(form).getByLabelText('Бюджет'), 'багато')
    submit()
    expect(within(line).getByRole('alert').textContent).toBe(
      'У каталозі немає ціни в USD — введіть ціну.',
    )
    expect(within(form).getByLabelText('Бюджет').getAttribute('aria-invalid')).toBe('true')
    expect(within(form).getByText('Перевірте позначені поля.')).toBeTruthy()
    expect(sent(api)).toBeUndefined()

    set(within(line).getByLabelText('Ціна'), '110')
    set(within(form).getByLabelText('Бюджет'), '500')
    submit()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(sent(api)).toMatchObject({
      contact: { emails: ['iryna@example.com'] },
      custom: { source: 'Сайт', budget: 500 },
      products: [{ quantity: 1, unitPrice: 110 }],
    })
  })

  it.each([
    [
      'uk',
      'Показати всі поля',
      'Показати менше полів',
      'Додати товар',
      'Назва',
      'Оберіть товар зі',
    ],
    [
      'ru',
      'Показать все поля',
      'Показать меньше полей',
      'Добавить товар',
      'Заголовок',
      'Выберите товар из',
    ],
  ] as const)(
    'товар набран, но не выбран: сделка не создаётся, подсказка — у поля (%s)',
    async (language, open, close, add, title, hint) => {
      const { api, form } = await openDialog({ language })
      fireEvent.click(await within(form).findByRole('button', { name: open }))
      set(within(form).getByLabelText(title), 'З товаром')
      set(await within(form).findByRole('combobox', { name: add }), 'Кур')
      // Свёрнутый блок набранное не теряет: отказ его раскрывает.
      fireEvent.click(within(form).getByRole('button', { name: close }))
      fireEvent.submit(form)
      const picker = (await within(form).findByRole('combobox', { name: add })) as HTMLInputElement
      expect(picker.value).toBe('Кур')
      expect(picker.getAttribute('aria-invalid')).toBe('true')
      const note = document.getElementById(picker.getAttribute('aria-describedby') ?? '')
      expect(note?.textContent).toContain(hint)
      await waitFor(() => expect(document.activeElement).toBe(picker))
      expect(sent(api)).toBeUndefined()

      fireEvent.mouseDown(await within(form).findByRole('option', { name: /^Курс/ }))
      expect(picker.value).toBe('')
      expect(picker.getAttribute('aria-invalid')).toBeNull()
      fireEvent.submit(form)
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      expect(sent(api)).toMatchObject({ products: [{ productId: api.catalogue[0]?.id }] })
    },
  )

  it('набранный товар стёрли — сделка создаётся без товаров', async () => {
    const { api, form } = await openDialog()
    fireEvent.click(await within(form).findByRole('button', { name: 'Показати всі поля' }))
    set(within(form).getByLabelText('Назва'), 'Без товару')
    const picker = await within(form).findByRole('combobox', { name: 'Додати товар' })
    set(picker, 'немає такого')
    submit()
    expect(picker.getAttribute('aria-invalid')).toBe('true')
    set(picker, ' ')
    expect(picker.getAttribute('aria-invalid')).toBeNull()
    submit()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(sent(api)).not.toHaveProperty('products')
  })

  it('отказ API по второму телефону — у него', async () => {
    const { api, form } = await openDialog()
    fireEvent.click(within(form).getByRole('button', { name: 'Новий контакт' }))
    set(within(form).getByRole('textbox', { name: "Ім'я" }), 'Ірина')
    more(form)
    fireEvent.click(within(form).getByRole('button', { name: '+ Телефон' }))
    const phones = within(form).getAllByLabelText('Телефон')
    set(phones[1] as HTMLElement, '032 212 34 56')
    api.failNext = new DealsApiError(422, 'INVALID_PHONE', { path: 'phones.0' })
    submit()
    // Первое поле пустое и не уходило: `phones.0` запроса — вторая строка окна.
    await waitFor(() => expect(phones[1]?.getAttribute('aria-invalid')).toBe('true'))
    expect(phones[0]?.getAttribute('aria-invalid')).toBeNull()
  })

  it('без права менять сделки товаров нет', async () => {
    const api = fakeDealsApi()
    api.me.permissions.actions.deals = ['view', 'create']
    const { form } = await openDialog({ api })
    await within(form).findByRole('button', { name: /^Мітки / })
    // Показать нечего: ни прав на товары, ни своих полей, ни нового контакта.
    expect(within(form).queryByRole('button', { name: 'Показати всі поля' })).toBeNull()
    fireEvent.click(within(form).getByRole('button', { name: 'Новий контакт' }))
    more(form)
    expect(within(form).getByLabelText('Email')).toBeTruthy()
    expect(within(form).queryByRole('combobox', { name: 'Додати товар' })).toBeNull()
  })

  it('архивного товара в списке нет; строка убирается; тексты ru, нарушений axe нет', async () => {
    const api = fakeDealsApi()
    const [course] = api.catalogue
    if (!course) throw new Error('нет товара')
    api.catalogue.push({ ...course, id: 'old', name: 'Старий', archivedAt: '2026-11-02T00:00:00Z' })
    const { form } = await openDialog({ api, language: 'ru' })
    fireEvent.click(await within(form).findByRole('button', { name: 'Показать все поля' }))
    fireEvent.click(within(form).getByRole('button', { name: 'Новый контакт' }))
    const picker = await within(form).findByRole('combobox', { name: 'Добавить товар' })
    fireEvent.focus(picker)
    await within(form).findByRole('option', { name: /^Курс/ })
    expect(within(form).queryByRole('option', { name: /Старий/ })).toBeNull()
    fireEvent.keyDown(picker, { key: 'ArrowDown' })
    fireEvent.keyDown(picker, { key: 'Enter' })
    expect(within(form).getAllByRole('group', { name: 'Строка «Курс»' })).toHaveLength(1)
    expect(await axeViolations(form)).toEqual([])
    fireEvent.click(within(form).getByRole('button', { name: 'Убрать Курс' }))
    expect(within(form).queryByRole('group', { name: 'Строка «Курс»' })).toBeNull()
  })

  // Тикет crm-deals/34.
  describe('анкета нового контакта и участники', () => {
    const SECOND = '00000000-0000-4000-9400-000000000003'
    const MARKO = '00000000-0000-4000-9400-000000000002'

    /** Кроме Марко — «Олена Приклад». */
    function apiWithPeople(): FakeDealsApi {
      const api = fakeDealsApi()
      api.contacts.push({
        id: SECOND,
        firstName: 'Олена',
        lastName: 'Приклад',
        phones: [],
        organizationId: null,
      })
      return api
    }
    const personSearch = (form: HTMLElement) =>
      within(form).getByRole('combobox', { name: 'Знайти контакт' }) as HTMLInputElement
    async function addPerson(form: HTMLElement, text: string, role?: string) {
      set(personSearch(form), text)
      fireEvent.mouseDown(await within(form).findByRole('option', { name: new RegExp(text) }))
      const row = await within(form).findByRole('group', { name: new RegExp(`^Роль: ${text}`) })
      const field = within(row).getByLabelText('Роль') as HTMLInputElement
      if (role !== undefined) set(field, role)
      return field
    }
    const newContact = (form: HTMLElement) => {
      fireEvent.click(within(form).getByRole('button', { name: 'Новий контакт' }))
      set(within(form).getByRole('textbox', { name: "Ім'я" }), 'Ірина')
    }

    it('должность, день рождения, язык и участники уходят одним запросом, в том числе свёрнутые', async () => {
      const { api, form } = await openDialog({ api: apiWithPeople() })
      await within(form).findByRole('button', { name: 'Показати всі поля' })
      expect(within(form).queryByLabelText('Посада')).toBeNull()
      expect(within(form).queryByRole('combobox', { name: 'Знайти контакт' })).toBeNull()
      more(form)
      // Контакт ещё не новый — анкеты нет, участники есть.
      expect(within(form).queryByLabelText('Посада')).toBeNull()
      newContact(form)
      set(within(form).getByLabelText('Посада'), ' Директорка ')
      set(within(form).getByLabelText('День народження'), '1990-05-17')
      await within(form).findByRole('option', { name: 'Російська' })
      set(within(form).getByLabelText('Мова спілкування'), 'ru')
      await addPerson(form, 'Олена', ' Бухгалтер ')
      expect(personSearch(form).value).toBe('')
      await addPerson(form, 'Марко')
      less(form)
      submit()
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      expect(api.calls.filter((call) => call.action === 'create')).toHaveLength(1)
      expect(sent(api)).toMatchObject({
        contact: {
          firstName: 'Ірина',
          jobTitle: 'Директорка',
          birthday: '1990-05-17',
          language: 'ru',
        },
      })
      expect((sent(api) as { participants: unknown }).participants).toEqual([
        { contactId: SECOND, role: 'Бухгалтер' },
        { contactId: MARKO },
      ])
    })

    it('пустая анкета и никого в участниках — этих полей в запросе нет', async () => {
      const { api, form } = await openDialog()
      await within(form).findByRole('button', { name: 'Показати всі поля' })
      more(form)
      newContact(form)
      submit()
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      expect(sent(api)).not.toHaveProperty('participants')
      expect((sent(api) as { contact: object }).contact).toEqual({
        firstName: 'Ірина',
        lastName: null,
        phones: [],
      })
    })

    it('введена только должность — это новый контакт: без имени сделка молча его не теряет', async () => {
      const { api, form } = await openDialog()
      fireEvent.click(within(form).getByRole('button', { name: 'Новий контакт' }))
      more(form)
      set(within(form).getByLabelText('Назва'), 'Без імені')
      for (const [label, value] of [
        ['Посада', 'Директорка'],
        ['День народження', '1990-05-17'],
      ] as const) {
        set(within(form).getByLabelText(label), value)
        submit()
        expect(within(form).getByRole('alert').textContent).toMatch(/ім.я/i)
        expect(sent(api)).toBeUndefined()
        set(within(form).getByLabelText(label), '')
      }
    })

    it('неверный день рождения — ошибка у поля, введённое на месте, после правки сделка создаётся', async () => {
      const { api, form } = await openDialog({ api: apiWithPeople() })
      await within(form).findByRole('button', { name: 'Показати всі поля' })
      more(form)
      newContact(form)
      set(within(form).getByLabelText('Посада'), 'Директорка')
      set(within(form).getByLabelText('День народження'), '0026-05-17')
      await addPerson(form, 'Олена', 'Платник')
      less(form)
      submit()
      const birthday = (await within(form).findByLabelText('День народження')) as HTMLInputElement
      expect(birthday.value).toBe('0026-05-17')
      const note = () => document.getElementById(birthday.getAttribute('aria-describedby') ?? '')
      expect(note()?.textContent).toBe('Рік має бути від 1800 до 2999.')
      await waitFor(() => expect(document.activeElement).toBe(birthday))
      expect((within(form).getByLabelText('Посада') as HTMLInputElement).value).toBe('Директорка')
      expect((within(form).getByLabelText('Роль') as HTMLInputElement).value).toBe('Платник')
      expect(sent(api)).toBeUndefined()

      set(birthday, '1990-05-17')
      expect(note()).toBeNull()
      submit()
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      expect(sent(api)).toMatchObject({ contact: { birthday: '1990-05-17' } })
    })

    it.each([
      [
        'День народження',
        new DealsApiError(400, 'INVALID_CONTACT', { path: 'birthday' }),
        'Перевірте поле «день народження».',
      ],
      [
        'Посада',
        new DealsApiError(400, 'INVALID_CONTACT', { path: 'jobTitle' }),
        'Перевірте поле «посада».',
      ],
      [
        'Мова спілкування',
        new DealsApiError(422, 'CONTACT_LANGUAGE_ARCHIVED', { path: 'language' }),
        'Ця мова в архіві — оберіть іншу.',
      ],
    ])('отказ API по полю «%s» — у него, блок раскрывается', async (label, failure, text) => {
      const { api, form } = await openDialog()
      newContact(form)
      api.failNext = failure
      submit()
      const field = await within(form).findByLabelText(label)
      await waitFor(() => expect(field.getAttribute('aria-invalid')).toBe('true'))
      expect(
        document.getElementById(field.getAttribute('aria-describedby') ?? '')?.textContent,
      ).toBe(text)
    })

    it('язык убрали в архив при открытом окне: его больше не предлагают и не отправляют', async () => {
      const valueLists = fakeValueListsApi()
      const { api, form } = await openDialog({ valueLists })
      newContact(form)
      more(form)
      await within(form).findByRole('option', { name: 'Російська' })
      const field = within(form).getByLabelText('Мова спілкування') as HTMLSelectElement
      set(field, 'ru')
      const russian = valueLists.values.contactLanguages.find((value) => value.code === 'ru')
      if (!russian) throw new Error('нет языка в справочнике')
      russian.archivedAt = '2026-12-25T10:00:00.000Z'
      api.failNext = new DealsApiError(422, 'CONTACT_LANGUAGE_ARCHIVED', { path: 'language' })
      submit()
      await waitFor(() =>
        expect(within(form).queryByRole('option', { name: 'Російська' })).toBeNull(),
      )
      expect(field.value).toBe('')
      expect(field.getAttribute('aria-invalid')).toBe('true')
      submit()
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      // Первый запрос — тот, что отказан.
      const requests = api.calls.filter((call) => call.action === 'create')
      expect(requests).toHaveLength(2)
      const second = requests[1]?.value as { contact: object } | undefined
      expect(second?.contact).toBeDefined()
      expect(second?.contact).not.toHaveProperty('language')
    })

    it('основной контакт и уже выбранный не предлагаются; участника убирают до сохранения', async () => {
      const { api, form } = await openDialog({ api: apiWithPeople() })
      await chooseMarko(form)
      more(form)
      set(personSearch(form), 'Мар')
      expect(await within(form).findByText('Нічого не знайдено.')).toBeTruthy()
      await addPerson(form, 'Олена')
      set(personSearch(form), 'Оле')
      expect(await within(form).findByText('Нічого не знайдено.')).toBeTruthy()
      set(personSearch(form), '')
      fireEvent.click(within(form).getByRole('button', { name: 'Прибрати Олена Приклад' }))
      expect(within(form).queryByRole('group', { name: /^Роль:/ })).toBeNull()
      submit()
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      expect(sent(api)).not.toHaveProperty('participants')
    })

    it('основным выбрали того, кто уже участник, — ошибка у него, запрос не уходит', async () => {
      const { api, form } = await openDialog({ api: apiWithPeople() })
      await within(form).findByRole('button', { name: 'Показати всі поля' })
      more(form)
      await addPerson(form, 'Олена')
      const marko = await addPerson(form, 'Марко')
      less(form)
      await chooseMarko(form)
      submit()
      expect(marko.isConnected).toBe(false)
      const row = await within(form).findByRole('group', { name: 'Роль: Марко Вигаданий' })
      const field = within(row).getByLabelText('Роль')
      expect(field.getAttribute('aria-invalid')).toBe('true')
      expect(
        document.getElementById(field.getAttribute('aria-describedby') ?? '')?.textContent,
      ).toBe('Це основний контакт угоди.')
      await waitFor(() => expect(document.activeElement).toBe(field))
      expect(sent(api)).toBeUndefined()

      fireEvent.click(within(form).getByRole('button', { name: 'Прибрати Марко Вигаданий' }))
      submit()
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      expect(sent(api)).toMatchObject({ contactId: MARKO, participants: [{ contactId: SECOND }] })
    })

    it('отказ API по участнику — у его строки; введённое остаётся', async () => {
      const { api, form } = await openDialog({ api: apiWithPeople() })
      await within(form).findByRole('button', { name: 'Показати всі поля' })
      more(form)
      set(within(form).getByLabelText('Назва'), 'З учасниками')
      await addPerson(form, 'Олена')
      await addPerson(form, 'Марко', 'Платник')
      less(form)
      api.failNext = new DealsApiError(404, 'CONTACT_NOT_FOUND', {
        path: 'participants.1.contactId',
      })
      submit()
      const row = await within(form).findByRole('group', { name: 'Роль: Марко Вигаданий' })
      const field = within(row).getByLabelText('Роль') as HTMLInputElement
      expect(field.value).toBe('Платник')
      expect(
        within(form)
          .getAllByRole('alert')
          .map((alert) => alert.textContent),
      ).toEqual(['Контакт не знайдено.'])
      expect(field.getAttribute('aria-invalid')).toBe('true')
      expect((within(form).getByLabelText('Назва') as HTMLInputElement).value).toBe('З учасниками')
      fireEvent.click(within(form).getByRole('button', { name: 'Прибрати Марко Вигаданий' }))
      expect(within(form).queryByRole('alert')).toBeNull()
      submit()
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    })

    it.each([
      ['uk', 'Показати всі поля', 'Показати менше полів', 'Знайти контакт', 'Назва', 'Оберіть'],
      [
        'ru',
        'Показать все поля',
        'Показать меньше полей',
        'Найти контакт',
        'Заголовок',
        'Выберите',
      ],
    ] as const)(
      'участник набран, но не выбран: сделка не создаётся, подсказка — у поля (%s)',
      async (language, open, close, find, title, hint) => {
        const { api, form } = await openDialog({ language })
        fireEvent.click(await within(form).findByRole('button', { name: open }))
        set(within(form).getByLabelText(title), 'З учасником')
        set(within(form).getByRole('combobox', { name: find }), 'Мар')
        fireEvent.click(within(form).getByRole('button', { name: close }))
        fireEvent.submit(form)
        const picker = (await within(form).findByRole('combobox', {
          name: find,
        })) as HTMLInputElement
        expect(picker.value).toBe('Мар')
        expect(picker.getAttribute('aria-invalid')).toBe('true')
        const note = document.getElementById(picker.getAttribute('aria-describedby') ?? '')
        expect(note?.textContent).toContain(hint)
        expect(sent(api)).toBeUndefined()
        set(picker, '')
        expect(picker.getAttribute('aria-invalid')).toBeNull()
        fireEvent.submit(form)
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
        expect(sent(api)).not.toHaveProperty('participants')
      },
    )

    it('без права менять сделки участников нет, анкета контакта есть', async () => {
      const api = fakeDealsApi()
      api.me.permissions.actions.deals = ['view', 'create']
      const { form } = await openDialog({ api })
      await within(form).findByRole('button', { name: /^Мітки / })
      fireEvent.click(within(form).getByRole('button', { name: 'Новий контакт' }))
      more(form)
      expect(within(form).getByLabelText('Посада')).toBeTruthy()
      expect(within(form).queryByRole('combobox', { name: 'Знайти контакт' })).toBeNull()
    })

    it('нарушений axe нет: анкета, участник, его ошибка', async () => {
      const { api, form } = await openDialog({ api: apiWithPeople() })
      newContact(form)
      more(form)
      await within(form).findByRole('option', { name: 'Українська' })
      await addPerson(form, 'Олена')
      api.failNext = new DealsApiError(403, 'PERMISSION_DENIED', {
        path: 'participants.0.contactId',
      })
      submit()
      expect((await within(form).findByRole('alert')).textContent).toBe('Немає права на цю дію.')
      expect(await axeViolations(form)).toEqual([])
    })
  })
})
