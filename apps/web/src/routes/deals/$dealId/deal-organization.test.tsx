import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { describe, expect, it } from 'vitest'
import {
  type FakeContactsApi,
  fakeContactsApi,
} from '../../../components/contact-form/fake-contacts-api.ts'
import { CustomFieldsApiProvider } from '../../../components/custom-fields/custom-fields-api.tsx'
import { fakeCustomFieldsApi } from '../../../components/custom-fields/fake-custom-fields-api.ts'
import { DealLabelsApiProvider } from '../../../components/deal-labels/deal-labels-api.tsx'
import { fakeDealLabelsApi } from '../../../components/deal-labels/fake-deal-labels-api.ts'
import { axeViolations } from '../../../components/filter-menu/axe.ts'
import { ContactsApiProvider } from '../../../components/organization-form/contacts-api-context.tsx'
import { fakeProjectsApi } from '../../../components/project-switcher/fake-projects-api.ts'
import { fakeTasksApi } from '../../../components/task-form/fake-tasks-api.ts'
import { TasksApiProvider } from '../../../components/task-form/tasks-api-context.tsx'
import { fakeTimelineApi } from '../../../components/timeline/fake-timeline-api.ts'
import { createI18n, type Language } from '../../../i18n/index.ts'
import { createAppRouter } from '../../../router.tsx'
import { fakeAuthApi } from '../../auth/fake-auth-api.ts'
import { fakeDealsApi } from '../fake-deals-api.ts'
import { DealCardApiError, type DealChange } from './deal-card-api.ts'
import {
  DEAL_ID,
  type FakeDealCardApi,
  fakeDealCardApi,
  ORGANIZATION_ID,
  OTHER_USER_ID,
  sampleDeal,
} from './fake-deal-card-api.ts'
import { DealMergesApiProvider } from './merge/deal-merges-api.tsx'
import { fakeDealMergesApi } from './merge/fake-deal-merges-api.ts'
import { fakeRegistrationsApi } from './registrations/fake-registrations-api.ts'
import { RegistrationsApiProvider } from './registrations/registrations-api.tsx'

// Организация сделки в карточке (тикет crm-pipedrive-look/71): выбрать, сменить и снять в
// «Підсумку» и «Заповніть». Настоящее дерево маршрутов, подставные API.

const NEW_ID = '00000000-0000-4000-9200-0000000000d2'
const NEW_NAME = 'Вигадана школа'
const OLD_NAME = 'Студія Мельник'

interface Card {
  api: FakeDealCardApi
  /** Тела запросов изменения сделки по порядку. */
  sent: DealChange[]
  /** Тексты поиска организаций по порядку. */
  searches: string[]
  contacts: FakeContactsApi
  /** Сколько раз прочитана лента сделки. */
  timelineReads: () => number
  /** Перечитать всё, как при возврате в окно браузера. */
  refetch: () => void
}

async function renderCard({
  api = fakeDealCardApi(),
  language = 'uk',
}: {
  api?: FakeDealCardApi
  language?: Language
} = {}): Promise<Card> {
  api.organizations.push({
    id: NEW_ID,
    name: NEW_NAME,
    address: null,
    website: null,
    custom: {},
  })
  const sent: DealChange[] = []
  const update = api.update
  api.update = (projectId, dealId, change) => {
    sent.push(change)
    return update(projectId, dealId, change)
  }
  const contacts = fakeContactsApi({ contacts: [] })
  contacts.organizations = api.organizations
  // Организацию читают оба клиента с одним ключом кэша (блок «Контакт») — ответ у них один.
  contacts.organization = api.organization
  const searches: string[] = []
  const search = contacts.searchOrganizations
  contacts.searchOrganizations = (projectId, query) => {
    searches.push(query)
    return search(projectId, query)
  }
  const timeline = fakeTimelineApi([])
  let reads = 0
  const page = timeline.page
  timeline.page = (...args) => {
    reads += 1
    return page(...args)
  }
  const queryClient = new QueryClient()
  const router = createAppRouter({
    history: createMemoryHistory({ initialEntries: [`/p/alpi/deals/${DEAL_ID}`] }),
    auth: fakeAuthApi(),
    projects: fakeProjectsApi(),
    deals: fakeDealsApi(),
    dealCard: api,
    timeline,
    queryClient,
  })
  render(
    <I18nextProvider i18n={createI18n(language)}>
      <QueryClientProvider client={queryClient}>
        <CustomFieldsApiProvider api={fakeCustomFieldsApi()}>
          <ContactsApiProvider api={contacts}>
            <DealMergesApiProvider api={fakeDealMergesApi({ cards: api })}>
              <RegistrationsApiProvider api={fakeRegistrationsApi()}>
                <TasksApiProvider api={fakeTasksApi()}>
                  <DealLabelsApiProvider api={fakeDealLabelsApi()}>
                    <RouterProvider router={router} />
                  </DealLabelsApiProvider>
                </TasksApiProvider>
              </RegistrationsApiProvider>
            </DealMergesApiProvider>
          </ContactsApiProvider>
        </CustomFieldsApiProvider>
      </QueryClientProvider>
    </I18nextProvider>,
  )
  await screen.findByRole('heading', { level: 1 })
  return {
    api,
    sent,
    searches,
    contacts,
    timelineReads: () => reads,
    refetch: () => void queryClient.invalidateQueries(),
  }
}

/** Блок левой колонки по заголовку. */
async function block(title: string): Promise<HTMLElement> {
  const side = await screen.findByRole('complementary', { name: /Поля угоди|Поля сделки/ })
  const heads = [...side.querySelectorAll<HTMLElement>('.deal-card__block')]
  const found = heads.find((item) => item.querySelector('summary > span')?.textContent === title)
  if (!found) throw new Error(`нет блока «${title}»`)
  return found
}

const summary = () => block('Підсумок')

/** Строка «Організація» в «Підсумку». */
async function summaryRow(): Promise<HTMLElement> {
  const row = within(await summary())
    .getByText('Організація')
    .closest('.deal-card__row')
  if (!(row instanceof HTMLElement)) throw new Error('нет строки «Організація»')
  return row
}

const toFillCount = async () =>
  (await block('Заповніть')).querySelector('.ui-badge')?.textContent ?? null

/** Открыть правку в «Підсумку». */
async function openInSummary(): Promise<HTMLElement> {
  fireEvent.click(
    await within(await summary()).findByRole('button', { name: 'Змінити: Організація' }),
  )
  return within(await summary()).findByRole('form', { name: 'Організація' })
}

const searchField = (form: HTMLElement) => within(form).getByRole('combobox')

async function pick(form: HTMLElement, text: string, name: string) {
  fireEvent.change(searchField(form), { target: { value: text } })
  fireEvent.mouseDown(await within(form).findByRole('option', { name }))
}

const save = (form: HTMLElement) =>
  fireEvent.click(within(form).getByRole('button', { name: 'Зберегти' }))

const withoutOrganization = () => fakeDealCardApi({ deals: [sampleDeal({ organizationId: null })] })

describe('карточка сделки: организация (тикет crm-pipedrive-look/71)', () => {
  it('«Заповніть»: организация выбирается поиском, строка уходит, счётчик меньше, в «Підсумку» — ссылка на организацию', async () => {
    const card = await renderCard({ api: withoutOrganization() })
    // Пустые важные поля: дата закрытия и организация.
    expect(await toFillCount()).toBe('2')
    const fill = await block('Заповніть')
    fireEvent.click(within(fill).getByRole('button', { name: 'Заповнити «Організація»' }))
    const form = await within(fill).findByRole('form', { name: 'Організація' })
    // Фокус сразу в поиске: можно печатать.
    expect(document.activeElement).toBe(searchField(form))
    await waitFor(() => expect(card.timelineReads()).toBeGreaterThan(0))
    const reads = card.timelineReads()

    await pick(form, 'школа', NEW_NAME)
    // Выбор — ещё не сохранение.
    expect(card.sent).toEqual([])
    save(form)

    await waitFor(async () => expect(await toFillCount()).toBe('1'))
    expect(within(await block('Заповніть')).queryByText('Організація')).toBeNull()
    expect(card.sent).toEqual([{ organizationId: NEW_ID }])
    expect(card.api.deals[0]?.organizationId).toBe(NEW_ID)
    const link = await within(await summaryRow()).findByRole('link', { name: NEW_NAME })
    expect(link.getAttribute('href')).toBe(`/p/alpi/organizations/${NEW_ID}`)
    // Лента перечитана: в ней новая запись истории.
    await waitFor(() => expect(card.timelineReads()).toBeGreaterThan(reads))
  })

  it('пустой запрос и одна буква на сервер не уходят', async () => {
    const card = await renderCard({ api: withoutOrganization() })
    const form = await openInSummary()
    const input = searchField(form)
    fireEvent.click(input)
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    fireEvent.change(input, { target: { value: '   ' } })
    fireEvent.change(input, { target: { value: 'ш' } })
    expect(within(form).getByRole('status').textContent).toBe('Введіть щонайменше 2 символи')
    await pick(form, 'шко', NEW_NAME)
    expect(card.searches).toEqual(['шко'])
  })

  it('«Підсумок»: организация меняется; уходит только organizationId, организация контакта прежняя', async () => {
    const card = await renderCard()
    const row = await summaryRow()
    const link = await within(row).findByRole('link', { name: OLD_NAME })
    expect(link.getAttribute('href')).toBe(`/p/alpi/organizations/${ORGANIZATION_ID}`)

    const form = await openInSummary()
    // Нынешняя организация показана названием.
    await within(form).findByText(OLD_NAME)
    await pick(form, 'Вигадана', NEW_NAME)
    save(form)

    expect(await within(await summary()).findByRole('link', { name: NEW_NAME })).toBeTruthy()
    expect(within(await summary()).queryByRole('form')).toBeNull()
    expect(card.sent).toEqual([{ organizationId: NEW_ID }])
    expect(card.api.contacts[0]?.organizationId).toBe(ORGANIZATION_ID)
    expect(card.contacts.calls).toEqual([])
    // Фокус вернулся на карандаш строки.
    expect(document.activeElement).toBe(
      within(await summary()).getByRole('button', { name: 'Змінити: Організація' }),
    )
  })

  it('«Підсумок»: организация снимается, строка появляется в «Заповніть»', async () => {
    const card = await renderCard()
    expect(await toFillCount()).toBe('1')
    const form = await openInSummary()
    fireEvent.click(await within(form).findByRole('button', { name: `Прибрати «${OLD_NAME}»` }))
    // Кнопка × исчезла — фокус остаётся в форме, Escape её закроет.
    expect(document.activeElement).toBe(searchField(form))
    save(form)
    await waitFor(async () => expect(await toFillCount()).toBe('2'))
    expect(card.sent).toEqual([{ organizationId: null }])
    // Форма закрывается, когда правка закончена, — позже новой сделки в карточке.
    await waitFor(async () => expect((await summaryRow()).textContent).toContain('Не вказано'))
    expect(
      within(await block('Заповніть')).getByRole('button', { name: 'Заповнити «Організація»' }),
    ).toBeTruthy()
  })

  it('Escape закрывает сначала список, потом правку; «Скасувати» — тоже; ничего не отправлено', async () => {
    const card = await renderCard()
    const form = await openInSummary()
    await pick(form, 'школа', NEW_NAME)
    const input = searchField(form)
    fireEvent.change(input, { target: { value: 'студ' } })
    // `false` — событие обработано: панель сделки на канбане по нему не закроется.
    expect(fireEvent.keyDown(input, { key: 'Escape' })).toBe(false)
    expect(within(await summary()).getByRole('form', { name: 'Організація' })).toBeTruthy()
    expect(fireEvent.keyDown(input, { key: 'Escape' })).toBe(false)
    expect(within(await summary()).queryByRole('form')).toBeNull()
    const pencil = within(await summary()).getByRole('button', { name: 'Змінити: Організація' })
    expect(document.activeElement).toBe(pencil)

    const again = await openInSummary()
    // Черновик прошлой правки не остался.
    await within(again).findByText(OLD_NAME)
    expect(within(again).queryByText(NEW_NAME)).toBeNull()
    await pick(again, 'школа', NEW_NAME)
    fireEvent.click(within(again).getByRole('button', { name: 'Скасувати' }))
    expect(within(await summary()).queryByRole('form')).toBeNull()
    expect(within(await summary()).getByRole('link', { name: OLD_NAME })).toBeTruthy()
    expect(card.sent).toEqual([])
  })

  it('набранный, но не выбранный текст не теряется и не снимает организацию', async () => {
    const card = await renderCard()
    const form = await openInSummary()
    fireEvent.click(await within(form).findByRole('button', { name: `Прибрати «${OLD_NAME}»` }))
    fireEvent.change(searchField(form), { target: { value: 'школа' } })
    save(form)
    expect(within(await summary()).getByRole('form', { name: 'Організація' })).toBeTruthy()
    expect(document.activeElement).toBe(searchField(form))
    expect((searchField(form) as HTMLInputElement).value).toBe('школа')
    expect(card.sent).toEqual([])
  })

  it('без права менять сделку строка не правится, название и ссылка видны', async () => {
    const api = fakeDealCardApi({
      role: 'manager',
      deals: [sampleDeal({ ownerId: OTHER_USER_ID })],
    })
    api.me.permissions.scopes.deals.write = 'own'
    await renderCard({ api })
    const row = await summaryRow()
    expect(await within(row).findByRole('link', { name: OLD_NAME })).toBeTruthy()
    expect(within(row).queryByRole('button')).toBeNull()
  })

  it('без права менять сделку в «Заповніть» у организации нет карандаша', async () => {
    const api = fakeDealCardApi({ deals: [sampleDeal({ organizationId: null })] })
    api.me.permissions.actions.deals = ['view']
    await renderCard({ api })
    const fill = await block('Заповніть')
    expect(within(fill).getByText('Організація')).toBeTruthy()
    expect(within(fill).queryByRole('button')).toBeNull()
    expect(within(await summaryRow()).queryByRole('button')).toBeNull()
  })

  it('без права видеть организации: ни правки, ни названия, ни поиска', async () => {
    const api = fakeDealCardApi()
    api.me.permissions.actions.organizations = []
    // Как сервер: запись закрыта ролью.
    api.organization = async () => {
      throw new DealCardApiError(403, 'PERMISSION_DENIED')
    }
    const card = await renderCard({ api })
    const row = await summaryRow()
    await within(row).findByText('Організація поза вашим доступом.')
    expect(within(row).queryByRole('button')).toBeNull()
    expect(within(row).queryByRole('link')).toBeNull()
    // Не «Не вказано»: организация есть, но закрыта.
    expect(row.textContent).not.toContain('Не вказано')
    expect(document.body.textContent).not.toContain(OLD_NAME)
    expect(card.searches).toEqual([])
  })

  it('без права видеть организации пустую организацию не заполнить', async () => {
    const api = withoutOrganization()
    api.me.permissions.actions.organizations = []
    await renderCard({ api })
    const fill = await block('Заповніть')
    expect(within(fill).getByText('Організація')).toBeTruthy()
    expect(within(fill).queryByRole('button', { name: 'Заповнити «Організація»' })).toBeNull()
    expect(within(fill).getByRole('button', { name: 'Заповнити «Дата закриття»' })).toBeTruthy()
  })

  it('выбранную организацию успели удалить: отказ — текстом в форме, выбор можно исправить', async () => {
    const api = fakeDealCardApi()
    const update = api.update
    let refuse = true
    api.update = async (...args) => {
      if (refuse) throw new DealCardApiError(404, 'ORGANIZATION_NOT_FOUND')
      return update(...args)
    }
    await renderCard({ api })
    const form = await openInSummary()
    await pick(form, 'школа', NEW_NAME)
    save(form)
    expect((await within(form).findByRole('alert')).textContent).toBe('Організацію не знайдено.')
    expect(api.deals[0]?.organizationId).toBe(ORGANIZATION_ID)
    // Форма открыта, сохранение можно повторить.
    refuse = false
    save(form)
    expect(await within(await summary()).findByRole('link', { name: NEW_NAME })).toBeTruthy()
  })

  it('пока правка сохраняется, отменить её и сменить выбор нельзя; отказ виден в той же форме', async () => {
    const api = fakeDealCardApi()
    let refuse: (error: Error) => void = () => {}
    api.update = () =>
      new Promise((_resolve, reject) => {
        refuse = reject
      })
    const card = await renderCard({ api })
    const form = await openInSummary()
    await pick(form, 'школа', NEW_NAME)
    const button = within(form).getByRole('button', { name: 'Зберегти' })
    button.focus()
    fireEvent.click(button)
    await waitFor(() => expect(form.getAttribute('aria-busy')).toBe('true'))
    // Кнопка недоступна, фокус — в поиске: Escape попадает в форму, а не в панель канбана.
    expect(document.activeElement).toBe(searchField(form))
    expect(fireEvent.keyDown(searchField(form), { key: 'Escape' })).toBe(false)
    const cancel = within(form).getByRole('button', { name: 'Скасувати' })
    expect((cancel as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(within(form).getByRole('button', { name: `Прибрати «${NEW_NAME}»` }))
    expect(within(form).getByText(NEW_NAME)).toBeTruthy()
    expect(within(await summary()).getByRole('form', { name: 'Організація' })).toBe(form)

    refuse(new DealCardApiError(403, 'PERMISSION_DENIED'))
    expect((await within(form).findByRole('alert')).textContent).toBe('Немає права на цю дію.')
    expect(card.sent).toEqual([{ organizationId: NEW_ID }])
    // Запрос закончился — отмена снова работает.
    fireEvent.keyDown(searchField(form), { key: 'Escape' })
    expect(within(await summary()).queryByRole('form')).toBeNull()
  })

  it('доступ к организации закрыли при открытой карточке: название из кэша скрыто', async () => {
    const card = await renderCard()
    expect(await within(await summaryRow()).findByRole('link', { name: OLD_NAME })).toBeTruthy()
    const denied = async () => {
      throw new DealCardApiError(403, 'PERMISSION_DENIED')
    }
    card.api.organization = denied
    card.contacts.organization = denied
    card.refetch()
    await within(await summaryRow()).findByText('Організація поза вашим доступом.')
    expect(within(await summaryRow()).queryByRole('link')).toBeNull()
    // И в блоке «Контакт»: у него та же организация.
    await waitFor(() => expect(document.body.textContent).not.toContain(OLD_NAME))
  })

  it('организация сделки удалена: названия нет, её можно снять', async () => {
    const api = fakeDealCardApi()
    api.organizations = []
    const card = await renderCard({ api })
    await within(await summaryRow()).findByText('Організація поза вашим доступом.')
    const form = await openInSummary()
    fireEvent.click(
      await within(form).findByRole('button', { name: 'Прибрати «запис недоступний»' }),
    )
    save(form)
    await waitFor(() => expect(card.sent).toEqual([{ organizationId: null }]))
    await waitFor(async () => expect((await summaryRow()).textContent).toContain('Не вказано'))
  })

  it('коллега сменил организацию, пока форма открыта: «Зберегти» без своего выбора её не возвращает', async () => {
    const card = await renderCard()
    const form = await openInSummary()
    await within(form).findByText(OLD_NAME)
    Object.assign(card.api.deals[0] ?? {}, { organizationId: NEW_ID, title: 'Нова назва' })
    card.refetch()
    await screen.findByRole('heading', { level: 1, name: 'Нова назва' })
    save(form)
    expect(await within(await summary()).findByRole('link', { name: NEW_NAME })).toBeTruthy()
    expect(card.sent).toEqual([])
    expect(card.api.deals[0]?.organizationId).toBe(NEW_ID)
  })

  it('чужая правка другого поля не теряется: карточка показывает ответ сервера', async () => {
    const card = await renderCard()
    const form = await openInSummary()
    await pick(form, 'школа', NEW_NAME)
    Object.assign(card.api.deals[0] ?? {}, { title: 'Нова назва', amount: 700 })
    save(form)
    await screen.findByRole('heading', { level: 1, name: 'Нова назва' })
    expect(card.sent).toEqual([{ organizationId: NEW_ID }])
    expect(card.api.deals[0]?.amount).toBe(700)
  })

  it('сделку удалили в корзину, пока форма открыта: вместо карточки — «Немає доступу»', async () => {
    const card = await renderCard()
    const form = await openInSummary()
    await pick(form, 'школа', NEW_NAME)
    Object.assign(card.api.deals[0] ?? {}, { deletedAt: '2026-11-20T10:00:00.000Z' })
    save(form)
    await waitFor(() =>
      expect(screen.queryByRole('complementary', { name: 'Поля угоди' })).toBeNull(),
    )
    expect(card.api.deals[0]?.organizationId).toBe(ORGANIZATION_ID)
  })

  it('слитая сделка — без карточки и правки организации', async () => {
    const card = await renderCard()
    const form = await openInSummary()
    await pick(form, 'школа', NEW_NAME)
    card.api.update = async () => {
      // Сервер отвечает на изменение слитой сделки как на удалённую; чтение — DEAL_MERGED.
      throw new DealCardApiError(404, 'DEAL_NOT_FOUND')
    }
    card.api.mergedInto[DEAL_ID] = {
      merged_into_id: '00000000-0000-4000-9200-000000000002',
      merge_id: null,
      undo_until: null,
    }
    save(form)
    await waitFor(() =>
      expect(screen.queryByRole('complementary', { name: 'Поля угоди' })).toBeNull(),
    )
    expect(card.api.deals[0]?.organizationId).toBe(ORGANIZATION_ID)
  })

  it('axe: строка и открытая правка — без нарушений; подписи ru', async () => {
    await renderCard({ language: 'ru' })
    const found = await block('Сводка')
    fireEvent.click(await within(found).findByRole('button', { name: 'Изменить: Организация' }))
    const form = await within(found).findByRole('form', { name: 'Организация' })
    await within(form).findByText(OLD_NAME)
    expect(await axeViolations(found)).toEqual([])
  })
})
