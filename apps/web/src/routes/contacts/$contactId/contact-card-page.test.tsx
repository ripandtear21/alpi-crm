import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { MemberSummary } from '@alpi/shared'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  type ContactRecord,
  ContactsApiError,
  type OrganizationRecord,
} from '../../../components/contact-form/contacts-api.ts'
import {
  CONTACT_ID,
  type FakeContactsApi,
  fakeContactsApi,
  ORGANIZATION_ID,
  OTHER_CONTACT_ID,
  PIPELINE_ID,
  STAGE_DECISION,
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
import { projectQueryKey } from '../../../components/project-switcher/current-project.tsx'
import {
  fakeProjectsApi,
  PROJECT_ALPI,
} from '../../../components/project-switcher/fake-projects-api.ts'
import {
  type FakeTasksApi,
  fakeTask,
  fakeTasksApi,
} from '../../../components/task-form/fake-tasks-api.ts'
import {
  TasksApiProvider,
  tasksQueryKey,
} from '../../../components/task-form/tasks-api-context.tsx'
import {
  type FakeTimelineApi,
  fakeTimelineApi,
} from '../../../components/timeline/fake-timeline-api.ts'
import { createI18n } from '../../../i18n/index.ts'
import { createAppRouter } from '../../../router.tsx'
import { typeFast } from '../../../test/typing.ts'
import { fakeAuthApi } from '../../auth/fake-auth-api.ts'
import { accessOf } from '../../deals/$dealId/fake-deal-card-api.ts'
import {
  type FakeRegistrationsApi,
  fakeRegistrationsApi,
  sampleRegistration,
} from '../../deals/$dealId/registrations/fake-registrations-api.ts'
import { RegistrationsApiProvider } from '../../deals/$dealId/registrations/registrations-api.tsx'
import { type FakeDealsApi, fakeDealsApi } from '../../deals/fake-deals-api.ts'
import { type FakeMergesApi, fakeMergesApi, sampleMerge } from '../merge/fake-merges-api.ts'
import { type MergeableDeals, MergesApiError, MergesApiProvider } from '../merge/merges-api.tsx'

// Карточка контакта (тикет crm-deals/14) в настоящем дереве маршрутов: вошедший пользователь
// user-1, подставные API контактов, канбана и ленты. Имена и телефоны вымышленные.

async function renderCard({
  api = fakeContactsApi(),
  kanban = fakeDealsApi(),
  contactId = CONTACT_ID,
  fields = fakeCustomFieldsApi(),
  merges = fakeMergesApi({ contacts: () => api.contacts }),
  registrations = fakeRegistrationsApi(),
  timeline = fakeTimelineApi(),
  tasks = fakeTasksApi(),
  queryClient = new QueryClient(),
  language = 'uk',
}: {
  api?: FakeContactsApi
  kanban?: FakeDealsApi
  contactId?: string
  /** Пользовательские поля (тикет crm-fields/06); по умолчанию — ни одного. */
  fields?: FakeCustomFieldsApi
  /** Слияние (тикет crm-intake/01): по умолчанию — подставной клиент без слияний. */
  merges?: FakeMergesApi
  /** Регистрации (тикет crm-intake/09); по умолчанию — ни одной. */
  registrations?: FakeRegistrationsApi
  /** Лента и «Фокус» (тикет crm-tasks/06); по умолчанию — пустые. */
  timeline?: FakeTimelineApi
  /** Задачи (тикет crm-tasks/06): клиент задач «Фокуса» и окна задачи. */
  tasks?: FakeTasksApi
  /** Кэш запросов: тест кладёт в него ответ, полученный до открытия карточки. */
  queryClient?: QueryClient
  language?: 'uk' | 'ru'
} = {}) {
  const router = createAppRouter({
    history: createMemoryHistory({ initialEntries: [`/p/alpi/contacts/${contactId}`] }),
    auth: fakeAuthApi(),
    projects: fakeProjectsApi(),
    deals: kanban,
    contacts: api,
    timeline,
    queryClient,
  })
  render(
    <I18nextProvider i18n={createI18n(language)}>
      <QueryClientProvider client={queryClient}>
        <CustomFieldsApiProvider api={fields}>
          <MergesApiProvider api={merges}>
            <RegistrationsApiProvider api={registrations}>
              <TasksApiProvider api={tasks}>
                <RouterProvider router={router} />
              </TasksApiProvider>
            </RegistrationsApiProvider>
          </MergesApiProvider>
        </CustomFieldsApiProvider>
      </QueryClientProvider>
    </I18nextProvider>,
  )
  await screen.findByRole('heading', { level: 1 })
  return { api, kanban, router, merges, queryClient }
}

/** CSS страницы из файлов: happy-dom считает каскад, но не раскладку. */
function pageStyles(): () => void {
  const style = document.createElement('style')
  style.textContent = [
    '../../../styles/tokens.css',
    '../../../styles/base.css',
    '../../../ui/ui.css',
    '../../../layout/app-layout.css',
    '../../../components/contact-form/record-card.css',
    '../../../components/record-fields/record-fields.css',
    '../../../components/custom-fields/custom-fields.css',
  ]
    .map((path) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8'))
    .join('\n')
  document.head.append(style)
  return () => style.remove()
}

/** Пункт меню «⋯» шапки (тикет crm-pipedrive-look/56): открыть меню и выбрать пункт. */
async function chooseMore(item: string) {
  fireEvent.click(screen.getByRole('button', { name: 'Інші дії з контактом' }))
  fireEvent.click(await screen.findByRole('menuitem', { name: item }))
}

/** Правка поля на месте (тикет crm-pipedrive-look/30): карандаш поля открывает его форму. */
async function editField(field: string) {
  const details = await screen.findByRole('complementary', { name: 'Дані контакту' })
  fireEvent.click(await within(details).findByRole('button', { name: `Змінити «${field}»` }))
  return within(details).findByRole('form', { name: field })
}

// Тикет crm-deals/23: метки и мессенджеры персоны Pipedrive — только показ, внизу колонки данных.
describe('блок «З Pipedrive»', () => {
  const withInfo = (fromPipedrive: NonNullable<ContactRecord['fromPipedrive']> | null) =>
    fakeContactsApi({ contacts: [sampleContact({ fromPipedrive })] })

  it('метки и мессенджеры с подписями; правки в блоке нет', async () => {
    await renderCard({
      api: withInfo({
        labels: ['Партнер', 'Школа'],
        messengers: [
          { label: 'telegram', value: '@example_school' },
          { label: null, value: 'example.school' },
        ],
      }),
    })
    const block = screen.getByRole('region', { name: 'З Pipedrive' })
    const rows = [...block.querySelectorAll('.record-card__row')].map((row) => [
      row.querySelector('dt')?.textContent,
      row.querySelector('dd')?.textContent,
    ])
    expect(rows).toEqual([
      ['Мітки', 'ПартнерШкола'],
      ['telegram', '@example_school'],
      ['Месенджер', 'example.school'],
    ])
    expect(within(block).queryAllByRole('button')).toEqual([])
    const side = screen.getByRole('complementary', { name: 'Дані контакту' })
    expect(side.lastElementChild).toBe(block)
    expect(await axeViolations(block)).toEqual([])
  })

  it('нечего показать — блока нет', async () => {
    await renderCard({ api: withInfo(null) })
    expect(screen.queryByText('З Pipedrive')).toBeNull()
  })
})

describe('карточка контакта: поля правятся на месте (тикет crm-pipedrive-look/30)', () => {
  it('имя правится на месте: заголовок меняется, окна «Змінити» нет', async () => {
    const { api } = await renderCard()
    expect(screen.queryByRole('button', { name: 'Змінити' })).toBeNull()
    const form = await editField("Ім'я")
    fireEvent.change(within(form).getByLabelText("Ім'я"), { target: { value: 'Олена' } })
    fireEvent.click(within(form).getByRole('button', { name: 'Зберегти' }))

    await waitFor(() =>
      expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Олена Мельник'),
    )
    expect(api.contacts[0]?.firstName).toBe('Олена')
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('axe: левая колонка с открытой правкой телефона — без нарушений', async () => {
    await renderCard()
    const form = await editField('Телефон')
    const details = screen.getByRole('complementary', { name: 'Дані контакту' })
    expect(within(form).getByLabelText('Телефон (основний)')).toBeTruthy()
    expect(await axeViolations(details)).toEqual([])
  })
})

describe('карточка контакта: телефоны', () => {
  it('телефон «067 123 45 67» сохраняется и показывается как введён, номер не переносится', async () => {
    const { api } = await renderCard()
    const form = await editField('Телефон')
    fireEvent.change(within(form).getByLabelText('Телефон (основний)'), {
      target: { value: '067 123 45 67' },
    })
    fireEvent.click(within(form).getByRole('button', { name: 'Зберегти' }))

    const details = await screen.findByRole('complementary', { name: 'Дані контакту' })
    const phone = await within(details).findByRole('link', { name: '067 123 45 67' })
    // Номер не переносится посередине строки (тикет crm-build/19).
    expect(phone.querySelector('.whitespace-nowrap')?.textContent).toBe('067 123 45 67')
    expect(phone.getAttribute('href')).toBe('tel:+380671234567')
    expect(api.contacts[0]?.phones).toEqual(['067 123 45 67'])
    expect(screen.queryByRole('form', { name: 'Телефон' })).toBeNull()
  })

  it('телефон без цифр: причина у своего поля, запрос не уходит', async () => {
    const { api } = await renderCard()
    const form = await editField('Телефон')
    fireEvent.change(within(form).getByLabelText('Телефон (основний)'), {
      target: { value: 'не сказав' },
    })
    fireEvent.click(within(form).getByRole('button', { name: 'Зберегти' }))

    expect(
      await within(form).findByText(
        'У номері має бути хоча б одна цифра, а весь текст — не довший за 100 знаків.',
      ),
    ).toBeTruthy()
    expect(within(form).getByLabelText('Телефон (основний)').getAttribute('aria-invalid')).toBe(
      'true',
    )
    expect(api.calls).toEqual([])
  })

  it('второй телефон можно сделать основным: он уходит первым', async () => {
    const api = fakeContactsApi({ contacts: [sampleContact({ phones: ['+380671234567'] })] })
    await renderCard({ api })
    const form = await editField('Телефон')
    fireEvent.click(within(form).getByRole('button', { name: '+ Телефон' }))
    fireEvent.change(within(form).getByLabelText('Телефон'), { target: { value: '0501112233' } })
    fireEvent.click(within(form).getByRole('button', { name: 'Зробити основним' }))
    fireEvent.click(within(form).getByRole('button', { name: 'Зберегти' }))

    await waitFor(() => expect(api.contacts[0]?.phones).toEqual(['0501112233', '+380671234567']))
  })
})

describe('карточка контакта: организация', () => {
  it('не больше одной: прежнюю убрать, новую создать на месте; ссылка ведёт в её карточку', async () => {
    const { api } = await renderCard()
    const details = screen.getByRole('complementary', { name: 'Дані контакту' })
    expect(await within(details).findByRole('link', { name: 'ТОВ Вигадана' })).toBeTruthy()
    const form = await editField('Організація')
    expect(await within(form).findByText('ТОВ Вигадана')).toBeTruthy()
    expect(within(form).queryByRole('combobox', { name: 'Знайти організацію' })).toBeNull()
    fireEvent.click(within(form).getByRole('button', { name: 'Прибрати організацію' }))
    fireEvent.change(within(form).getByRole('combobox', { name: 'Знайти організацію' }), {
      target: { value: 'Нова Фірма' },
    })
    fireEvent.mouseDown(
      await within(form).findByRole('option', { name: 'Створити організацію «Нова Фірма»' }),
    )
    expect(await within(form).findByText('Нова Фірма')).toBeTruthy()
    fireEvent.click(within(form).getByRole('button', { name: 'Зберегти' }))

    const created = api.organizations.find((org) => org.name === 'Нова Фірма')
    await waitFor(() => expect(api.contacts[0]?.organizationId).toBe(created?.id))
    const link = await within(details).findByRole('link', { name: 'Нова Фірма' })
    expect(link.getAttribute('href')).toBe(`/p/alpi/organizations/${created?.id}`)
  })
})

describe('карточка контакта: совпадения', () => {
  it('пометка «можливий дубль» видна в шапке', async () => {
    await renderCard({
      api: fakeContactsApi({ contacts: [sampleContact({ possibleDuplicate: true })] }),
    })
    expect(screen.getByText('Можливий дубль')).toBeTruthy()
  })
})

describe('карточка контакта: сделки', () => {
  it('основной и участник, с воронкой, этапом и статусом; «+ Угода» предлагает этот контакт', async () => {
    const api = fakeContactsApi({
      deals: [
        sampleDeal({ title: 'Ірина — курс', status: 'won', stageId: STAGE_DECISION }),
        sampleDeal({ title: 'Петро — курс', primaryContactId: OTHER_CONTACT_ID }),
      ],
    })
    const participantDeal = api.deals[1]?.id ?? ''
    api.participants[participantDeal] = [CONTACT_ID]
    const { kanban } = await renderCard({ api })

    const list = await screen.findByRole('list', { name: 'Угоди' })
    const items = within(list).getAllByRole('listitem')
    expect(items.map((item) => item.textContent)).toEqual([
      'Ірина — курсALPI · Рішення · основний контактВиграна',
      'Петро — курсALPI · Новий лід · учасникВідкрита',
    ])

    fireEvent.click(screen.getByRole('button', { name: '+ Угода' }))
    const dialog = await screen.findByRole('form', { name: 'Нова угода' })
    expect((within(dialog).getByLabelText('Назва') as HTMLInputElement).value).toBe(
      'Ірина Мельник — ',
    )
    fireEvent.change(within(dialog).getByLabelText('Назва'), {
      target: { value: 'Ірина Мельник — вебінар' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Створити угоду' }))
    await waitFor(() => expect(kanban.calls.map((c) => c.action)).toEqual(['create']))
    expect(kanban.calls[0]?.value).toMatchObject({ contactId: CONTACT_ID, pipelineId: PIPELINE_ID })
  })
})

describe('карточка контакта: удаление', () => {
  function withTwoDeals() {
    return fakeContactsApi({
      deals: [
        sampleDeal({ title: 'Ірина — курс' }),
        sampleDeal({ title: 'Ірина — допродаж', status: 'won' }),
      ],
    })
  }

  async function openDialog(api: FakeContactsApi) {
    const { router } = await renderCard({ api })
    await chooseMore('Видалити')
    const dialog = await screen.findByRole('dialog', { name: 'Видалити контакт?' })
    return { router, dialog }
  }
  const choiceOf = (dialog: HTMLElement) =>
    within(dialog)
      .getAllByRole('radio')
      .map((radio) => [radio.closest('label')?.textContent, (radio as HTMLInputElement).checked])
  const press = (dialog: HTMLElement, name: string) =>
    fireEvent.click(within(dialog).getByRole('button', { name }))

  it('основной в двух сделках: обе в диалоге, их число и выбор — по умолчанию «оставить»; «Скасувати» ничего не удаляет', async () => {
    const api = withTwoDeals()
    api.registrations = { [CONTACT_ID]: 3 }
    api.registrationsHidden.add(CONTACT_ID)
    const { dialog } = await openDialog(api)
    const group = await within(dialog).findByRole('group', {
      name: 'Угоди, де він основний контакт: 2. Що з ними зробити?',
    })
    expect(choiceOf(group)).toEqual([
      ['Залишити угоди без контакту', true],
      ['Видалити разом з угодами', false],
    ])
    expect(within(dialog).getByText(/зітруться і його заявки: 3\./)).toBeTruthy()
    const hidden = 'Є заявки поза вашим доступом. Вони теж зітруться.'
    expect(within(dialog).getByText(hidden)).toBeTruthy()
    expect(await axeViolations(dialog)).toEqual([])
    const deps = within(dialog).getByRole('list', { name: 'Угоди контакту' })
    expect(
      within(deps)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual(['Ірина — курс', 'Ірина — допродаж'])
    fireEvent.click(within(dialog).getByRole('button', { name: 'Скасувати' }))

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(api.calls).toEqual([])
    expect(api.contacts.map((c) => c.id)).toEqual([CONTACT_ID])
  })

  it('по умолчанию сделки остаются без контакта, экран уводит к контактам', async () => {
    const api = withTwoDeals()
    const { dialog, router } = await openDialog(api)
    await within(dialog).findAllByRole('radio')
    press(dialog, 'Видалити')

    await waitFor(() => expect(router.state.location.pathname).toBe('/p/alpi/contacts'))
    expect(api.calls).toEqual([`removeContact ${CONTACT_ID} keep`])
    expect(api.deals.map((deal) => deal.primaryContactId)).toEqual([null, null])
  })

  it('«Видалити разом з угодами»: уходят обе сделки, подтверждён ровно их список', async () => {
    const api = withTwoDeals()
    const ids = api.deals.map((deal) => deal.id).sort()
    const { dialog, router } = await openDialog(api)
    fireEvent.click(await within(dialog).findByRole('radio', { name: 'Видалити разом з угодами' }))
    press(dialog, 'Видалити разом з угодами')

    await waitFor(() => expect(router.state.location.pathname).toBe('/p/alpi/contacts'))
    expect(api.calls).toEqual([`removeContact ${CONTACT_ID} trash ${ids.join(' ')}`])
    expect(api.deals).toEqual([])
  })

  it('сделок нет — выбора нет, контакт удаляется сразу', async () => {
    const api = fakeContactsApi()
    const { dialog, router } = await openDialog(api)
    await waitFor(() =>
      expect(
        (within(dialog).getByRole('button', { name: 'Видалити' }) as HTMLButtonElement).disabled,
      ).toBe(false),
    )
    expect(within(dialog).queryByRole('radio')).toBeNull()
    expect(within(dialog).queryByText(/заявки/)).toBeNull()
    press(dialog, 'Видалити')
    await waitFor(() => expect(router.state.location.pathname).toBe('/p/alpi/contacts'))
    expect(api.calls).toEqual([`removeContact ${CONTACT_ID} none`])
  })

  it('права на «оставить» нет — в окне один вариант, он и уходит', async () => {
    const api = withTwoDeals()
    api.dealsChoices = ['trash']
    const { dialog } = await openDialog(api)
    await within(dialog).findByRole('radio')
    expect(choiceOf(dialog)).toEqual([['Видалити разом з угодами', true]])
    press(dialog, 'Видалити разом з угодами')
    await waitFor(() => expect(api.calls[0]).toContain(`${CONTACT_ID} trash`))
  })

  it('есть сделка вне доступа (403): причина в окне, удалить нельзя, сделки не названы', async () => {
    const api = withTwoDeals()
    api.dealsChoices = []
    const { dialog } = await openDialog(api)
    expect((await within(dialog).findByRole('alert')).textContent).toBe('Немає права на цю дію.')
    expect(within(dialog).queryByText('Ірина — курс')).toBeNull()
    expect(
      (within(dialog).getByRole('button', { name: 'Видалити' }) as HTMLButtonElement).disabled,
    ).toBe(true)
  })

  it('сервер отказал при удалении — причина в окне, контакт и сделки на месте', async () => {
    const api = withTwoDeals()
    api.removeContact = async () => {
      throw new ContactsApiError(403, 'PERMISSION_DENIED')
    }
    const { dialog, router } = await openDialog(api)
    await within(dialog).findAllByRole('radio')
    press(dialog, 'Видалити')
    expect((await within(dialog).findByRole('alert')).textContent).toBe('Немає права на цю дію.')
    expect(router.state.location.pathname).toBe(`/p/alpi/contacts/${CONTACT_ID}`)
  })

  it('список сменился между открытием и подтверждением — новый список и повторное подтверждение', async () => {
    const api = withTwoDeals()
    const { dialog } = await openDialog(api)
    fireEvent.click(await within(dialog).findByRole('radio', { name: 'Видалити разом з угодами' }))
    api.deals.push(sampleDeal({ title: 'Ірина — нова' }))
    press(dialog, 'Видалити разом з угодами')

    expect(await within(dialog).findByText(/Список угод змінився/)).toBeTruthy()
    expect(within(dialog).getByText('Ірина — нова')).toBeTruthy()
    expect(api.calls).toEqual([])
    const ids = api.deals.map((deal) => deal.id).sort()
    press(dialog, 'Видалити разом з угодами')
    await waitFor(() =>
      expect(api.calls).toEqual([`removeContact ${CONTACT_ID} trash ${ids.join(' ')}`]),
    )
  })

  it('возврат на вкладку список в открытом окне молча не меняет; открытое снова окно спрашивает заново', async () => {
    const api = withTwoDeals()
    const asked = vi.spyOn(api, 'contactRemoval')
    const { dialog } = await openDialog(api)
    await within(dialog).findAllByRole('radio')
    api.deals.push(sampleDeal({ title: 'Ірина — нова' }))
    fireEvent(window, new Event('visibilitychange'))
    await new Promise((done) => setTimeout(done, 50))
    expect(asked).toHaveBeenCalledTimes(1)
    expect(within(dialog).queryByText('Ірина — нова')).toBeNull()

    press(dialog, 'Скасувати')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    await chooseMore('Видалити')
    const again = await screen.findByRole('dialog', { name: 'Видалити контакт?' })
    expect(await within(again).findByText('Ірина — нова')).toBeTruthy()
    expect(asked).toHaveBeenCalledTimes(2)
  })

  it('сделка появилась, пока окно без выбора было открыто, — окно спрашивает, что с ней сделать', async () => {
    const api = fakeContactsApi()
    const { dialog } = await openDialog(api)
    const button = within(dialog).getByRole('button', { name: 'Видалити' }) as HTMLButtonElement
    await waitFor(() => expect(button.disabled).toBe(false))
    api.deals.push(sampleDeal({ title: 'Ірина — нова' }))
    fireEvent.click(button)
    await within(dialog).findAllByRole('radio')
    expect(choiceOf(dialog)[0]).toEqual(['Залишити угоди без контакту', true])
    expect(api.calls).toEqual([])
  })
})

describe('карточка контакта: доступ', () => {
  it('контакт вне охвата — «Немає доступу» без его данных', async () => {
    await renderCard({ contactId: OTHER_CONTACT_ID })
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Немає доступу')
    expect(screen.queryByText(/Мельник/)).toBeNull()
  })

  it('есть чужие записи — карточка говорит только, что они есть; нет — молчит (тикет crm-deals/30)', async () => {
    const hidden = { ...sampleContact(), hasHiddenRecords: true }
    await renderCard({ api: fakeContactsApi({ contacts: [hidden] }) })
    expect(await screen.findByText('У контакту є записи, недоступні вам.')).toBeTruthy()
    cleanup()
    await renderCard()
    expect(screen.queryByText(/недоступні вам/)).toBeNull()
  })

  it('менеджер без права «видаляти» не видит пункта удаления в «⋯»', async () => {
    const api = fakeContactsApi()
    api.me.permissions.actions.contacts = ['view', 'create', 'edit']
    await renderCard({ api })
    fireEvent.click(screen.getByRole('button', { name: 'Інші дії з контактом' }))
    const menu = await screen.findByRole('menu', { name: 'Інші дії з контактом' })
    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map((item) => item.textContent),
    ).toEqual(["Об'єднати з…"])
    expect(screen.queryByRole('button', { name: 'Видалити' })).toBeNull()
    expect(await screen.findByRole('button', { name: "Змінити «Ім'я»" })).toBeTruthy()
  })

  it('без права «змінювати» поля видны без карандашей (тикет crm-pipedrive-look/30)', async () => {
    const api = fakeContactsApi()
    api.me.permissions.actions.contacts = ['view']
    await renderCard({ api })
    const details = screen.getByRole('complementary', { name: 'Дані контакту' })
    expect(await within(details).findByRole('link', { name: 'iryna@example.test' })).toBeTruthy()
    expect(within(details).queryAllByRole('button', { name: /^Змінити/ })).toEqual([])
  })
})

describe('карточка контакта: пользовательские поля (тикет crm-fields/06)', () => {
  // Поля здесь пустые, а их надо открыть для правки: режим «Тільки заповнені» (тикет
  // crm-pipedrive-look/28) выключен, как после нажатия переключателя в этой вкладке.
  beforeEach(() => window.sessionStorage.setItem(FILLED_ONLY_KEY, 'false'))
  afterEach(() => window.sessionStorage.clear())

  it('группа полей контакта показана, значение правится на месте запросом контакта', async () => {
    const api = fakeContactsApi()
    const group = fieldGroup({ entity: 'contact', nameUk: 'Про клієнта' })
    const store = { custom: {} as Record<string, unknown> }
    const fields = fakeCustomFieldsApi({
      groups: [group],
      fields: [fieldDef({ entity: 'contact', groupId: group.id, code: 'hobby', nameUk: 'Хобі' })],
      record: (_entity, id) => {
        const found = api.contacts.find((contact) => contact.id === id)
        return found ? Object.assign(found, store) : undefined
      },
    })
    await renderCard({ api, fields })
    const block = await screen.findByRole('region', { name: 'Про клієнта' })
    fireEvent.click(within(block).getByRole('button', { name: 'Змінити «Хобі»' }))
    const form = await within(block).findByRole('form', { name: 'Хобі' })
    fireEvent.change(within(form).getByLabelText('Хобі'), { target: { value: 'Шахи' } })
    fireEvent.click(within(form).getByRole('button', { name: 'Зберегти' }))
    await waitFor(() =>
      expect(within(block).getByRole('button', { name: 'Змінити «Хобі»' }).textContent).toBe(
        'Шахи',
      ),
    )
    expect(fields.saves).toEqual([{ entity: 'contact', id: CONTACT_ID, custom: { hobby: 'Шахи' } }])
  })
})

// Тикет crm-pipedrive-look/70: название — только той организации, которую API отдаёт этому
// пользователю (GET /v1/organizations/:id); иначе прежнее «інша організація».
describe('карточка контакта: смена организации в истории', () => {
  const CLOSED_ID = '00000000-0000-4000-9400-0000000000d9'

  /** Карточка со строкой истории «before → after»; `asked` — организации, которые запросили. */
  async function renderChange(
    api: FakeContactsApi,
    before: string | null,
    after: string | null,
    cache = new QueryClient(),
  ) {
    const asked: string[] = []
    const { organization } = api
    api.organization = (projectId, id) => {
      asked.push(id)
      return organization(projectId, id)
    }
    const timeline = fakeTimelineApi([
      {
        kind: 'change',
        id: '00000000-0000-4000-9300-700000000001',
        occurredAt: '2026-11-06T10:00:00.000Z',
        actorId: 'user-1',
        actorName: 'Власник',
        change: { field: 'organizationId', before, after },
      },
    ])
    const { queryClient } = await renderCard({ api, timeline, queryClient: cache })
    const list = await screen.findByRole('list', { name: 'Історія' })
    const row = () => list.querySelector('.timeline__change')?.textContent
    return { row, asked, queryClient }
  }

  it('видимая организация — названием, удалённая или закрытая — «інша організація»', async () => {
    const api = fakeContactsApi()
    const { row } = await renderChange(api, CLOSED_ID, ORGANIZATION_ID)
    await waitFor(() => expect(row()).toBe('Організація: інша організація → ТОВ Вигадана'))
  })

  it('организации не было — прочерк', async () => {
    const { row } = await renderChange(fakeContactsApi(), null, ORGANIZATION_ID)
    await waitFor(() => expect(row()).toBe('Організація: — → ТОВ Вигадана'))
  })

  it('без права «організації: бачити» названия нет, и лента его не запрашивает', async () => {
    const access = accessOf('admin')
    access.isAdmin = false
    access.permissions.actions.organizations = []
    const api = fakeContactsApi({
      access,
      contacts: [sampleContact({ organizationId: null })],
    })
    const { row, asked } = await renderChange(api, null, ORGANIZATION_ID)
    await waitFor(() => expect(row()).toBe('Організація: — → інша організація'))
    expect(asked).toEqual([])
  })

  it('организацию закрыли после показа — перечитанная лента названия не держит', async () => {
    const api = fakeContactsApi({ contacts: [sampleContact({ organizationId: null })] })
    const { row, asked, queryClient } = await renderChange(api, null, ORGANIZATION_ID)
    await waitFor(() => expect(row()).toBe('Організація: — → ТОВ Вигадана'))
    api.organizations = []
    void queryClient.invalidateQueries({
      predicate: ({ queryKey }) => queryKey.includes('organization'),
    })
    await waitFor(() => expect(row()).toBe('Організація: — → інша організація'))
    expect(asked).toEqual([ORGANIZATION_ID, ORGANIZATION_ID])
  })

  // Выход из учётной записи кэш не чистит: в нём может лежать название, открытое другому.
  describe('в кэше — название, полученное до открытия карточки', () => {
    const STALE = 'Стара назва'

    /** Карточка, у которой ответ об организации приходит, когда скажет тест. */
    async function renderStale() {
      let resolve: (record: OrganizationRecord) => void = () => {}
      let reject: (error: Error) => void = () => {}
      const answer = new Promise<OrganizationRecord>((done, fail) => {
        resolve = done
        reject = fail
      })
      const api = fakeContactsApi({ contacts: [sampleContact({ organizationId: null })] })
      const [organization] = api.organizations as [OrganizationRecord]
      api.organization = () => answer
      const cache = new QueryClient()
      const key = projectQueryKey(PROJECT_ALPI.id, 'organization', ORGANIZATION_ID)
      cache.setQueryData(key, { ...organization, name: STALE })
      const { row } = await renderChange(api, null, ORGANIZATION_ID, cache)
      return { row, cache, key, resolve, reject }
    }

    it('ответа ещё нет — «інша організація», после ответа — название из него', async () => {
      const { row, cache, key, resolve } = await renderStale()
      await waitFor(() => expect(cache.isFetching({ queryKey: key })).toBe(1))
      expect(row()).toBe('Організація: — → інша організація')
      resolve({ id: ORGANIZATION_ID, name: 'Нова назва', address: null, website: null })
      await waitFor(() => expect(row()).toBe('Організація: — → Нова назва'))
    })

    it('повторный запрос отказан — названия нет ни до ответа, ни после', async () => {
      const { row, cache, key, reject } = await renderStale()
      await waitFor(() => expect(cache.isFetching({ queryKey: key })).toBe(1))
      expect(row()).toBe('Організація: — → інша організація')
      reject(new ContactsApiError(403, 'PERMISSION_DENIED'))
      await waitFor(() => expect(cache.getQueryState(key)?.status).toBe('error'))
      // Старого ответа нет и в кэше (denied-data.ts): отказ убирает его для всех экранов.
      expect(cache.getQueryData<OrganizationRecord>(key)).toBeUndefined()
      await waitFor(() => expect(cache.isFetching({ queryKey: key })).toBe(0))
      expect(row()).toBe('Організація: — → інша організація')
    })
  })
})

describe('карточка контакта: слияние (тикет crm-intake/01)', () => {
  const other = () =>
    sampleContact({ id: OTHER_CONTACT_ID, firstName: 'Олег', lastName: 'Коваль', emails: [] })

  async function chooseOther() {
    await chooseMore("Об'єднати з…")
    const dialog = await screen.findByRole('dialog', { name: "Об'єднати контакти" })
    fireEvent.change(within(dialog).getByRole('combobox', { name: "З яким контактом об'єднати" }), {
      target: { value: 'Олег' },
    })
    fireEvent.mouseDown(await within(dialog).findByRole('option', { name: /Олег Коваль/ }))
    return dialog
  }

  it('подсказка с телефоном в поиске второго контакта — номер без переноса', async () => {
    const found = { ...other(), phones: ['+380671234567'] }
    await renderCard({ api: fakeContactsApi({ contacts: [sampleContact(), found] }) })
    await chooseMore("Об'єднати з…")
    const dialog = await screen.findByRole('dialog', { name: "Об'єднати контакти" })
    const search = within(dialog).getByRole('combobox', { name: "З яким контактом об'єднати" })
    fireEvent.change(search, { target: { value: 'Олег' } })
    const option = await within(dialog).findByRole('option', { name: /Олег Коваль/ })
    expect(option.querySelector('.whitespace-nowrap')?.textContent).toBe('+380 67 123 4567')
  })

  // Тикет crm-deals/19.
  it.each([
    ['имя', 'олег', '+380 67 123 4567'],
    ['часть номера', '123 45', '+380 67 123 4567'],
    ['номер в другой записи', '067 123-45-67', '+380 67 123 4567'],
    ['второй номер контакта', '212 34', '032 212 34 56'],
    ['email', 'oleg@', '+380 67 123 4567'],
  ])(
    'поиск второго контакта, %s: контакт находится, в строке видны email и номер',
    async (_label, q, phone) => {
      const found = {
        ...other(),
        phones: ['+380671234567', '032 212 34 56'],
        emails: ['oleg@example.test'],
      }
      await renderCard({ api: fakeContactsApi({ contacts: [sampleContact(), found] }) })
      await chooseMore("Об'єднати з…")
      const dialog = await screen.findByRole('dialog', { name: "Об'єднати контакти" })
      const search = within(dialog).getByRole('combobox', { name: "З яким контактом об'єднати" })
      fireEvent.change(search, { target: { value: q } })
      const option = await within(dialog).findByRole('option')
      expect(option.textContent).toBe(`Олег Ковальoleg@example.test · ${phone}`)
    },
  )

  it('поиск второго контакта: один запрос на набор', async () => {
    const api = fakeContactsApi({ contacts: [sampleContact(), other()] })
    const search = vi.spyOn(api, 'searchContacts')
    await renderCard({ api })
    await chooseMore("Об'єднати з…")
    const dialog = await screen.findByRole('dialog', { name: "Об'єднати контакти" })
    typeFast(
      within(dialog).getByRole('combobox', { name: "З яким контактом об'єднати" }),
      'Олег Коваль',
    )
    await within(dialog).findByRole('option', { name: /Олег Коваль/ })
    expect(search.mock.calls.map(([, text]) => text)).toEqual(['Олег Коваль'])
  })

  // Тикет crm-pipedrive-look/81: строки «Нотатки: 0», «Файли: 0» не показываем.
  it.each([
    [
      'все ненулевые — на месте',
      { deals: 1, participations: 2, notes: 5, files: 3, tasks: 4 },
      [
        'Угоди, де контакт основний: 1',
        'Участь в угодах: 2',
        'Нотатки: 5',
        'Файли: 3',
        'Задачі: 4',
      ],
    ],
    ['нули пропущены', { notes: 1 }, ['Нотатки: 1']],
    ['только телефон', { phones: ['+380671234567'] }, ['Телефон +380 67 123 4567 (не основний)']],
    ['только email', { emails: ['o@example.com'] }, ['Email o@example.com (не основний)']],
    [
      'только поле',
      { fields: [{ field: 'ownerId', value: OTHER_CONTACT_ID }] },
      ['Заповниться порожнє поле — Власник'],
    ],
    [
      'снимется только метка дубля',
      { duplicateMarkCleared: true },
      ['Позначка «можливий дубль» між ними зніметься'],
    ],
  ])('предпросмотр без строк с нулём: %s', async (_name, preview, lines) => {
    const api = fakeContactsApi({ contacts: [sampleContact(), other()] })
    await renderCard({ api, merges: fakeMergesApi({ contacts: () => api.contacts, preview }) })
    const dialog = await chooseOther()
    const block = await within(dialog).findByRole('region', {
      name: 'Що перейде до контакту, який залишиться',
    })
    expect(
      within(block)
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual(lines)
  })

  // Строк нет — это ещё не «ничего не перейдёт»: регистраций и закрытых от роли полей в ответе нет.
  it('предпросмотр без единой строки: ни заголовка, ни «нічого не перейде»; сделки вне доступа названы', async () => {
    const api = fakeContactsApi({ contacts: [sampleContact(), other()] })
    const merges = fakeMergesApi({ contacts: () => api.contacts, preview: { dealsHidden: true } })
    await renderCard({ api, merges })
    const dialog = await chooseOther()
    await within(dialog).findByText('Є угоди поза вашим доступом. Вони теж перейдуть.')
    expect(within(dialog).queryByRole('heading', { name: /Що перейде/ })).toBeNull()
    expect(within(dialog).queryByRole('region', { name: /Що перейде/ })).toBeNull()
    expect(within(dialog).queryByText(/нічого/i)).toBeNull()
  })

  // Тикет crm-pipedrive-look/88: о задачах, закрытых от пользователя, — без числа.
  it.each([{ tasks: 2, tasksHidden: true }, { tasksHidden: true }])(
    'закрытые задачи в предпросмотре названы: %o',
    async (preview) => {
      const api = fakeContactsApi({ contacts: [sampleContact(), other()] })
      await renderCard({ api, merges: fakeMergesApi({ contacts: () => api.contacts, preview }) })
      const dialog = await chooseOther()
      await within(dialog).findByText('Є задачі поза вашим доступом. Вони теж перейдуть.')
    },
  )

  it('после слияния и отмены прежний список задач из кэша забыт; пропуски задач — с числом', async () => {
    const api = fakeContactsApi({ contacts: [sampleContact(), other()] })
    const merges = fakeMergesApi({ contacts: () => api.contacts })
    merges.skipped = [
      ...['t-1', 't-2'].map((itemId) => ({
        kind: 'task_contact',
        itemId,
        field: null,
        value: { shared: false },
        reason: 'changed' as const,
      })),
      { kind: 'task', itemId: 't-3', field: null, value: null, reason: 'gone' },
      { kind: 'hidden_task', itemId: null, field: null, value: null, reason: 'changed' },
    ]
    const queryClient = new QueryClient()
    const list = [...tasksQueryKey(PROJECT_ALPI.id), 'list', 'прежний экран']
    queryClient.setQueryData(list, ['задача'])
    await renderCard({ api, merges, queryClient })
    const dialog = await chooseOther()
    const submit = within(dialog).getByRole('button', { name: "Об'єднати" }) as HTMLButtonElement
    await waitFor(() => expect(submit.disabled).toBe(false))
    expect(queryClient.getQueryData(list)).toEqual(['задача'])
    fireEvent.click(submit)
    const block = await screen.findByRole('region', { name: "Об'єднання" })
    expect(queryClient.getQueryData(list)).toBeUndefined()

    queryClient.setQueryData(list, ['задача'])
    fireEvent.click(within(block).getByRole('button', { name: "Скасувати об'єднання" }))
    const confirm = await screen.findByRole('dialog', { name: "Скасувати об'єднання?" })
    fireEvent.click(within(confirm).getByRole('button', { name: "Скасувати об'єднання" }))
    const done = await screen.findByRole('dialog', { name: "Об'єднання скасовано" })
    expect(
      within(within(done).getByRole('list', { name: 'Не повернуто:' }))
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual([
      "Зв'язок із задачею: змінено після об'єднання (2)",
      'Задача: видалено остаточно',
      "Задачі поза вашим доступом: змінено після об'єднання",
    ])
    expect(queryClient.getQueryData(list)).toBeUndefined()
  })

  // Тикет crm-pipedrive-look/70: вместо названия поля стоял его код.
  it('поля в предпросмотре — названиями; код — только если поля больше нет', async () => {
    const api = fakeContactsApi({ contacts: [sampleContact(), other()] })
    const merges = fakeMergesApi({
      contacts: () => api.contacts,
      preview: {
        fields: [
          { field: 'ownerId', value: OTHER_CONTACT_ID },
          { field: 'custom.hobby', value: 'Шахи' },
          { field: 'custom.gone', value: 'x' },
        ],
      },
    })
    const fields = fakeCustomFieldsApi({
      fields: [fieldDef({ entity: 'contact', groupId: 'g-1', code: 'hobby', nameUk: 'Хобі' })],
    })
    await renderCard({ api, merges, fields })
    const dialog = await chooseOther()
    const preview = await within(dialog).findByRole('region', {
      name: 'Що перейде до контакту, який залишиться',
    })
    await waitFor(() =>
      expect(
        within(preview)
          .getAllByRole('listitem')
          .slice(0, 3)
          .map((item) => item.textContent),
      ).toEqual([
        'Заповниться порожнє поле — Власник',
        'Заповниться порожнє поле — Хобі',
        'Заповниться порожнє поле — поле «gone»',
      ]),
    )
  })

  it("«Об'єднати з…»: направление, «Поміняти місцями», предпросмотр со сделками вне доступа", async () => {
    const api = fakeContactsApi({ contacts: [sampleContact(), other()] })
    const merges = fakeMergesApi({
      contacts: () => api.contacts,
      preview: { deals: 2, notes: 1, dealsHidden: true, phones: ['+380671234567'] },
    })
    const { router } = await renderCard({ api, merges })
    const dialog = await chooseOther()
    const sides = () =>
      within(dialog)
        .getAllByRole('definition')
        .map((d) => d.textContent)
    expect(sides()).toEqual(['Ірина Мельник', 'Олег Коваль'])
    expect(
      await within(dialog).findByText('Є угоди поза вашим доступом. Вони теж перейдуть.'),
    ).toBeTruthy()
    expect(within(dialog).getByText('Угоди, де контакт основний: 2')).toBeTruthy()
    // Номер — свой элемент без переноса внутри строки (тикет crm-build/19).
    const phone = within(dialog).getByText('+380 67 123 4567')
    expect(phone.className).toBe('whitespace-nowrap')
    expect(phone.closest('li')?.textContent).toBe('Телефон +380 67 123 4567 (не основний)')

    fireEvent.click(within(dialog).getByRole('button', { name: 'Поміняти місцями' }))
    await waitFor(() => expect(sides()).toEqual(['Олег Коваль', 'Ірина Мельник']))
    await waitFor(() => expect(merges.calls).toContain(`preview ${OTHER_CONTACT_ID} ${CONTACT_ID}`))
    const submit = within(dialog).getByRole('button', { name: "Об'єднати" }) as HTMLButtonElement
    await waitFor(() => expect(submit.disabled).toBe(false))
    fireEvent.click(submit)
    await waitFor(() =>
      expect(router.state.location.pathname).toBe(`/p/alpi/contacts/${OTHER_CONTACT_ID}`),
    )
    expect(merges.calls).toContain(`merge ${OTHER_CONTACT_ID} ${CONTACT_ID}`)
  })

  // Тикеты crm-deals/17 и crm-intake/14: по умолчанию все сделки остаются открытыми, у каждой
  // сделки скрываемого контакта — выбор, с какой её объединить.
  describe('открытые сделки обоих в одной воронке', () => {
    const dealOf = (id: string) => ({
      id,
      title: `Угода ${id}`,
      amount: 1200,
      currency: 'EUR',
      createdAt: '2026-03-12T10:00:00.000Z',
    })
    const inPipeline = (name: string, survivor: string[], hidden: string[]): MergeableDeals => ({
      pipeline: { id: `p-${name}`, name },
      survivorDeals: survivor.map(dealOf),
      mergedDeals: hidden.map(dealOf),
    })

    async function openDeals(mergeableDeals: MergeableDeals[]) {
      const api = fakeContactsApi({ contacts: [sampleContact(), other()] })
      /** Что ответит предпросмотр; тест меняет, пока окно открыто. */
      const preview = { mergeableDeals }
      const merges = fakeMergesApi({ contacts: () => api.contacts, preview })
      const { router } = await renderCard({ api, merges })
      const dialog = await chooseOther()
      const block = await within(dialog).findByRole('region', {
        name: 'Відкриті угоди в одній воронці',
      })
      const sides = () =>
        within(block)
          .queryAllByRole('term')
          .map((term) => `${term.textContent}: ${term.nextElementSibling?.firstChild?.textContent}`)
      const choice = (id: string) =>
        within(block).getByRole('combobox', {
          name: new RegExp(`^Що зробити з угодою «Угода ${id}» \\(1\\s200.*12\\.03\\.2026\\)$`),
        }) as HTMLSelectElement
      const choose = (id: string, partner: string) =>
        fireEvent.change(choice(id), { target: { value: partner } })
      const options = (id: string) =>
        [...choice(id).options].map((item) => `${item.disabled ? '- ' : ''}${item.textContent}`)
      const swap = (a: string, b: string) =>
        fireEvent.click(
          within(block).getByRole('button', {
            name: new RegExp(
              `^Поміняти, яка угода залишиться: «Угода ${a}» \\(.+\\) чи «Угода ${b}» \\(.+\\)$`,
            ),
          }),
        )
      const submit = async () => {
        const button = within(dialog).getByRole('button', {
          name: "Об'єднати",
        }) as HTMLButtonElement
        await waitFor(() => expect(button.disabled).toBe(false))
        fireEvent.click(button)
        await waitFor(() =>
          expect(router.state.location.pathname).toBe(`/p/alpi/contacts/${CONTACT_ID}`),
        )
      }
      const merged = () => merges.calls.filter((call) => call.startsWith('merge '))
      const click = () => fireEvent.click(within(dialog).getByRole('button', { name: "Об'єднати" }))
      /** Сообщения рядом с кнопками окна: подвал виден при любой прокрутке списка. */
      const messages = () =>
        [...dialog.querySelectorAll('.ui-dialog__foot [role="alert"]')].map((n) => n.textContent)
      return {
        ...{ dialog, block, merges, preview, messages },
        ...{ sides, choice, choose, options, swap, submit, merged, click },
      }
    }

    const DROPPED =
      "Список угод змінився, і пари з угодами, яких у ньому вже немає, не об'єднуються. Перевірте вибір і об'єднайте ще раз."
    const MERGE = `merge ${CONTACT_ID} ${OTHER_CONTACT_ID}`
    /** Человек вернулся на вкладку: список в окне перечитывается сам. */
    const comeBack = () => fireEvent(window, new Event('visibilitychange'))

    it('ничего не выбрано — у сделки «лишити окремою», слияние уходит без пар', async () => {
      const { block, sides, choice, options, submit, merged } = await openDeals([
        inPipeline('Продажі', ['s'], ['m']),
      ])
      expect(within(block).getByRole('heading', { name: 'Воронка «Продажі»' })).toBeTruthy()
      expect(choice('m').selectedOptions[0]?.textContent).toBe('Лишити окремою')
      expect(options('m')).toEqual([
        'Лишити окремою',
        expect.stringMatching(/^Об'єднати з «Угода s» \(1\s200.*створено 12\.03\.2026\)$/),
      ])
      expect(sides()).toEqual([])
      expect(within(block).queryByRole('button')).toBeNull()
      expect(await axeViolations(block)).toEqual([])
      await submit()
      await waitFor(() => expect(merged()).toEqual([`merge ${CONTACT_ID} ${OTHER_CONTACT_ID}`]))
    })

    it('пара выбрана — остаётся сделка оставшегося, «Поміняти» — другая; выбор уходит в слияние', async () => {
      const { block, sides, choose, swap, submit, merged } = await openDeals([
        inPipeline('Продажі', ['s1', 's2'], ['m']),
      ])
      choose('m', 's1')
      expect(sides()).toEqual(['Залишиться: Угода s1', 'Буде приховано: Угода m'])
      expect(await axeViolations(block)).toEqual([])
      swap('s1', 'm')
      expect(sides()).toEqual(['Залишиться: Угода m', 'Буде приховано: Угода s1'])
      // Другая сделка в пару — выбранная остающаяся сделка прежняя.
      choose('m', 's2')
      expect(sides()).toEqual(['Залишиться: Угода m', 'Буде приховано: Угода s2'])
      await submit()
      await waitFor(() =>
        expect(merged()).toEqual([`merge ${CONTACT_ID} ${OTHER_CONTACT_ID} pairs=m<s2`]),
      )
    })

    it('сделка — только в одной паре: в списках остальных занята, пока выбор не снят', async () => {
      const { choose, options, swap, submit, merged } = await openDeals([
        inPipeline('Продажі', ['s1', 's2'], ['m1', 'm2']),
      ])
      const busy = expect.stringMatching(/^- Уже в іншій парі: «Угода s1»/)
      const free = expect.stringMatching(/^Об'єднати з «Угода s1»/)
      choose('m1', 's1')
      expect(options('m2')[1]).toEqual(busy)
      expect(options('m1')[1]).toEqual(free)
      swap('s1', 'm1')
      expect(options('m2')[1]).toEqual(busy)
      choose('m1', '')
      expect(options('m2')[1]).toEqual(free)
      choose('m2', 's1')
      await submit()
      await waitFor(() =>
        expect(merged()).toEqual([`merge ${CONTACT_ID} ${OTHER_CONTACT_ID} pairs=s1<m2`]),
      )
    })

    it('сделку пары закрыли, сервер отказал — сообщение у кнопок до повтора, повтор уходит без пары', async () => {
      const { dialog, merges, preview, choice, choose, click, messages, merged } = await openDeals([
        inPipeline('Продажі', ['s1', 's2'], ['m1', 'm2']),
      ])
      choose('m1', 's1')
      choose('m2', 's2')
      preview.mergeableDeals = [inPipeline('Продажі', ['s2'], ['m1', 'm2'])]
      merges.fail = new MergesApiError(422, 'MERGE_DEAL_PAIR_INVALID')
      click()
      await waitFor(() => expect(choice('m1').value).toBe(''))
      expect(choice('m2').value).toBe('s2')
      expect(messages()).toEqual([DROPPED])
      expect(within(dialog).getAllByText(/^Список угод змінився/)).toHaveLength(1)
      click()
      await waitFor(() =>
        expect(merged()).toEqual([`${MERGE} pairs=s1<m1,s2<m2`, `${MERGE} pairs=s2<m2`]),
      )
    })

    it('список обновился сам: первое нажатие не сливает, а говорит о снятой паре, второе уходит без неё', async () => {
      const { dialog, preview, choice, choose, click, messages, merged } = await openDeals([
        inPipeline('Продажі', ['s1', 's2'], ['m1', 'm2']),
      ])
      choose('m1', 's1')
      choose('m2', 's2')
      preview.mergeableDeals = [inPipeline('Продажі', ['s2'], ['m1', 'm2'])]
      comeBack()
      await waitFor(() => expect(choice('m1').value).toBe(''))
      click()
      expect(merged()).toEqual([])
      expect(messages()).toEqual([DROPPED])
      expect(choice('m2').value).toBe('s2')
      expect(await axeViolations(dialog)).toEqual([])
      click()
      await waitFor(() => expect(merged()).toEqual([`${MERGE} pairs=s2<m2`]))
    })

    it('снятая пара не забыта, если до нажатия изменили другую строку; её сделка снова свободна', async () => {
      const { block, preview, choice, choose, click, messages, merged } = await openDeals([
        inPipeline('Продажі', ['s1', 's2'], ['m1', 'm2']),
      ])
      choose('m1', 's1')
      expect(choice('m2').options[1]?.disabled).toBe(true)
      preview.mergeableDeals = [inPipeline('Продажі', ['s1', 's2'], ['m2'])]
      comeBack()
      await waitFor(() => expect(within(block).getAllByRole('combobox')).toHaveLength(1))
      expect(choice('m2').options[1]?.disabled).toBe(false)
      choose('m2', 's1')
      click()
      expect(merged()).toEqual([])
      expect(messages()).toEqual([DROPPED])
      click()
      await waitFor(() => expect(merged()).toEqual([`${MERGE} pairs=s1<m2`]))
    })

    it('после сообщения снялась ещё одна пара — нажатие снова ничего не шлёт, сообщение объявлено заново', async () => {
      const { dialog, preview, choice, choose, click, merged } = await openDeals([
        inPipeline('Продажі', ['s1', 's2'], ['m1', 'm2']),
      ])
      choose('m1', 's1')
      choose('m2', 's2')
      preview.mergeableDeals = [inPipeline('Продажі', ['s2'], ['m1', 'm2'])]
      comeBack()
      await waitFor(() => expect(choice('m1').value).toBe(''))
      click()
      const first = within(dialog).getByRole('alert')
      preview.mergeableDeals = [inPipeline('Продажі', ['s3'], ['m1', 'm2'])]
      comeBack()
      await waitFor(() => expect(choice('m2').value).toBe(''))
      click()
      expect(merged()).toEqual([])
      const second = within(dialog).getByRole('alert')
      expect(second.textContent).toBe(DROPPED)
      // Тот же элемент с тем же текстом программа чтения с экрана второй раз не прочтёт.
      expect(second).not.toBe(first)
      click()
      await waitFor(() => expect(merged()).toEqual([MERGE]))
    })

    it('двойной щелчок не сливает вслепую: второй щелчок подряд не считается', async () => {
      const { dialog, preview, choice, choose, click, merged } = await openDeals([
        inPipeline('Продажі', ['s1'], ['m1']),
      ])
      choose('m1', 's1')
      preview.mergeableDeals = [inPipeline('Продажі', ['s2'], ['m1'])]
      comeBack()
      await waitFor(() => expect(choice('m1').value).toBe(''))
      const button = within(dialog).getByRole('button', { name: "Об'єднати" })
      fireEvent.click(button, { detail: 1 })
      fireEvent.click(button, { detail: 2 })
      expect(merged()).toEqual([])
      click()
      await waitFor(() => expect(merged()).toEqual([MERGE]))
    })

    it('после отказа список не перечитался — «Спробувати ще раз» читает его снова', async () => {
      const { dialog, merges, preview, choose, click, messages, merged } = await openDeals([
        inPipeline('Продажі', ['s1'], ['m1']),
      ])
      choose('m1', 's1')
      const read = merges.preview
      merges.preview = async () => {
        merges.preview = read
        throw new MergesApiError(500, 'INTERNAL')
      }
      preview.mergeableDeals = [inPipeline('Продажі', ['s2'], ['m1'])]
      merges.fail = new MergesApiError(422, 'MERGE_DEAL_PAIR_INVALID')
      click()
      const retry = await within(dialog).findByRole('button', { name: 'Спробувати ще раз' })
      expect(messages()).toEqual([DROPPED])
      fireEvent.click(retry)
      await within(dialog).findByRole('region', { name: 'Відкриті угоди в одній воронці' })
      const again = within(dialog).getByRole('combobox', { name: /«Угода m1»/ })
      expect((again as HTMLSelectElement).value).toBe('')
      expect(within(dialog).queryByRole('button', { name: 'Спробувати ще раз' })).toBeNull()
      // Пара снялась уже после отказа: о ней сказано ещё раз, до отправки.
      click()
      expect(merged()).toHaveLength(1)
      click()
      await waitFor(() => expect(merged()).toEqual([`${MERGE} pairs=s1<m1`, MERGE]))
    })

    it('по десять сделок в воронке и вторая воронка: строка на сделку, а не на сочетание', async () => {
      const ids = (prefix: string) => Array.from({ length: 10 }, (_, i) => `${prefix}${i}`)
      const { block, choose, options, submit, merged } = await openDeals([
        inPipeline('Продажі', ids('s'), ids('m')),
        inPipeline('Допродаж', ['x'], ['y1', 'y2']),
      ])
      const rows = (name: string) =>
        within(within(block).getByRole('list', { name: `Воронка «${name}»` })).getAllByRole(
          'listitem',
        )
      expect(rows('Продажі')).toHaveLength(10)
      expect(rows('Допродаж')).toHaveLength(2)
      // Сделки другой воронки в списке нет.
      expect(options('m0')).toHaveLength(11)
      expect(options('y1')).toHaveLength(2)
      choose('m9', 's0')
      choose('y2', 'x')
      await submit()
      await waitFor(() =>
        expect(merged()).toEqual([`merge ${CONTACT_ID} ${OTHER_CONTACT_ID} pairs=s0<m9,x<y2`]),
      )
    })
  })

  it('отказ слияния MERGE_DEAL_FORBIDDEN — понятный текст', async () => {
    const api = fakeContactsApi({ contacts: [sampleContact(), other()] })
    const merges = fakeMergesApi({ contacts: () => api.contacts })
    merges.fail = new MergesApiError(403, 'MERGE_DEAL_FORBIDDEN')
    await renderCard({ api, merges })
    const dialog = await chooseOther()
    const submit = within(dialog).getByRole('button', { name: "Об'єднати" }) as HTMLButtonElement
    await waitFor(() => expect(submit.disabled).toBe(false))
    fireEvent.click(submit)
    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      "Немає права змінювати угоди, які було об'єднано разом із контактами.",
    )
    // Предпросмотр не перечитывается: его сбой закрыл бы кнопку повтора.
    await waitFor(() => expect(submit.disabled).toBe(false))
    expect(merges.calls.filter((call) => call.startsWith('preview'))).toHaveLength(1)
  })

  it("слияния за 30 дней в карточке оставшегося: «Скасувати об'єднання», подтверждение и итог", async () => {
    const api = fakeContactsApi({ contacts: [sampleContact(), other()] })
    const merges = fakeMergesApi({ contacts: () => api.contacts })
    merges.merges.push(
      sampleMerge({
        survivorId: CONTACT_ID,
        mergedId: OTHER_CONTACT_ID,
        mergedContact: { id: OTHER_CONTACT_ID, firstName: 'Олег', lastName: 'Коваль' },
      }),
    )
    merges.skipped = [
      { kind: 'field', itemId: null, field: 'language', value: 'ru', reason: 'changed' },
      { kind: 'note', itemId: 'n-1', field: null, value: null, reason: 'gone' },
    ]
    await renderCard({ api, merges })
    const block = await screen.findByRole('region', { name: "Об'єднання" })
    expect(within(block).getByText(/^Олег Коваль — об'єднано/)).toBeTruthy()
    fireEvent.click(within(block).getByRole('button', { name: "Скасувати об'єднання" }))
    const confirm = await screen.findByRole('dialog', { name: "Скасувати об'єднання?" })
    expect(within(confirm).getByText(/Контакт «Олег Коваль» знову з'явиться/)).toBeTruthy()
    fireEvent.click(within(confirm).getByRole('button', { name: "Скасувати об'єднання" }))
    const done = await screen.findByRole('dialog', { name: "Об'єднання скасовано" })
    const skipped = within(done).getByRole('list', { name: 'Не повернуто:' })
    expect(
      within(skipped)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual([
      "Мова спілкування: змінили після об'єднання — не чіпали",
      'Нотатка: видалено остаточно',
    ])
    expect(merges.calls).toContain(`undo ${merges.merges[0]?.id}`)
  })

  // Тикет crm-pipedrive-look/82: слитого контакта могло уже не быть среди живых.
  it.each([
    [
      'контакт в корзине',
      'uk',
      true,
      "Контакт «Олег Коваль» у кошику. Після скасування до нього повернеться все, що перейшло під час об'єднання, але він залишиться в кошику, і його угоди теж опиняться там. Відновити контакт разом з угодами можна буде протягом 30 днів. Те, що з'явилося після об'єднання, залишиться в цьому контакті.",
      'Контакт «Олег Коваль» і його угоди тепер у кошику. Відновіть контакт, і вони повернуться разом. Угоди, видалені окремо, треба відновлювати окремо.',
    ],
    [
      'контакт не в корзине',
      'uk',
      false,
      "Контакт «Олег Коваль» знову з'явиться, і до нього повернеться все, що перейшло під час об'єднання. Те, що з'явилося після об'єднання, залишиться в цьому контакті.",
      'Контакт «Олег Коваль» знову доступний.',
    ],
    [
      'контакт в корзине',
      'ru',
      true,
      'Контакт «Олег Коваль» в корзине. После отмены к нему вернётся всё, что перешло при объединении, но он останется в корзине, и его сделки тоже окажутся там. Восстановить контакт вместе со сделками можно будет в течение 30 дней. То, что появилось после объединения, останется в этом контакте.',
      'Контакт «Олег Коваль» и его сделки теперь в корзине. Восстановите контакт, и они вернутся вместе. Сделки, удалённые отдельно, нужно восстанавливать отдельно.',
    ],
    [
      'контакт не в корзине',
      'ru',
      false,
      'Контакт «Олег Коваль» снова появится, и к нему вернётся всё, что перешло при объединении. То, что появилось после объединения, останется в этом контакте.',
      'Контакт «Олег Коваль» снова доступен.',
    ],
  ] as const)(
    'вопрос и итог отмены: %s (%s)',
    async (_name, language, mergedInTrash, ask, text) => {
      const api = fakeContactsApi({ contacts: [sampleContact(), other()] })
      const merges = fakeMergesApi({ contacts: () => api.contacts })
      merges.merges.push(
        sampleMerge({
          survivorId: CONTACT_ID,
          mergedId: OTHER_CONTACT_ID,
          mergedContact: { id: OTHER_CONTACT_ID, firstName: 'Олег', lastName: 'Коваль' },
          mergedInTrash,
        }),
      )
      await renderCard({ api, merges, language })
      const action = /^(Скасувати об'єднання|Отменить объединение)$/
      fireEvent.click(await screen.findByRole('button', { name: action }))
      const confirm = await screen.findByRole('dialog')
      expect(within(confirm).getByText(ask)).toBeTruthy()
      fireEvent.click(within(confirm).getByRole('button', { name: action }))
      expect((await screen.findByRole('status')).textContent).toBe(text)
    },
  )

  it('отмену не дали из-за сделок, которые ушли бы в корзину, — понятный текст', async () => {
    const api = fakeContactsApi({ contacts: [sampleContact(), other()] })
    const merges = fakeMergesApi({ contacts: () => api.contacts })
    merges.merges.push(
      sampleMerge({ survivorId: CONTACT_ID, mergedId: OTHER_CONTACT_ID, mergedInTrash: true }),
    )
    merges.fail = new MergesApiError(403, 'MERGE_UNDO_TRASH_FORBIDDEN')
    await renderCard({ api, merges })
    const action = { name: "Скасувати об'єднання" }
    fireEvent.click(await screen.findByRole('button', action))
    const confirm = await screen.findByRole('dialog')
    fireEvent.click(within(confirm).getByRole('button', action))
    expect((await within(confirm).findByRole('alert')).textContent).toBe(
      'Прихований контакт у кошику, і після скасування його угоди теж потраплять туди, а права видалити їх у вас немає.',
    )
  })

  // Тикет crm-pipedrive-look/75: итог отмены называл своё поле кодом, владельца — `ownerId`.
  it('итог отмены: владелец и своё поле — с подписями, код — только если поля больше нет', async () => {
    const api = fakeContactsApi({ contacts: [sampleContact(), other()] })
    const merges = fakeMergesApi({ contacts: () => api.contacts })
    merges.merges.push(
      sampleMerge({
        survivorId: CONTACT_ID,
        mergedId: OTHER_CONTACT_ID,
        mergedContact: { id: OTHER_CONTACT_ID, firstName: 'Олег', lastName: 'Коваль' },
      }),
    )
    merges.skipped = [
      ...['lastName', 'language', 'organizationId', 'ownerId', 'custom.hobby', 'custom.gone'].map(
        (field) => ({ kind: 'field', itemId: null, field, value: 'x', reason: 'changed' as const }),
      ),
      { kind: 'registration', itemId: 'r-1', field: null, value: null, reason: 'gone' },
    ]
    const fields = fakeCustomFieldsApi({
      fields: [fieldDef({ entity: 'contact', groupId: 'g-1', code: 'hobby', nameUk: 'Хобі' })],
    })
    await renderCard({ api, merges, fields })
    const block = await screen.findByRole('region', { name: "Об'єднання" })
    fireEvent.click(within(block).getByRole('button', { name: "Скасувати об'єднання" }))
    const confirm = await screen.findByRole('dialog', { name: "Скасувати об'єднання?" })
    fireEvent.click(within(confirm).getByRole('button', { name: "Скасувати об'єднання" }))
    const done = await screen.findByRole('dialog', { name: "Об'єднання скасовано" })
    await waitFor(() =>
      expect(
        within(within(done).getByRole('list', { name: 'Не повернуто:' }))
          .getAllByRole('listitem')
          .map((li) => li.textContent),
      ).toEqual([
        ...['Прізвище', 'Мова спілкування', 'Організація', 'Власник', 'Хобі', 'поле «gone»'].map(
          (name) => `${name}: змінили після об'єднання — не чіпали`,
        ),
        'Реєстрація: видалено остаточно',
      ]),
    )
  })

  // Тикет crm-integrations-api/29: вместо полей, которых роль не видит, сервер отдаёт одну строку.
  it('итог отмены: недоступное поле — подписью, без кода и без запроса списка полей', async () => {
    const api = fakeContactsApi({ contacts: [sampleContact(), other()] })
    const merges = fakeMergesApi({ contacts: () => api.contacts })
    merges.merges.push(
      sampleMerge({
        survivorId: CONTACT_ID,
        mergedId: OTHER_CONTACT_ID,
        mergedContact: { id: OTHER_CONTACT_ID, firstName: 'Олег', lastName: 'Коваль' },
      }),
    )
    merges.skipped = [
      { kind: 'hidden_field', itemId: null, field: null, value: null, reason: 'changed' },
    ]
    const fields = fakeCustomFieldsApi({
      fields: [fieldDef({ entity: 'contact', groupId: 'g-1', code: 'hobby', nameUk: 'Хобі' })],
    })
    // Запросы карточки — до отмены; считаются только те, что начались с неё.
    let asked = 0
    const undo = merges.undo
    merges.undo = async (...args) => {
      const list = fields.fields
      fields.fields = (...params) => {
        asked += 1
        return list(...params)
      }
      return undo(...args)
    }
    await renderCard({ api, merges, fields })
    const block = await screen.findByRole('region', { name: "Об'єднання" })
    fireEvent.click(within(block).getByRole('button', { name: "Скасувати об'єднання" }))
    const confirm = await screen.findByRole('dialog', { name: "Скасувати об'єднання?" })
    fireEvent.click(within(confirm).getByRole('button', { name: "Скасувати об'єднання" }))
    const done = await screen.findByRole('dialog', { name: "Об'єднання скасовано" })
    expect(
      within(within(done).getByRole('list', { name: 'Не повернуто:' }))
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual(["Недоступне поле: змінено після об'єднання"])
    expect(document.body.textContent).not.toContain('hidden_field')
    expect(asked).toBe(0)
  })

  it('после отката слияния регистрации контакта перечитываются (тикет crm-intake/09)', async () => {
    const api = fakeContactsApi({ contacts: [sampleContact(), other()] })
    const merges = fakeMergesApi({ contacts: () => api.contacts })
    merges.merges.push(
      sampleMerge({
        survivorId: CONTACT_ID,
        mergedId: OTHER_CONTACT_ID,
        mergedContact: { id: OTHER_CONTACT_ID, firstName: 'Олег', lastName: 'Коваль' },
      }),
    )
    const own = sampleRegistration({ contactId: CONTACT_ID, sourceName: 'Своя' })
    const moved = sampleRegistration({ contactId: CONTACT_ID, sourceName: 'Перенесена' })
    const registrations = fakeRegistrationsApi({ [`contact:${CONTACT_ID}`]: [moved, own] })
    await renderCard({ api, merges, registrations })
    const sources = async () =>
      within(await screen.findByRole('list', { name: 'Реєстрації' }))
        .getAllByText(/^(Своя|Перенесена)$/)
        .map((node) => node.textContent)
    expect(await sources()).toEqual(['Перенесена', 'Своя'])

    registrations.byOwner.set(`contact:${CONTACT_ID}`, [own])
    const block = await screen.findByRole('region', { name: "Об'єднання" })
    fireEvent.click(within(block).getByRole('button', { name: "Скасувати об'єднання" }))
    const confirm = await screen.findByRole('dialog', { name: "Скасувати об'єднання?" })
    fireEvent.click(within(confirm).getByRole('button', { name: "Скасувати об'єднання" }))
    await screen.findByRole('dialog', { name: "Об'єднання скасовано" })
    await waitFor(async () => expect(await sources()).toEqual(['Своя']))
  })

  it("прямая ссылка на слитый контакт: «Контакт об'єднано» со ссылкой на оставшийся и откатом", async () => {
    const api = fakeContactsApi({ contacts: [sampleContact()] })
    const merges = fakeMergesApi({ contacts: () => api.contacts })
    const original = api.contact.bind(api)
    api.contact = async (projectId, id) => {
      if (id !== OTHER_CONTACT_ID) return original(projectId, id)
      throw new ContactsApiError(404, 'CONTACT_MERGED', {
        merged_into_id: CONTACT_ID,
        merge_id: 'm-1',
        undo_until: new Date(Date.now() + 86_400_000).toISOString(),
      })
    }
    await renderCard({ api, merges, contactId: OTHER_CONTACT_ID })
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe("Контакт об'єднано")
    const link = await screen.findByRole('link', { name: 'Ірина Мельник' })
    expect(link.getAttribute('href')).toBe(`/p/alpi/contacts/${CONTACT_ID}`)
    expect(await screen.findByRole('button', { name: "Скасувати об'єднання" })).toBeTruthy()
  })

  it("без права «змінювати» нет ни «Об'єднати з…», ни отката", async () => {
    const api = fakeContactsApi({ contacts: [sampleContact(), other()] })
    api.me.permissions.actions.contacts = ['view']
    const merges = fakeMergesApi({ contacts: () => api.contacts })
    merges.merges.push(sampleMerge({ survivorId: CONTACT_ID, mergedId: OTHER_CONTACT_ID }))
    await renderCard({ api, merges })
    await screen.findByRole('region', { name: "Об'єднання" })
    // Ни «Об'єднати з…», ни «Видалити» (права «видаляти» тоже нет) — и меню «⋯» нет вовсе.
    expect(screen.queryByRole('button', { name: 'Інші дії з контактом' })).toBeNull()
    expect(screen.queryByRole('button', { name: "Об'єднати з…" })).toBeNull()
    expect(screen.queryByRole('button', { name: "Скасувати об'єднання" })).toBeNull()
  })
})

describe('карточка контакта: регистрации (тикет crm-intake/09)', () => {
  const DEAL_A = '00000000-0000-4000-9400-0000000000e1'
  const DEAL_B = '00000000-0000-4000-9400-0000000000e2'
  const rowValue = (scope: HTMLElement, label: string) =>
    within(scope).getByText(label, { selector: 'dt' }).nextElementSibling?.textContent

  it('регистрации по всем сделкам контакта, со ссылкой на сделку; extra и просмотр в раскрытии', async () => {
    const registrations = fakeRegistrationsApi({
      [`contact:${CONTACT_ID}`]: [
        sampleRegistration({
          contactId: CONTACT_ID,
          dealId: DEAL_B,
          dealTitle: 'Курс англійської',
          webinar: 'Вебінар 12 листопада',
          extra: { misto: 'Львів' },
          view: {
            startedAt: '2026-11-20T18:00:00.000Z',
            finishedAt: null,
            minutes: 12,
            extra: null,
            updatedAt: '2026-11-20T18:20:00.000Z',
          },
        }),
        sampleRegistration({ contactId: CONTACT_ID, dealId: DEAL_A, dealTitle: 'Курс німецької' }),
        sampleRegistration({ contactId: CONTACT_ID, dealId: null, dealTitle: null }),
      ],
    })
    await renderCard({ registrations })

    const list = await screen.findByRole('list', { name: 'Реєстрації' })
    const [first, second, third] = within(list).getAllByRole('listitem')
    if (!first || !second || !third) throw new Error('нет трёх регистраций')
    expect(within(first).getByRole('link', { name: 'Курс англійської' }).getAttribute('href')).toBe(
      `/p/alpi/deals/${DEAL_B}`,
    )
    expect(within(second).getByRole('link', { name: 'Курс німецької' }).getAttribute('href')).toBe(
      `/p/alpi/deals/${DEAL_A}`,
    )
    expect(rowValue(third, 'Угода')).toBe('Угоду видалено')
    expect(rowValue(first, 'Вебінар')).toBe('Вебінар 12 листопада')
    expect(rowValue(first, 'misto')).toBe('Львів')
    expect(rowValue(first, 'Хвилин переглянуто')).toBe('12')
    expect(within(first).queryByText('Вийшов', { selector: 'dt' })).toBeNull()
    expect(registrations.calls).toEqual([`contact:${CONTACT_ID}@0`])
  })

  it('без права «угоди: дивитися» блока нет и запроса нет', async () => {
    const api = fakeContactsApi()
    api.me.permissions.actions.deals = []
    const registrations = fakeRegistrationsApi()
    await renderCard({ api, registrations })
    expect(screen.queryByRole('heading', { name: 'Реєстрації' })).toBeNull()
    expect(registrations.calls).toEqual([])
  })
})

describe('карточка контакта: «Фокус» (тикет crm-tasks/06)', () => {
  it('показывает невыполненные задачи контакта', async () => {
    const tasks = fakeTasksApi()
    tasks.tasks.push(
      fakeTask({ subject: 'Задача запису', contactIds: [CONTACT_ID], startDate: '2026-12-10' }),
      fakeTask({ subject: 'Задача без запису', startDate: '2026-12-10' }),
    )
    await renderCard({ tasks, timeline: fakeTimelineApi([], { tasks }) })
    const region = await screen.findByRole('region', { name: 'Фокус' })
    expect(await within(region).findByText('Задача запису')).toBeTruthy()
    expect(within(region).queryByText('Задача без запису')).toBeNull()
  })
})

/** Участник проекта для списка `/members` (выдуманные имена). */
function member(userId: string, name: string, disabled = false): MemberSummary {
  return {
    userId,
    email: `${userId}@example.test`,
    name,
    roleId: 'role-1',
    teamId: null,
    teamIds: [],
    acceptsNewDeals: true,
    disabled,
  }
}

const MEMBERS = [
  member('user-1', 'Власник'),
  member('user-2', 'Арсен Тестовий'),
  member('user-3', 'Богдана Вигадана'),
  member('user-4', 'Відключена Учасниця', true),
]

/** Шапка страницы: строка с названием и действиями (тикет crm-pipedrive-look/56). */
async function pageHead() {
  const heading = await screen.findByRole('heading', { level: 1 })
  return heading.closest('header') as HTMLElement
}

/** Кнопка «Власник: имя ▾» в шапке. */
const ownerButton = (name: string) =>
  screen.findByRole('button', { name: `Власник: ${name} — змінити` })

/** Пункты открытого меню: подпись и недоступность. */
const menuItems = (menu: HTMLElement) =>
  within(menu)
    .getAllByRole('menuitem')
    .map((item) => [item.textContent, item.getAttribute('aria-disabled')])

describe('карточка контакта: владелец в шапке (тикеты crm-pipedrive-look/46, 56)', () => {
  it('«Власник: имя ▾» в шапке, не в левой колонке; смена — пунктом меню, сразу', async () => {
    const api = fakeContactsApi({ contacts: [sampleContact({ ownerId: 'user-2' })] })
    await renderCard({ api, fields: fakeCustomFieldsApi({ members: MEMBERS }) })
    const button = await ownerButton('Арсен Тестовий')
    expect(button.closest('header')).toBe(await pageHead())
    expect(button.textContent).toBe('Власник: Арсен Тестовий▾')
    const details = screen.getByRole('complementary', { name: 'Дані контакту' })
    expect(within(details).queryByText('Власник', { selector: 'dt' })).toBeNull()

    fireEvent.click(button)
    const menu = await screen.findByRole('menu', { name: 'Власник: Арсен Тестовий — змінити' })
    // Отключённых участников нет; нынешний владелец не выбирается; «Без власника» — снять.
    expect(menuItems(menu)).toEqual([
      ['Власник', null],
      ['Арсен Тестовий', 'true'],
      ['Богдана Вигадана', null],
      ['Без власника', null],
    ])
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Богдана Вигадана' }))

    await waitFor(() => expect(api.contacts[0]?.ownerId).toBe('user-3'))
    expect(api.calls).toEqual([`updateContact:${CONTACT_ID}`])
    expect(await ownerButton('Богдана Вигадана')).toBeTruthy()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('«Без власника» снимает владельца; Escape закрывает меню без запроса', async () => {
    const api = fakeContactsApi({ contacts: [sampleContact({ ownerId: 'user-2' })] })
    await renderCard({ api, fields: fakeCustomFieldsApi({ members: MEMBERS }) })
    fireEvent.click(await ownerButton('Арсен Тестовий'))
    let menu = await screen.findByRole('menu')
    fireEvent.keyDown(menu, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
    expect(api.calls).toEqual([])

    fireEvent.click(await ownerButton('Арсен Тестовий'))
    menu = await screen.findByRole('menu')
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Без власника' }))
    await waitFor(() => expect(api.contacts[0]?.ownerId).toBeNull())
    fireEvent.click(await ownerButton('—'))
    // Без владельца «Без власника» уже не выбирается.
    expect(menuItems(await screen.findByRole('menu')).at(-1)).toEqual(['Без власника', 'true'])
  })

  it('без списка участников (нет права «користувачі») — себя выбрать можно, чужой — «Інший менеджер»', async () => {
    const api = fakeContactsApi({ contacts: [sampleContact({ ownerId: 'user-2' })] })
    await renderCard({ api, fields: fakeCustomFieldsApi({ members: null }) })
    fireEvent.click(await ownerButton('Інший менеджер'))
    const menu = await screen.findByRole('menu')
    expect(menuItems(menu)).toEqual([
      ['Власник', null],
      ['Інший менеджер', 'true'],
      ['Без власника', null],
    ])
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Власник' }))
    await waitFor(() => expect(api.contacts[0]?.ownerId).toBe('user-1'))
  })

  it('отказ API OWNER_NOT_MEMBER — текстом под надписью в шапке, владелец прежний', async () => {
    const api = fakeContactsApi({ contacts: [sampleContact({ ownerId: null })] })
    api.updateContact = async () => {
      throw new ContactsApiError(422, 'OWNER_NOT_MEMBER')
    }
    await renderCard({ api, fields: fakeCustomFieldsApi({ members: MEMBERS }) })
    fireEvent.click(await ownerButton('—'))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Богдана Вигадана' }))
    const head = await pageHead()
    expect((await within(head).findByRole('alert')).textContent).toBe(
      'Власником може бути лише учасник проєкту.',
    )
    expect(await ownerButton('—')).toBeTruthy()
  })

  it('без права «змінювати» — только чтение: «Власник: имя» без меню', async () => {
    const api = fakeContactsApi({ contacts: [sampleContact({ ownerId: 'user-3' })] })
    api.me.permissions.actions.contacts = ['view']
    await renderCard({ api, fields: fakeCustomFieldsApi({ members: MEMBERS }) })
    const head = await pageHead()
    expect(await within(head).findByText('Богдана Вигадана')).toBeTruthy()
    expect(head.querySelector('.record-card__owner')?.textContent).toBe('Власник: Богдана Вигадана')
    expect(within(head).queryByRole('button', { name: /^Власник:/ })).toBeNull()
  })

  it('axe: шапка с открытым меню владельца — без нарушений', async () => {
    const api = fakeContactsApi({ contacts: [sampleContact({ ownerId: 'user-2' })] })
    await renderCard({ api, fields: fakeCustomFieldsApi({ members: MEMBERS }) })
    fireEvent.click(await ownerButton('Арсен Тестовий'))
    await screen.findByRole('menu')
    expect(await axeViolations(await pageHead())).toEqual([])
  })
})

// Без права «користувачі і ролі» (тикет crm-pipedrive-look/68): люди — из `/v1/deals/owners`,
// имя владельца, которого там нет, — из строки списка контактов; `/members` не запрашивается.
describe('карточка контакта: владелец без права «користувачі і ролі»', () => {
  function limited(role: 'manager' | 'teamlead', owners: string[]) {
    const api = fakeContactsApi({
      access: accessOf(role),
      contacts: [sampleContact({ ownerId: 'user-2' })],
    })
    const fields = fakeCustomFieldsApi({ members: null })
    fields.ownerList = MEMBERS.filter((m) => owners.includes(m.userId)).map((m) => ({
      id: m.userId,
      name: m.name,
    }))
    return { api, fields, members: vi.spyOn(fields, 'members') }
  }

  it('менеджер видит имя владельца вне охвата сделок; выбрать может только себя', async () => {
    const { api, fields, members } = limited('manager', ['user-1'])
    fields.ownerNames = { 'contact:user-2': 'Арсен Тестовий' }
    await renderCard({ api, fields })
    fireEvent.click(await ownerButton('Арсен Тестовий'))
    const menu = await screen.findByRole('menu')
    expect(menuItems(menu)).toEqual([
      ['Власник', null],
      ['Арсен Тестовий', 'true'],
      ['Без власника', null],
    ])
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Власник' }))
    await waitFor(() => expect(api.contacts[0]?.ownerId).toBe('user-1'))
    expect(members).not.toHaveBeenCalled()
  })

  it('тимлид выбирает владельца среди своей команды', async () => {
    const { api, fields, members } = limited('teamlead', ['user-1', 'user-2', 'user-3'])
    const ownerName = vi.spyOn(fields, 'ownerName')
    await renderCard({ api, fields })
    fireEvent.click(await ownerButton('Арсен Тестовий'))
    const menu = await screen.findByRole('menu')
    expect(menuItems(menu)).toEqual([
      ['Власник', null],
      ['Арсен Тестовий', 'true'],
      ['Богдана Вигадана', null],
      ['Без власника', null],
    ])
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Богдана Вигадана' }))
    await waitFor(() => expect(api.contacts[0]?.ownerId).toBe('user-3'))
    expect(ownerName).not.toHaveBeenCalled()
    expect(members).not.toHaveBeenCalled()
  })

  it('без права смотреть сделки список людей не запрашивается; имя — из списка контактов', async () => {
    const { api, fields, members } = limited('manager', [])
    api.me.permissions.actions.deals = []
    fields.ownerNames = { 'contact:user-2': 'Арсен Тестовий' }
    const owners = vi.spyOn(fields, 'owners')
    await renderCard({ api, fields })
    expect(await ownerButton('Арсен Тестовий')).toBeTruthy()
    expect(owners).not.toHaveBeenCalled()
    expect(members).not.toHaveBeenCalled()
  })

  it('смена владельца в «Історії»: имена — из тех же источников, `/members` не запрашивается', async () => {
    const { api, fields, members } = limited('manager', ['user-1', 'user-3'])
    fields.ownerNames = { 'contact:user-2': 'Арсен Тестовий' }
    const row = (n: number, before: string, after: string) => ({
      kind: 'change' as const,
      id: `00000000-0000-4000-9300-70000000000${n}`,
      occurredAt: `2026-11-0${n}T10:00:00.000Z`,
      actorId: 'user-1',
      actorName: 'Власник',
      change: { field: 'ownerId', before, after },
    })
    const timeline = fakeTimelineApi([row(1, 'user-9', 'user-3'), row(2, 'user-3', 'user-2')])
    await renderCard({ api, fields, timeline })
    const list = await screen.findByRole('list', { name: 'Історія' })
    await waitFor(() =>
      expect([...list.querySelectorAll('.timeline__change')].map((r) => r.textContent)).toEqual([
        'Власник: Богдана Вигадана → Арсен Тестовий',
        // Имени user-9 сервер этому пользователю не отдаёт.
        'Власник: інший менеджер → Богдана Вигадана',
      ]),
    )
    expect(members).not.toHaveBeenCalled()
  })
})

// Право могли отнять, пока карточка открыта: сервер отказал — прежний ответ больше не показан.
// Пока фоновый запрос идёт, а отказа не было, показан прежний ответ: подпись не мигает.
describe('карточка контакта: сервер отказал после ответа', () => {
  const refetch = (queryClient: QueryClient) =>
    act(async () => {
      void queryClient.invalidateQueries()
    })

  async function openMenu(name: string) {
    fireEvent.click(await ownerButton(name))
    return menuItems(await screen.findByRole('menu')).map(([label]) => label)
  }

  it('список людей без права «користувачі і ролі» и имя вне списка', async () => {
    const api = fakeContactsApi({
      access: accessOf('manager'),
      contacts: [sampleContact({ ownerId: 'user-2' })],
    })
    const fields = fakeCustomFieldsApi({ members: null })
    fields.ownerList = [
      { id: 'user-1', name: 'Власник' },
      { id: 'user-3', name: 'Богдана Вигадана' },
    ]
    fields.ownerNames = { 'contact:user-2': 'Арсен Тестовий' }
    const { queryClient } = await renderCard({ api, fields })
    const all = ['Власник', 'Богдана Вигадана', 'Арсен Тестовий', 'Без власника']
    expect(await openMenu('Арсен Тестовий')).toEqual(all)

    const refusals: ((error: Error) => void)[] = []
    const pending = () => new Promise<never>((_, reject) => refusals.push(reject))
    vi.spyOn(fields, 'owners').mockImplementation(pending)
    vi.spyOn(fields, 'ownerName').mockImplementation(pending)
    await refetch(queryClient)
    await waitFor(() => expect(refusals).toHaveLength(2))
    expect(menuItems(screen.getByRole('menu')).map(([label]) => label)).toEqual(all)

    await act(async () => {
      for (const refuse of refusals) refuse(new Error('403'))
    })
    expect(await ownerButton('Інший менеджер')).toBeTruthy()
    expect(menuItems(screen.getByRole('menu')).map(([label]) => label)).toEqual([
      'Власник',
      'Інший менеджер',
      'Без власника',
    ])

    // Повторный запрос после отказа прежнего ответа не возвращает.
    await refetch(queryClient)
    expect(await ownerButton('Інший менеджер')).toBeTruthy()
  })

  it('все участники — с правом «користувачі і ролі»', async () => {
    const api = fakeContactsApi({ contacts: [sampleContact({ ownerId: 'user-2' })] })
    const fields = fakeCustomFieldsApi({ members: MEMBERS })
    const { queryClient } = await renderCard({ api, fields })
    expect(await openMenu('Арсен Тестовий')).toContain('Богдана Вигадана')

    fields.memberList = null
    await refetch(queryClient)
    expect(await ownerButton('Інший менеджер')).toBeTruthy()
    expect(menuItems(screen.getByRole('menu')).map(([label]) => label)).toEqual([
      'Власник',
      'Інший менеджер',
      'Без власника',
    ])
  })
})

// Шапка (тикет crm-pipedrive-look/56): одна строка на оси заголовка, одна главная кнопка,
// «Об'єднати з…» и «Видалити» — в меню «⋯», как в Pipedrive (§4.3 docs/research/pipedrive-screens.md).
describe('карточка контакта: шапка — одна ось, одна главная кнопка, «⋯»', () => {
  it('порядок справа: «Власник», «+ Угода» (единственная главная), «Скопіювати посилання», «⋯»', async () => {
    await renderCard({ fields: fakeCustomFieldsApi({ members: MEMBERS }) })
    const head = await pageHead()
    await ownerButton('Власник')
    const actions = head.querySelector('.record-card__actions') as HTMLElement
    const buttons = within(actions).getAllByRole('button')
    expect(
      buttons.map((button) => button.getAttribute('aria-label') ?? button.textContent),
    ).toEqual([
      'Власник: Власник — змінити',
      '+ Угода',
      'Скопіювати посилання',
      'Інші дії з контактом',
    ])
    expect(head.querySelectorAll('.ui-button--primary')).toHaveLength(1)
    expect(head.querySelector('.ui-button--primary')?.textContent).toBe('+ Угода')
    expect(head.querySelector('.ui-button--danger')).toBeNull()
    expect(within(head).queryByRole('button', { name: 'Видалити' })).toBeNull()
    expect(within(head).queryByRole('button', { name: "Об'єднати з…" })).toBeNull()

    fireEvent.click(within(head).getByRole('button', { name: 'Інші дії з контактом' }))
    const menu = await screen.findByRole('menu', { name: 'Інші дії з контактом' })
    await waitFor(() =>
      expect(menuItems(menu)).toEqual([
        ["Об'єднати з…", null],
        ['Видалити', null],
      ]),
    )
    expect(within(menu).getByRole('menuitem', { name: 'Видалити' }).className).toContain(
      'ui-popup__item--danger',
    )
  })

  it('строка шапки по центру, отступ снизу равен верхнему; заголовок 26/32 px без поля снизу', async () => {
    const remove = pageStyles()
    try {
      await renderCard()
      const head = await pageHead()
      const heading = within(head).getByRole('heading', { level: 1 })
      // Правило каркаса `.app-layout__main h1` до заголовка дотягивается — проверка не пустая.
      expect(heading.closest('.app-layout__main')).not.toBeNull()
      const row = getComputedStyle(head)
      expect([row.display, row.alignItems, row.paddingTop, row.paddingBottom]).toEqual([
        'flex',
        'center',
        '16px',
        '16px',
      ])
      const title = getComputedStyle(heading)
      expect([title.marginBottom, title.fontSize, title.lineHeight, title.fontWeight]).toEqual([
        '0px',
        '26px',
        '32px',
        '600',
      ])
      const actions = getComputedStyle(head.querySelector('.record-card__actions') as Element)
      expect([actions.display, actions.alignItems]).toEqual(['flex', 'center'])
      for (const button of within(head).getAllByRole('button')) {
        expect(getComputedStyle(button).minHeight, button.textContent ?? '').toBe('32px')
      }
    } finally {
      remove()
    }
  })

  it('axe: шапка с открытым меню «⋯» — без нарушений', async () => {
    await renderCard({ fields: fakeCustomFieldsApi({ members: MEMBERS }) })
    const head = await pageHead()
    fireEvent.click(within(head).getByRole('button', { name: 'Інші дії з контактом' }))
    await screen.findByRole('menu', { name: 'Інші дії з контактом' })
    expect(await axeViolations(head)).toEqual([])
  })
})

// Левая колонка (тикет crm-pipedrive-look/54): та же сетка «подпись — значение», что в сделке,
// «Тільки заповнені» — в заголовке раздела, заголовки разделов — 16 px semibold.
describe('карточка контакта: левая колонка — одна сетка и заголовки разделов', () => {
  afterEach(() => window.sessionStorage.clear())

  const GROUP = fieldGroup({ entity: 'contact', nameUk: 'Про клієнта' })

  /** Свои поля контакта; значения — в `custom` самого контакта (contactsApi ниже). */
  function fields(): FakeCustomFieldsApi {
    return fakeCustomFieldsApi({
      groups: [GROUP],
      fields: [
        fieldDef({ entity: 'contact', groupId: GROUP.id, code: 'hobby', nameUk: 'Хобі' }),
        fieldDef({
          entity: 'contact',
          groupId: GROUP.id,
          code: 'city',
          nameUk: 'Місто',
          position: 2,
        }),
      ],
    })
  }

  /** Контакт с одним заполненным своим полем («Хобі») и одним пустым («Місто»). */
  function contactsApi(): FakeContactsApi {
    const api = fakeContactsApi()
    const contact = api.contacts.find((item) => item.id === CONTACT_ID)
    if (contact) Object.assign(contact, { custom: { hobby: 'Шахи' } })
    return api
  }

  it('«Тільки заповнені» — в заголовке раздела «Контакт», рядом с h2; в теле раздела его нет', async () => {
    const api = contactsApi()
    await renderCard({ api, fields: fields() })
    const section = await screen.findByRole('region', { name: 'Контакт' })
    await within(section).findByText('Шахи')
    const toggles = within(section).getAllByRole('button', { name: 'Тільки заповнені' })
    expect(toggles).toHaveLength(1)
    const head = toggles[0]?.parentElement
    expect(head?.className).toBe('record-card__block-head')
    expect(head?.parentElement).toBe(section)
    expect(within(head as HTMLElement).getByRole('heading', { level: 2 }).textContent).toBe(
      'Контакт',
    )
    // Переключатель в заголовке управляет своими полями раздела: пустое «Місто» появляется.
    expect(within(section).queryByText('Місто')).toBeNull()
    fireEvent.click(toggles[0] as HTMLElement)
    expect(await within(section).findByText('Місто')).toBeTruthy()
  })

  it('строки полей — сетка сделки: подпись 110 px справа, значение по baseline; заголовки 16 px semibold', async () => {
    window.sessionStorage.setItem(FILLED_ONLY_KEY, 'false')
    const remove = pageStyles()
    try {
      const api = contactsApi()
      await renderCard({ api, fields: fields() })
      const side = screen.getByRole('complementary', { name: 'Дані контакту' })
      await within(side).findByText('Шахи')
      const rows = [...within(side).getByRole('region', { name: 'Контакт' }).querySelectorAll('dt')]
        .map((dt) => dt.parentElement)
        .filter((row): row is HTMLElement => row instanceof HTMLElement)
      expect(new Set(rows.map((row) => row.classList[0]))).toEqual(
        new Set(['record-card__row', 'custom-field']),
      )
      for (const row of rows) {
        const grid = getComputedStyle(row)
        const label = getComputedStyle(row.querySelector('dt') as Element)
        expect(
          [
            grid.gridTemplateColumns,
            grid.columnGap,
            grid.alignItems,
            grid.minHeight,
            grid.paddingLeft,
            label.textAlign,
            label.fontSize,
          ],
          row.textContent ?? '',
        ).toEqual(['110px minmax(0, 1fr)', '12px', 'baseline', '36px', '8px', 'right', '12px'])
      }

      const headings = within(side).getAllByRole('heading', { level: 2 })
      expect(headings.length).toBeGreaterThan(1)
      for (const heading of headings) {
        // Правило каркаса до заголовка дотягивается — проверка не пустая.
        expect(heading.closest('.app-layout__main')).not.toBeNull()
        const font = getComputedStyle(heading)
        expect([font.fontSize, font.fontWeight], heading.textContent ?? '').toEqual(['16px', '600'])
        expect(font.fontFamily).toContain('Fixel Text')
      }
    } finally {
      remove()
    }
  })

  it('axe: раздел с переключателем в заголовке — без нарушений', async () => {
    const api = contactsApi()
    await renderCard({ api, fields: fields() })
    const side = screen.getByRole('complementary', { name: 'Дані контакту' })
    await within(side).findByText('Шахи')
    expect(await axeViolations(side)).toEqual([])
  })
})
