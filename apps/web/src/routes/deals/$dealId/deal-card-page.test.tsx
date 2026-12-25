import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createMemoryHistory, RouterProvider } from '@tanstack/react-router'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  type FakeContactsApi,
  fakeContactsApi,
} from '../../../components/contact-form/fake-contacts-api.ts'
import { FILLED_ONLY_KEY } from '../../../components/custom-fields/custom-field-groups.tsx'
import {
  CustomFieldsApiError,
  CustomFieldsApiProvider,
} from '../../../components/custom-fields/custom-fields-api.tsx'
import {
  type FakeCustomFieldsApi,
  fakeCustomFieldsApi,
  fieldDef,
  fieldGroup,
} from '../../../components/custom-fields/fake-custom-fields-api.ts'
import { typePart, typeWhole } from '../../../components/date-input/type-date.ts'
import {
  type DealLabelIds,
  DealLabelsApiProvider,
} from '../../../components/deal-labels/deal-labels-api.tsx'
import {
  dealLabel,
  type FakeDealLabelsApi,
  fakeDealLabelsApi,
} from '../../../components/deal-labels/fake-deal-labels-api.ts'
import { axeViolations } from '../../../components/filter-menu/axe.ts'
import { ContactsApiProvider } from '../../../components/organization-form/contacts-api-context.tsx'
import {
  fakeProjectsApi,
  PROJECT_ALPI,
} from '../../../components/project-switcher/fake-projects-api.ts'
import {
  type FakeTasksApi,
  fakeTask,
  fakeTasksApi,
} from '../../../components/task-form/fake-tasks-api.ts'
import { addMonths } from '../../../components/task-form/task-draft.ts'
import {
  TasksApiProvider,
  tasksQueryKey,
} from '../../../components/task-form/tasks-api-context.tsx'
import {
  type FakeTimelineApi,
  fakeTimelineApi,
} from '../../../components/timeline/fake-timeline-api.ts'
import type { TimelineItem } from '../../../components/timeline/timeline-api.ts'
import { fakePreferencesApi } from '../../../format/fake-preferences-api.ts'
import { createFormat, DEFAULT_FORMAT_SETTINGS } from '../../../format/format.ts'
import type { PreferencesApi } from '../../../format/preferences-api.ts'
import { createI18n, type Language } from '../../../i18n/index.ts'
import { createAppRouter } from '../../../router.tsx'
import { typeFast } from '../../../test/typing.ts'
import { setViewportWidth } from '../../../test/viewport.ts'
import { fakeAuthApi } from '../../auth/fake-auth-api.ts'
import { type FakeDealsApi, fakeDeal, fakeDealsApi } from '../fake-deals-api.ts'
import { DealCardApiError } from './deal-card-api.ts'
import {
  accessOf,
  CONTACT_ID,
  DEAL_ID,
  type FakeDealCardApi,
  fakeDealCardApi,
  ORGANIZATION_ID,
  OTHER_USER_ID,
  PARTICIPANT_ID,
  PIPELINE_ID,
  STAGES,
  sampleDeal,
  UPSELL_PIPELINE_ID,
  USER_ID,
} from './fake-deal-card-api.ts'
import { DealMergesApiError, DealMergesApiProvider } from './merge/deal-merges-api.tsx'
import {
  type FakeDealMergesApi,
  fakeDealMergesApi,
  sampleDealMerge,
} from './merge/fake-deal-merges-api.ts'
import {
  type FakeRegistrationsApi,
  fakeRegistrationsApi,
  sampleRegistration,
} from './registrations/fake-registrations-api.ts'
import {
  RegistrationsApiError,
  RegistrationsApiProvider,
} from './registrations/registrations-api.tsx'

// Карточка сделки в настоящем дереве маршрутов: вошедший пользователь user-1 «Власник»,
// подставные API сделки и ленты.

const TITLE = 'Ірина Мельник — курс'
const FOREIGN_DEAL_ID = '00000000-0000-4000-9200-0000000000ff'

function timelineItems(): TimelineItem[] {
  return [
    {
      kind: 'change',
      id: '00000000-0000-4000-9300-100000000001',
      occurredAt: '2026-11-02T10:00:00.000Z',
      actorId: USER_ID,
      actorName: 'Власник',
      change: { field: 'stageId', before: STAGES.lead, after: STAGES.contact },
    },
    {
      kind: 'note',
      id: '00000000-0000-4000-9300-100000000002',
      occurredAt: '2026-11-03T10:00:00.000Z',
      actorId: OTHER_USER_ID,
      actorName: 'Олена Коваль',
      note: { text: 'Чужа нотатка', truncated: false, updatedAt: '2026-11-03T10:00:00.000Z' },
    },
    {
      kind: 'file',
      id: '00000000-0000-4000-9300-100000000003',
      occurredAt: '2026-11-04T10:00:00.000Z',
      actorId: USER_ID,
      actorName: 'Власник',
      file: { name: 'договір.pdf', url: null, contentType: 'application/pdf', size: 2048 },
    },
    {
      kind: 'note',
      id: '00000000-0000-4000-9300-100000000004',
      occurredAt: '2026-11-05T10:00:00.000Z',
      actorId: USER_ID,
      actorName: 'Власник',
      note: { text: 'Своя нотатка', truncated: false, updatedAt: '2026-11-05T10:00:00.000Z' },
    },
  ]
}

/**
 * Клиент контактов над записями подставного API карточки: правка поля в блоке «Контакт» меняет
 * тот же контакт, что читает сделка, — как на сервере, где у обоих клиентов один ContactView.
 */
function contactsOver(api: FakeDealCardApi): FakeContactsApi {
  const contacts = fakeContactsApi({ contacts: [] })
  contacts.contacts = api.contacts.map((contact) =>
    Object.assign(contact, {
      jobTitle: null,
      birthday: null,
      language: null,
      createdBy: null,
      createdAt: '2026-11-01T10:00:00.000Z',
      updatedAt: '2026-11-01T10:00:00.000Z',
    }),
  )
  contacts.organizations = api.organizations
  return contacts
}

/**
 * Клиент меток над сделками подставного API карточки: поставленная или снятая метка меняет
 * `labelIds` той же сделки, что читает карточка, — как на сервере (apps/api/src/deals/labels.ts).
 */
function labelsOver(
  api: FakeDealCardApi,
  labels: ReturnType<typeof dealLabel>[] = [],
): FakeDealLabelsApi {
  const fake = fakeDealLabelsApi({
    labels,
    deals: Object.fromEntries(api.deals.map((deal) => [deal.id, deal.labelIds])),
  })
  const sync = (view: DealLabelIds) => {
    const deal = api.deals.find((item) => item.id === view.id)
    if (deal) deal.labelIds = [...view.labelIds]
    return view
  }
  const add = fake.addToDeal
  const remove = fake.removeFromDeal
  fake.addToDeal = async (...args) => sync(await add(...args))
  fake.removeFromDeal = async (...args) => sync(await remove(...args))
  return fake
}

async function renderCard({
  api = fakeDealCardApi(),
  timeline = fakeTimelineApi(timelineItems()),
  dealId = DEAL_ID,
  kanban = fakeDealsApi(),
  path = `/p/alpi/deals/${dealId}`,
  fields = fakeCustomFieldsApi(),
  merges = fakeDealMergesApi({ cards: api }),
  registrations = fakeRegistrationsApi(),
  language = 'uk',
  tasks = fakeTasksApi(),
  preferences,
  contacts = contactsOver(api),
  labels = labelsOver(api),
  queryClient = new QueryClient(),
}: {
  api?: FakeDealCardApi
  timeline?: FakeTimelineApi
  dealId?: string
  /** Канбан «/deals» (тикет crm-deals/11): туда ведёт удаление сделки. */
  kanban?: FakeDealsApi
  path?: string
  /** Пользовательские поля (тикет crm-fields/06); по умолчанию — ни одного. */
  fields?: FakeCustomFieldsApi
  /** Слияние сделок (тикет crm-intake/02); по умолчанию — над сделками `api`. */
  merges?: FakeDealMergesApi
  /** Регистрации (тикет crm-intake/09); по умолчанию — ни одной. */
  registrations?: FakeRegistrationsApi
  language?: Language
  /** Задачи (тикет crm-tasks/06): клиент задач «Фокуса» и окна задачи. */
  tasks?: FakeTasksApi
  /** Личные настройки формата (тикет crm-pipedrive-look/05); по умолчанию — dmy и 24h. */
  preferences?: PreferencesApi
  /** Клиент контактов блока «Контакт» (тикет crm-pipedrive-look/31); по умолчанию — над `api`. */
  contacts?: FakeContactsApi
  /** Метки «Підсумку» (тикет crm-pipedrive-look/26); по умолчанию — справочник пуст, над `api`. */
  labels?: FakeDealLabelsApi
  /** Кэш запросов: тест кладёт в него ответ, полученный до открытия карточки. */
  queryClient?: QueryClient
} = {}) {
  const router = createAppRouter({
    history: createMemoryHistory({ initialEntries: [path] }),
    auth: fakeAuthApi(),
    projects: fakeProjectsApi(),
    deals: kanban,
    dealCard: api,
    timeline,
    ...(preferences ? { preferences } : {}),
    queryClient,
  })
  render(
    <I18nextProvider i18n={createI18n(language)}>
      <QueryClientProvider client={queryClient}>
        <CustomFieldsApiProvider api={fields}>
          <ContactsApiProvider api={contacts}>
            <DealMergesApiProvider api={merges}>
              <RegistrationsApiProvider api={registrations}>
                <TasksApiProvider api={tasks}>
                  <DealLabelsApiProvider api={labels}>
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
  return { api, timeline, router, merges, registrations, contacts, labels }
}

const historyList = () => screen.findByRole('list', { name: 'Історія' })

describe('карточка сделки: статусы', () => {
  it('«Програно» без причины (тикет crm-deals/25): в шапке — «Програно», возврат в открытые', async () => {
    const { api } = await renderCard()
    fireEvent.click(screen.getByRole('button', { name: 'Програно' }))
    const dialog = await screen.findByRole('dialog', { name: 'Позначити як програну' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Позначити як програну' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(api.deals[0]).toMatchObject({
      status: 'lost',
      lostReasonId: null,
      lostReasonText: null,
    })
    expect(screen.getByText('Програно')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Відкрити знову' }))
    await screen.findByRole('button', { name: 'Програно' })
    expect(api.calls).toEqual(['lose', 'reopen'])
  })

  it('проект требует причину: «Програно» без неё не отправляется; после проигрыша видны причина и «Відкрити знову»', async () => {
    const required = fakeDealCardApi()
    required.reasonRequired = true
    const { api } = await renderCard({ api: required })
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(TITLE)

    fireEvent.click(screen.getByRole('button', { name: 'Програно' }))
    // Общее с канбаном окно (тикет crm-pipedrive-look/24, проверки — routes/deals/lost-dialog.test.tsx).
    const dialog = await screen.findByRole('dialog', { name: 'Позначити як програну' })
    await within(dialog).findByRole('combobox', { name: 'Причина програшу' })
    const submit = within(dialog).getByRole('button', { name: 'Позначити як програну' })
    expect((submit as HTMLButtonElement).disabled).toBe(true)
    fireEvent.submit(dialog.querySelector('form') as HTMLFormElement)
    expect(api.calls).not.toContain('lose')

    fireEvent.change(within(dialog).getByRole('combobox', { name: 'Причина програшу' }), {
      target: { value: 'дорого' },
    })
    fireEvent.mouseDown(within(dialog).getByRole('option', { name: 'Гроші | Дорого' }))
    fireEvent.click(submit)

    await screen.findByText('Програно: Дорого')
    expect(api.calls).toEqual(['lose'])
    // Карточка показывает новую сделку чуть раньше, чем правка заканчивается и окно закрывается
    // (тикет crm-pipedrive-look/77).
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(screen.getByRole('button', { name: 'Відкрити знову' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Програно' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Виграно' })).toBeNull()
  })

  it('после выигрыша — «Створити допродаж» и «Відкрити знову»', async () => {
    const { api } = await renderCard()
    expect(screen.queryByRole('button', { name: 'Створити допродаж' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Виграно' }))
    await screen.findByRole('button', { name: 'Створити допродаж' })
    expect(api.calls).toEqual(['win'])
    expect(screen.getByRole('button', { name: 'Відкрити знову' })).toBeTruthy()
  })

  it('нажатие на этап меняет этап сделки', async () => {
    const { api } = await renderCard()
    const path = screen.getByRole('list', { name: 'Етапи воронки' })
    const current = within(path).getByRole('button', { current: 'step' })
    await waitFor(() => expect(current.textContent).toBe('3 дн. · Контакт'))
    fireEvent.click(within(path).getByRole('button', { name: 'Рішення' }))
    await waitFor(() => expect(api.deals[0]?.stageId).toBe(STAGES.decision))
    expect(api.calls).toEqual(['stage'])
  })

  // Обязательные поля (тикет crm-fields/04): отказ 422 открывает форму заполнения.
  it('этап с незаполненным обязательным полем — форма; «Зберегти» с значением меняет этап', async () => {
    const api = fakeDealCardApi()
    api.required = { [STAGES.decision]: ['budget'], win: ['budget'] }
    const group = fieldGroup()
    const fields = fakeCustomFieldsApi({
      groups: [group],
      fields: [fieldDef({ groupId: group.id, code: 'budget', nameUk: 'Бюджет' })],
    })
    await renderCard({ api, fields })
    const path = screen.getByRole('list', { name: 'Етапи воронки' })
    fireEvent.click(within(path).getByRole('button', { name: 'Рішення' }))
    const dialog = await screen.findByRole('dialog', {
      name: 'Заповніть поля для етапу «Рішення»',
    })
    expect(api.deals[0]?.stageId).toBe(STAGES.contact)
    fireEvent.change(await within(dialog).findByRole('textbox', { name: 'Бюджет' }), {
      target: { value: '700' },
    })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }))
    await waitFor(() => expect(api.deals[0]?.stageId).toBe(STAGES.decision))
    expect(api.sentCustom).toEqual([{ budget: '700' }])
    expect(api.deals[0]?.custom).toEqual({ budget: '700' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  // Перенос в другую воронку (тикет crm-deals/29): отказ раньше показывался строкой в окне.
  it('перенос в воронку с обязательным полем завершается из формы заполнения', async () => {
    const api = fakeDealCardApi()
    const target = api.pipelineList.find((item) => item.id === UPSELL_PIPELINE_ID)?.stages[0]
    if (!target) throw new Error('нет этапа воронки допродаж')
    api.required = { [target.id]: ['budget'] }
    const group = fieldGroup()
    const fields = fakeCustomFieldsApi({
      groups: [group],
      fields: [fieldDef({ groupId: group.id, code: 'budget', nameUk: 'Бюджет' })],
    })
    await renderCard({ api, fields })
    const before = api.deals[0]?.pipelineId
    fireEvent.click(screen.getByRole('button', { name: /^Воронка ALPI → / }))
    const move = await screen.findByRole('dialog', { name: 'Воронка й етап' })
    fireEvent.change(within(move).getByRole('combobox', { name: 'Воронка' }), {
      target: { value: UPSELL_PIPELINE_ID },
    })
    fireEvent.click(within(move).getByRole('button', { name: 'Перенести' }))

    const form = await screen.findByRole('dialog', {
      name: `Заповніть поля для етапу «${target.name}»`,
    })
    expect(screen.queryByRole('dialog', { name: 'Воронка й етап' })).toBeNull()
    expect(api.deals[0]?.pipelineId).toBe(before)
    fireEvent.change(await within(form).findByRole('textbox', { name: 'Бюджет' }), {
      target: { value: '700' },
    })
    fireEvent.click(within(form).getByRole('button', { name: 'Зберегти' }))
    await waitFor(() => expect(api.deals[0]?.pipelineId).toBe(UPSELL_PIPELINE_ID))
    expect(api.deals[0]?.stageId).toBe(target.id)
    expect(api.sentCustom).toEqual([{ budget: '700' }])
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('поле группы «только чтение» в форме заполнения — без правки, с пояснением, не отправляется', async () => {
    const api = fakeDealCardApi()
    api.required = { [STAGES.decision]: ['budget', 'contract'] }
    const group = fieldGroup()
    const locked = fieldGroup({ nameUk: 'Бухгалтерія', position: 2 })
    api.me.permissions.fieldGroups[locked.id] = 'read'
    const fields = fakeCustomFieldsApi({
      groups: [group, locked],
      fields: [
        fieldDef({ groupId: group.id, code: 'budget', nameUk: 'Бюджет' }),
        fieldDef({ groupId: locked.id, code: 'contract', nameUk: 'Договір' }),
      ],
    })
    await renderCard({ api, fields })
    const path = screen.getByRole('list', { name: 'Етапи воронки' })
    fireEvent.click(within(path).getByRole('button', { name: 'Рішення' }))
    const dialog = await screen.findByRole('dialog', {
      name: 'Заповніть поля для етапу «Рішення»',
    })
    const readOnlyNote =
      'Ваша роль може лише переглядати: Договір. Попросіть заповнити того, хто має право їх змінювати.'
    expect(within(dialog).getByText(readOnlyNote)).toBeTruthy()
    expect(within(dialog).queryByRole('textbox', { name: 'Договір' })).toBeNull()
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Бюджет' }), {
      target: { value: '700' },
    })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }))
    // Ушёл только бюджет; договор по-прежнему пуст — та же форма, введённый бюджет на месте:
    // отказ его не записал.
    await waitFor(() => expect(api.sentCustom).toEqual([{ budget: '700' }]))
    const save = within(dialog).getByRole('button', { name: 'Зберегти' })
    await waitFor(() => expect(save.getAttribute('aria-busy')).not.toBe('true'))
    const budget = within(dialog).getByRole('textbox', { name: 'Бюджет' }) as HTMLInputElement
    expect(budget.value).toBe('700')
    expect(within(dialog).getByText(readOnlyNote)).toBeTruthy()
    expect(api.deals[0]?.stageId).toBe(STAGES.contact)
  })

  // Обязательные системные поля (тикет crm-fields/11): в той же форме, одним запросом со сменой этапа.
  describe('обязательные системные поля', () => {
    const toDecision = async (
      api: FakeDealCardApi,
      fields?: ReturnType<typeof fakeCustomFieldsApi>,
    ) => {
      await renderCard({ api, ...(fields ? { fields } : {}) })
      const path = screen.getByRole('list', { name: 'Етапи воронки' })
      fireEvent.click(within(path).getByRole('button', { name: 'Рішення' }))
      return screen.findByRole('dialog', { name: 'Заповніть поля для етапу «Рішення»' })
    }
    const save = (dialog: HTMLElement) =>
      fireEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }))

    it('пустые не уходят; заполненные уходят вместе с этапом', async () => {
      const api = fakeDealCardApi()
      api.requiredSystem = {
        [STAGES.decision]: [
          { code: 'amount', fillable: true },
          { code: 'contactPhone', fillable: true },
          { code: 'contactEmail', fillable: true },
        ],
      }
      const dialog = await toDecision(api)
      save(dialog)
      expect(await within(dialog).findAllByText('Заповніть поле.')).toHaveLength(3)
      expect(api.sentFill).toEqual([])

      fireEvent.change(within(dialog).getByLabelText('Сума * (EUR)'), { target: { value: 'сто' } })
      fireEvent.change(within(dialog).getByLabelText('Телефон контакту *'), {
        target: { value: '+380 50 000 00 11' },
      })
      fireEvent.change(within(dialog).getByLabelText('Email контакту *'), {
        target: { value: 'pokupets@example.com' },
      })
      save(dialog)
      expect(
        await within(dialog).findByText('Введіть суму числом, не більше двох знаків після коми.'),
      ).toBeTruthy()
      expect(api.sentFill).toEqual([])

      // 0 — «указали ноль»: поле заполнено.
      fireEvent.change(within(dialog).getByLabelText('Сума * (EUR)'), { target: { value: '0' } })
      save(dialog)
      await waitFor(() => expect(api.deals[0]?.stageId).toBe(STAGES.decision))
      expect(api.sentFill).toEqual([
        { amount: 0, contactPhone: '+380 50 000 00 11', contactEmail: 'pokupets@example.com' },
      ])
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    })

    it('ответственный из формы сделки не увидит — уведомление (тикет crm-build/33)', async () => {
      const api = fakeDealCardApi()
      api.requiredSystem = { [STAGES.decision]: [{ code: 'ownerId', fillable: true }] }
      const change = api.changeStage.bind(api)
      api.changeStage = async (...args) => ({
        ...(await change(...args)),
        warnings: ['OWNER_PIPELINE_HIDDEN'],
      })
      const dialog = await toDecision(api)
      const owner = within(dialog).getByLabelText('Відповідальний *') as HTMLSelectElement
      await waitFor(() => expect(owner.options.length).toBeGreaterThan(1))
      fireEvent.change(owner, { target: { value: owner.options[1]?.value } })
      save(dialog)
      expect(
        await screen.findByText(/Воронку закрито для ролі цього учасника: угоди він не побачить\./),
      ).toBeTruthy()
    })

    it('повтору отказали с новым полем — форма та же: введённое на месте и уходит снова', async () => {
      const api = fakeDealCardApi()
      api.required = { [STAGES.decision]: ['budget'] }
      api.requiredSystem = { [STAGES.decision]: [{ code: 'amount', fillable: true }] }
      const group = fieldGroup()
      const fields = fakeCustomFieldsApi({
        groups: [group],
        fields: [
          fieldDef({ groupId: group.id, code: 'budget', nameUk: 'Бюджет' }),
          fieldDef({ groupId: group.id, code: 'offer', nameUk: 'Що пропонуємо' }),
        ],
      })
      const dialog = await toDecision(api, fields)
      const amount = within(dialog).getByLabelText('Сума * (EUR)') as HTMLInputElement
      fireEvent.change(amount, { target: { value: '250' } })
      const budget = within(dialog).getByRole('textbox', { name: 'Бюджет' }) as HTMLInputElement
      fireEvent.change(budget, { target: { value: '700' } })

      // Пока форму заполняли, администратор потребовал на этапе ещё телефон и своё поле.
      api.required[STAGES.decision]?.push('offer')
      api.requiredSystem[STAGES.decision]?.push({ code: 'contactPhone', fillable: true })
      save(dialog)
      const phone = await within(dialog).findByLabelText('Телефон контакту *')
      expect(amount.isConnected).toBe(true)
      expect(amount.value).toBe('250')
      expect(budget.isConnected).toBe(true)
      expect(budget.value).toBe('700')
      fireEvent.change(phone, { target: { value: '+380 50 000 00 12' } })
      fireEvent.change(within(dialog).getByRole('textbox', { name: 'Що пропонуємо' }), {
        target: { value: 'Курс 2' },
      })
      save(dialog)
      await waitFor(() => expect(api.deals[0]?.stageId).toBe(STAGES.decision))
      expect(api.sentFill.at(-1)).toEqual({ amount: 250, contactPhone: '+380 50 000 00 12' })
      expect(api.sentCustom.at(-1)).toEqual({ budget: '700', offer: 'Курс 2' })
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    })

    describe('ответ на «Зберегти» потерялся, а сервер всё записал', () => {
      async function lost(api: FakeDealCardApi) {
        api.requiredSystem = { [STAGES.decision]: [{ code: 'amount', fillable: true }] }
        const dialog = await toDecision(api)
        const amount = within(dialog).getByLabelText('Сума * (EUR)')
        fireEvent.change(amount, { target: { value: '250' } })
        api.idempotency.loseNext = true
        save(dialog)
        expect(await within(dialog).findByRole('alert')).toBeTruthy()
        return { dialog, amount }
      }

      it('повтор с тем же ключом: форма закрыта, запись одна', async () => {
        const api = fakeDealCardApi()
        const { dialog } = await lost(api)
        save(dialog)
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
        expect(api.idempotency.keys).toHaveLength(2)
        expect(new Set(api.idempotency.keys).size).toBe(1)
        expect(api.sentFill).toEqual([{ amount: 250 }])
        expect(api.calls.filter((call) => call === 'stage')).toHaveLength(1)
        expect(screen.queryByRole('alert')).toBeNull()
      })

      it('введённое изменили — второй записи нет: форма закрыта, сообщение просит проверить сделку', async () => {
        const api = fakeDealCardApi()
        const { dialog, amount } = await lost(api)
        fireEvent.change(amount, { target: { value: '300' } })
        save(dialog)
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
        expect((await screen.findByRole('alert')).textContent).toBe(
          'Угоду вже змінила попередня спроба — з тодішніми значеннями. Нові значення не збережено: перевірте угоду.',
        )
        expect(api.sentFill).toEqual([{ amount: 250 }])
      })
    })

    it('отказ, введённое изменили — новый ключ', async () => {
      const api = fakeDealCardApi()
      api.requiredSystem = { [STAGES.decision]: [{ code: 'amount', fillable: true }] }
      const dialog = await toDecision(api)
      const amount = within(dialog).getByLabelText('Сума * (EUR)')
      fireEvent.change(amount, { target: { value: '250' } })
      api.idempotency.refuseNext = { status: 409, code: 'CONTACT_IS_PARTICIPANT' }
      save(dialog)
      expect(await within(dialog).findByRole('alert')).toBeTruthy()
      fireEvent.change(amount, { target: { value: '300' } })
      save(dialog)
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      expect(new Set(api.idempotency.keys).size).toBe(2)
      expect(api.sentFill).toEqual([{ amount: 300 }])
    })

    it.each([
      ['стёртая сумма — «не указана»', '', null],
      ['введённый 0 — указанный ноль', '0', 0],
    ])('правка суммы в карточке: %s', async (_name, typed, sent) => {
      const { api } = await renderCard()
      fireEvent.click(await screen.findByRole('button', { name: 'Змінити: Сума' }))
      const input = screen.getByRole('spinbutton', { name: 'Сума' })
      fireEvent.change(input, { target: { value: typed } })
      fireEvent.click(
        within(screen.getByRole('form', { name: 'Сума' })).getByRole('button', {
          name: 'Зберегти',
        }),
      )
      await waitFor(() => expect(api.sentUpdates).toEqual([{ amount: sent }]))
      await waitFor(() => expect(screen.getByTestId('deal-amount').textContent).toBe('0\u00a0€'))
    })

    it('заполнить не может — названия полей и просьба к администратору, без «Зберегти»', async () => {
      const api = fakeDealCardApi()
      api.requiredSystem = {
        [STAGES.decision]: [
          { code: 'organizationId', fillable: false },
          { code: 'contactPhone', fillable: false },
        ],
      }
      const dialog = await toDecision(api)
      expect(
        within(dialog).getByText(
          'Заповнити не можна: Організація, Телефон контакту. Зверніться до адміністратора.',
        ),
      ).toBeTruthy()
      expect(within(dialog).queryByRole('button', { name: 'Зберегти' })).toBeNull()
      expect(within(dialog).queryByRole('textbox')).toBeNull()
    })

    it('контакта нет — сначала выбор контакта; телефон спрашивается, только если у него его нет', async () => {
      const api = fakeDealCardApi({ deals: [sampleDeal({ primaryContactId: null })] })
      api.requiredSystem = {
        [STAGES.decision]: [
          { code: 'primaryContactId', fillable: true },
          { code: 'contactPhone', fillable: true },
        ],
      }
      const dialog = await toDecision(api)
      const choose = async (text: string, name: RegExp) => {
        fireEvent.change(within(dialog).getByRole('combobox', { name: 'Контакт *' }), {
          target: { value: text },
        })
        fireEvent.mouseDown(await within(dialog).findByRole('option', { name }))
      }
      expect(within(dialog).queryByLabelText('Телефон контакту *')).toBeNull()
      await choose('Петро', /Петро Мельник/)
      expect(await within(dialog).findByLabelText('Телефон контакту *')).toBeTruthy()
      fireEvent.click(within(dialog).getByRole('button', { name: 'Прибрати' }))
      await choose('Ірина', /Ірина Мельник/)
      expect(within(dialog).queryByLabelText('Телефон контакту *')).toBeNull()
      save(dialog)
      // Подставной API ждёт телефон в `fill`; важно, что ушёл контакт без пустого телефона.
      await waitFor(() => expect(api.sentFill).toEqual([{ primaryContactId: CONTACT_ID }]))
    })

    it('выигрыш: ответственный и дата закрытия', async () => {
      const api = fakeDealCardApi({ deals: [sampleDeal({ ownerId: null })] })
      api.requiredSystem = {
        win: [
          { code: 'ownerId', fillable: true },
          { code: 'expectedCloseDate', fillable: true },
        ],
      }
      await renderCard({ api })
      fireEvent.click(screen.getByRole('button', { name: 'Виграно' }))
      const dialog = await screen.findByRole('dialog', {
        name: 'Заповніть поля, щоб виграти угоду',
      })
      save(dialog)
      expect(await within(dialog).findByText('Виберіть зі списку.')).toBeTruthy()
      fireEvent.change(within(dialog).getByRole('combobox', { name: 'Відповідальний *' }), {
        target: { value: USER_ID },
      })
      typeWhole(within(dialog).getByLabelText('Очікувана дата закриття *'), '2026-12-31')
      save(dialog)
      await waitFor(() => expect(api.deals[0]?.status).toBe('won'))
      expect(api.sentFill).toEqual([{ ownerId: USER_ID, expectedCloseDate: '2026-12-31' }])
    })
  })
})

describe('карточка сделки: номер Pipedrive (тикет crm-pipedrive-sync/03)', () => {
  for (const language of ['uk', 'ru'] as const) {
    it(`сделка с номером — строка «Pipedrive: № 12345» (${language})`, async () => {
      await renderCard({
        api: fakeDealCardApi({ deals: [sampleDeal({ pipedriveId: 12345 })] }),
        language,
      })
      expect(screen.getByText('Pipedrive: № 12345')).toBeTruthy()
    })
  }

  it('сделка без номера — строки нет', async () => {
    await renderCard()
    expect(screen.queryByText(/Pipedrive/)).toBeNull()
  })
})

describe('карточка сделки: товары', () => {
  it('«Підставити» видна при расхождении сумм; после нажатия сумма сделки равна сумме строк', async () => {
    const { api } = await renderCard()
    // Целые суммы — без «,00», знак валюты узкий (модуль формата, тикет crm-pipedrive-look/05).
    expect(screen.getByTestId('deal-amount').textContent).toBe('100\u00a0€')
    expect(screen.getByTestId('products-total').textContent).toBe('200\u00a0€')
    fireEvent.click(screen.getByRole('button', { name: 'Підставити' }))
    await waitFor(() => expect(screen.getByTestId('deal-amount').textContent).toBe('200\u00a0€'))
    expect(api.deals[0]?.amount).toBe(200)
    expect(api.calls).toEqual(['applyProductsTotal'])
    expect(screen.queryByRole('button', { name: 'Підставити' })).toBeNull()
  })

  it('суммы совпадают — «Підставити» нет', async () => {
    await renderCard({ api: fakeDealCardApi({ deals: [sampleDeal({ amount: 200 })] }) })
    expect(screen.getByTestId('products-total')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Підставити' })).toBeNull()
  })
})

describe('карточка сделки: контакт и участники', () => {
  // Тикет crm-deals/21: поставить, заменить, убрать; скрытый контакт — не «контакта нет».
  describe('основной контакт сделки', () => {
    const withoutContact = (role: 'admin' | 'manager' = 'admin') =>
      fakeDealCardApi({
        role,
        deals: [sampleDeal({ primaryContactId: null, participants: [] })],
      })
    const addButton = () => screen.findByRole('button', { name: 'Додати контакт' })
    const search = () => screen.findByRole('combobox', { name: 'Знайти контакт' })
    async function menu(item: string) {
      await screen.findByRole('link', { name: 'Ірина Мельник' })
      fireEvent.click(screen.getByRole('button', { name: 'Дії з контактом' }))
      fireEvent.click(await screen.findByRole('menuitem', { name: item }))
    }

    it('без контакта: «Контакту немає», контакт не запрашивается, ошибок нет', async () => {
      const api = withoutContact()
      const contact = vi.spyOn(api, 'contact')
      await renderCard({ api })
      expect(await screen.findByText('Контакту немає.')).toBeTruthy()
      expect(screen.queryByText('Контакт поза вашим доступом.')).toBeNull()
      expect(screen.queryByRole('button', { name: 'Дії з контактом' })).toBeNull()
      expect(screen.queryByRole('alert')).toBeNull()
      expect(contact).not.toHaveBeenCalled()
    })

    it('«Додати контакт»: найти и выбрать; фокус — в поиске, потом на имени контакта', async () => {
      const api = withoutContact()
      await renderCard({ api })
      fireEvent.click(await addButton())
      const field = await search()
      expect(document.activeElement).toBe(field)
      fireEvent.change(field, { target: { value: 'Ірина' } })
      fireEvent.mouseDown(await screen.findByRole('option', { name: /Ірина Мельник/ }))
      const link = await screen.findByRole('link', { name: 'Ірина Мельник' })
      expect(api.deals[0]?.primaryContactId).toBe(CONTACT_ID)
      await waitFor(() => expect(document.activeElement).toBe(link))
      expect(screen.queryByText('Контакту немає.')).toBeNull()
      expect(screen.queryByRole('combobox', { name: 'Знайти контакт' })).toBeNull()
    })

    it('Escape и «Скасувати» закрывают поиск, фокус — на «Додати контакт»', async () => {
      const api = withoutContact()
      await renderCard({ api })
      fireEvent.click(await addButton())
      fireEvent.keyDown(await search(), { key: 'Escape' })
      await waitFor(async () => expect(document.activeElement).toBe(await addButton()))
      fireEvent.click(await addButton())
      const cancel = within(screen.getByRole('group', { name: 'Додати контакт' })).getByRole(
        'button',
        { name: 'Скасувати' },
      )
      cancel.focus()
      fireEvent.click(cancel)
      await waitFor(async () => expect(document.activeElement).toBe(await addButton()))
      expect(api.calls).toEqual([])
    })

    async function createNew(api: FakeDealCardApi) {
      const { contacts } = await renderCard({ api })
      // Созданный клиентом контактов виден и карточке сделки — как на сервере.
      const create = contacts.createContact
      contacts.createContact = async (...args) => {
        const created = await create(...args)
        api.contacts.push({ ...created, custom: {} })
        return created
      }
      fireEvent.click(await addButton())
      await search()
      fireEvent.click(screen.getByRole('button', { name: 'Новий контакт' }))
      const dialog = await screen.findByRole('dialog', { name: 'Новий контакт' })
      fireEvent.change(within(dialog).getByLabelText("Ім'я"), { target: { value: 'Оксана' } })
      fireEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }))
      return contacts
    }

    it('новый контакт: создаётся в окне и сразу становится контактом сделки', async () => {
      const api = withoutContact()
      const contacts = await createNew(api)
      const link = await screen.findByRole('link', { name: 'Оксана' })
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(contacts.calls).toEqual(['createContact'])
      expect(api.deals[0]?.primaryContactId).toBe(api.contacts.at(-1)?.id)
      await waitFor(() => expect(document.activeElement).toBe(link))
    })

    it('контакт создан, а в сделку не попал: сказано об этом, повтор второго не создаёт', async () => {
      const api = withoutContact()
      const update = api.update
      api.update = async () => {
        api.update = update
        throw new DealCardApiError(409, 'RECORDS_BUSY')
      }
      const contacts = await createNew(api)
      expect((await screen.findByRole('alert')).textContent).toContain('Записи саме змінював')
      expect(
        screen.getByText(/Контакт «Оксана» створено, але до угоди його не додано/),
      ).toBeTruthy()
      expect(api.deals[0]?.primaryContactId).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: 'Додати до угоди' }))
      await screen.findByRole('link', { name: 'Оксана' })
      expect(contacts.calls).toEqual(['createContact'])
    })

    it('«Додати до угоди»: кнопка с фокусом остаётся и пока идёт запрос, и после повторного отказа', async () => {
      const api = withoutContact()
      const update = api.update
      const busy = new DealCardApiError(409, 'RECORDS_BUSY')
      api.update = () => Promise.reject(busy)
      const contacts = await createNew(api)
      const button = await screen.findByRole('button', { name: 'Додати до угоди' })
      let refuse = (_: Error) => {}
      api.update = () =>
        new Promise((_, reject) => {
          refuse = reject
        })
      button.focus()
      fireEvent.click(button)
      await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
      expect(document.activeElement).toBe(button)
      expect(button.isConnected).toBe(true)

      refuse(busy)
      expect((await screen.findByRole('alert')).textContent).toContain('Записи саме змінював')
      expect(document.activeElement).toBe(button)
      expect(button.isConnected).toBe(true)

      api.update = update
      fireEvent.click(button)
      const link = await screen.findByRole('link', { name: 'Оксана' })
      await waitFor(() => expect(document.activeElement).toBe(link))
      expect(contacts.calls).toEqual(['createContact'])
    })

    it('«Прибрати контакт» — после подтверждения; сделка остаётся, фокус — на «Додати контакт»', async () => {
      const api = fakeDealCardApi()
      await renderCard({ api })
      await menu('Прибрати контакт')
      const dialog = await screen.findByRole('dialog', { name: 'Прибрати контакт з угоди?' })
      expect(api.calls).toEqual([])
      expect(dialog.textContent).toContain('«Ірина Мельник» більше не буде контактом цієї угоди')
      fireEvent.click(within(dialog).getByRole('button', { name: 'Прибрати' }))
      expect(await screen.findByText('Контакту немає.')).toBeTruthy()
      expect(api.deals[0]?.primaryContactId).toBeNull()
      expect(api.contacts.some((contact) => contact.id === CONTACT_ID)).toBe(true)
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      await waitFor(async () => expect(document.activeElement).toBe(await addButton()))
    })

    it('снять не вышло — причина в окне, контакт на месте', async () => {
      const api = fakeDealCardApi()
      api.update = async () => {
        throw new DealCardApiError(403, 'PERMISSION_DENIED')
      }
      await renderCard({ api })
      await menu('Прибрати контакт')
      const dialog = await screen.findByRole('dialog', { name: 'Прибрати контакт з угоди?' })
      fireEvent.click(within(dialog).getByRole('button', { name: 'Прибрати' }))
      expect((await within(dialog).findByRole('alert')).textContent).toBe('Немає права на цю дію.')
      expect(screen.getByRole('link', { name: 'Ірина Мельник' })).toBeTruthy()
    })

    it('контакт есть, но скрыт от роли: «поза вашим доступом», а не «немає» и не прочерк', async () => {
      const api = fakeDealCardApi({ deals: [sampleDeal({ participants: [] })] })
      api.contacts = []
      await renderCard({ api })
      // Блок «Контакт» и строка «Підсумку».
      await waitFor(() =>
        expect(screen.getAllByText('Контакт поза вашим доступом.')).toHaveLength(2),
      )
      expect(screen.queryByText('Контакту немає.')).toBeNull()
      expect(screen.queryByRole('button', { name: 'Додати контакт' })).toBeNull()
      expect(screen.queryByRole('button', { name: 'Дії з контактом' })).toBeNull()
    })

    it('без права менять сделку или видеть контакты «Додати контакт» нет; без права создавать — нет «Новий контакт»', async () => {
      const reader = withoutContact()
      reader.me.permissions.actions.deals = ['view']
      await renderCard({ api: reader })
      expect(await screen.findByText('Контакту немає.')).toBeTruthy()
      expect(screen.queryByRole('button', { name: 'Додати контакт' })).toBeNull()
      cleanup()

      const blind = withoutContact()
      blind.me.permissions.actions.contacts = []
      await renderCard({ api: blind })
      expect(await screen.findByText('Контакту немає.')).toBeTruthy()
      expect(screen.queryByRole('button', { name: 'Додати контакт' })).toBeNull()
      cleanup()

      const viewer = withoutContact()
      viewer.me.permissions.actions.contacts = ['view']
      await renderCard({ api: viewer })
      fireEvent.click(await addButton())
      await search()
      expect(screen.queryByRole('button', { name: 'Новий контакт' })).toBeNull()
    })

    it('axe: блок без контакта, с открытым поиском и окно снятия — без нарушений', async () => {
      await renderCard({ api: withoutContact() })
      fireEvent.click(await addButton())
      const block = (await search()).closest('details') as HTMLElement
      expect(await axeViolations(block)).toEqual([])
      cleanup()

      await renderCard()
      await menu('Прибрати контакт')
      expect(await axeViolations(await screen.findByRole('dialog'))).toEqual([])
    })
  })

  it('основной контакт с телефоном tel: и пометкой «можливий дубль»; участник — добавить, сменить роль, убрать', async () => {
    const api = fakeDealCardApi()
    const newcomer = '00000000-0000-4000-9200-0000000000c3'
    api.contacts.push({
      id: newcomer,
      firstName: 'Оксана',
      lastName: 'Бондар',
      organizationId: null,
      possibleDuplicate: false,
      phones: ['+380671112233'],
      emails: [],
      custom: {},
    })
    await renderCard({ api })
    // Телефон — в поле контакта (тикет crm-pipedrive-look/31): ссылка tel: с номером по группам.
    const phone = await screen.findByRole('link', { name: '+380 50 123 4567' })
    expect(phone.getAttribute('href')).toBe('tel:+380501234567')
    expect(screen.getByText('можливий дубль')).toBeTruthy()
    await screen.findByText('Петро Мельник')

    fireEvent.click(screen.getByRole('button', { name: '+ Учасник' }))
    const roles = screen.getAllByRole('textbox', { name: 'Роль' })
    fireEvent.change(roles[roles.length - 1] as HTMLElement, { target: { value: 'Батько' } })
    fireEvent.change(screen.getByRole('combobox', { name: 'Знайти контакт' }), {
      target: { value: 'Оксана' },
    })
    const option = await screen.findByRole('option', { name: /Оксана Бондар/ })
    // Номер в подсказке не переносится посередине строки (тикет crm-build/19).
    expect(option.querySelector('.whitespace-nowrap')?.textContent).toBe('+380 67 111 2233')
    fireEvent.mouseDown(option)
    await screen.findByText('Оксана Бондар')
    expect(api.deals[0]?.participants).toEqual([
      { contactId: '00000000-0000-4000-9200-0000000000c2', role: 'Платник' },
      { contactId: newcomer, role: 'Батько' },
    ])

    const petro = screen.getByRole('form', { name: 'Роль: Петро Мельник' })
    fireEvent.change(within(petro).getByRole('textbox', { name: 'Роль' }), {
      target: { value: 'Мама' },
    })
    fireEvent.click(within(petro).getByRole('button', { name: 'Зберегти роль' }))
    await waitFor(() => expect(api.deals[0]?.participants[0]?.role).toBe('Мама'))

    fireEvent.click(screen.getByRole('button', { name: 'Прибрати Оксана Бондар' }))
    await waitFor(() => expect(screen.queryByText('Оксана Бондар')).toBeNull())
    expect(api.calls).toEqual(['addParticipant', 'updateParticipant', 'removeParticipant'])
  })

  // Тикет crm-deals/19: два запроса — создать контакт и добавить его; обрыв на любом и повтор не
  // дают второго клиента.
  describe('новый контакт участником', () => {
    async function openNew(api = fakeDealCardApi()) {
      await renderCard({ api })
      fireEvent.click(await screen.findByRole('button', { name: '+ Учасник' }))
      fireEvent.click(screen.getByRole('button', { name: 'Новий контакт' }))
      const form = screen
        .getByRole('button', { name: 'Створити й додати' })
        .closest('form') as HTMLFormElement
      const fill = (name: string, value: string) =>
        fireEvent.change(within(form).getByLabelText(name), { target: { value } })
      const submit = () =>
        fireEvent.click(within(form).getByRole('button', { name: 'Створити й додати' }))
      fill('Ім’я', 'Оксана')
      const before = api.contacts.length
      const created = () => api.contacts.slice(before).map(({ firstName }) => firstName)
      const participants = () => api.deals[0]?.participants.length
      return { api, form, fill, submit, created, participants, was: participants() ?? 0 }
    }

    it('ответ о создании потерян, повтор — один контакт, один ключ', async () => {
      const { api, submit, created, participants, was } = await openNew()
      api.idempotency.loseNext = true
      submit()
      await screen.findByRole('alert')
      expect(created()).toEqual(['Оксана'])
      expect(participants()).toBe(was)

      submit()
      await waitFor(() => expect(participants()).toBe(was + 1))
      expect(created()).toEqual(['Оксана'])
      expect(api.idempotency.keys).toHaveLength(2)
      expect(new Set(api.idempotency.keys).size).toBe(1)
    })

    it.each([
      ['не дошло', false],
      ['дошло, а ответ потерян', true],
    ])('добавление %s, повтор — тот же контакт, один участник', async (_label, reached) => {
      const { api, submit, created, participants, was } = await openNew()
      const add = api.addParticipant
      api.addParticipant = async (...args) => {
        api.addParticipant = add
        if (reached) await add(...args)
        throw new TypeError('Failed to fetch')
      }
      submit()
      await screen.findByRole('alert')
      // Роль между попытками исправили: действует последняя.
      const roles = screen.getAllByRole('textbox', { name: 'Роль' })
      fireEvent.change(roles.at(-1) as HTMLElement, { target: { value: 'Мама' } })
      submit()
      await waitFor(() =>
        expect(screen.queryByRole('button', { name: 'Створити й додати' })).toBeNull(),
      )
      expect(api.deals[0]?.participants.at(-1)?.role).toBe('Мама')
      expect(created()).toEqual(['Оксана'])
      expect(participants()).toBe(was + 1)
      await screen.findByText('Оксана')
    })

    it('контакт создан, поля исправили — форма говорит о нём, а не молча создаёт второго', async () => {
      const { api, fill, submit, created, participants, was } = await openNew()
      const add = api.addParticipant
      api.addParticipant = async () => {
        api.addParticipant = add
        throw new TypeError('Failed to fetch')
      }
      submit()
      await screen.findByRole('alert')
      fill('Телефон', '067 555 44 33')
      submit()
      await waitFor(() =>
        expect(screen.getByRole('alert').textContent).toContain('попередня спроба'),
      )
      expect(created()).toEqual(['Оксана'])

      // Нажали ещё раз, уже зная о первом, — создаётся ещё один, как и сказано в сообщении.
      submit()
      await waitFor(() => expect(participants()).toBe(was + 1))
      expect(created()).toEqual(['Оксана', 'Оксана'])
      expect(api.contacts.at(-1)?.phones).toEqual(['067 555 44 33'])
    })

    it.each(['067 555 44 33', '612 345 678', '12-34', '032 212 34 56 доб. 12'])(
      'телефон «%s» сохраняется как введён',
      async (phone) => {
        const { api, fill, submit, participants, was } = await openNew()
        fill('Телефон', phone)
        submit()
        await waitFor(() => expect(participants()).toBe(was + 1))
        expect(api.contacts.at(-1)?.phones).toEqual([phone])
      },
    )

    it('телефон без цифр — причина у поля, контакт не создан', async () => {
      const { form, fill, submit, created } = await openNew()
      fill('Телефон', 'не сказав')
      submit()
      expect(within(form).getByRole('alert').textContent).toBe(
        'У номері має бути хоча б одна цифра, а весь текст — не довший за 100 знаків.',
      )
      expect(created()).toEqual([])
    })
  })
})

describe('карточка сделки: лента', () => {
  it('фильтр «Нотатки» оставляет только заметки; новая заметка встаёт сверху без перезагрузки', async () => {
    const { timeline } = await renderCard()
    const all = await historyList()
    expect(within(all).getAllByRole('listitem')).toHaveLength(4)
    expect(within(all).getByText('Етап', { exact: false }).textContent).toBe(
      'Етап: Новий лід → Контакт',
    )

    fireEvent.click(screen.getByRole('tab', { name: 'Нотатки (2)' }))
    await waitFor(async () =>
      expect(within(await historyList()).getAllByRole('listitem')).toHaveLength(2),
    )
    const notes = await historyList()
    expect(
      within(notes)
        .getAllByRole('article')
        .map((item) => item.getAttribute('aria-label')),
    ).toEqual(['Нотатка', 'Нотатка'])

    // Поле заметки — редактор с форматированием (тикет crm-pipedrive-look/45): contentEditable.
    const editor = screen.getByRole('textbox', { name: 'Текст нотатки' })
    editor.textContent = 'Передзвонити в понеділок'
    fireEvent.input(editor)
    fireEvent.click(screen.getByRole('button', { name: 'Зберегти нотатку' }))
    await waitFor(async () =>
      expect(within(await historyList()).getAllByRole('listitem')).toHaveLength(3),
    )
    const first = within(await historyList()).getAllByRole('listitem')[0]
    expect(first?.textContent).toContain('Передзвонити в понеділок')
    expect(timeline.items.filter((item) => item.kind === 'note')).toHaveLength(3)
  })

  it('заметка ключа API — название ключа с пометкой «ключ API»; с правом «видаляти» её можно изменить', async () => {
    await renderCard({
      timeline: fakeTimelineApi([
        {
          kind: 'note',
          id: '00000000-0000-4000-9300-100000000009',
          occurredAt: '2026-11-06T10:00:00.000Z',
          actorId: null,
          actorApiKeyId: '00000000-0000-4000-9400-000000000001',
          actorName: 'Інтеграція n8n',
          note: {
            text: 'Нотатка від автоматизації',
            truncated: false,
            updatedAt: '2026-11-06T10:00:00.000Z',
          },
        },
      ]),
    })
    const [item] = within(await historyList()).getAllByRole('listitem')
    expect(item?.textContent).toContain('Інтеграція n8n (ключ API)')
    expect(within(item as HTMLElement).getByRole('button', { name: 'Змінити' })).toBeTruthy()
  })

  it('файл больше 25 МБ отклоняется до отправки', async () => {
    const { timeline } = await renderCard()
    fireEvent.click(screen.getByRole('tab', { name: 'Файл' }))
    const input = screen.getByLabelText('Файл', { selector: 'input' }) as HTMLInputElement
    const big = new File(['x'], 'відео.mp4', { type: 'video/mp4' })
    Object.defineProperty(big, 'size', { value: 25 * 1024 * 1024 + 1 })
    fireEvent.change(input, { target: { files: [big] } })
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Файл «відео.mp4» більший за 25 МБ — його не надіслано.',
    )
    expect(timeline.uploads).toHaveLength(0)

    const small = new File(['%PDF-'], 'рахунок.pdf', { type: 'application/pdf' })
    fireEvent.change(input, { target: { files: [small] } })
    await screen.findByRole('button', { name: 'рахунок.pdf' })
    expect(timeline.uploads.map((file) => file.name)).toEqual(['рахунок.pdf'])
  })
})

/** Пункты меню «⋯» заметки (тикет crm-pipedrive-look/55: «Видалити нотатку» — там); Esc закрывает. */
async function noteMenu(note: HTMLElement): Promise<(string | null)[]> {
  fireEvent.click(within(note).getByRole('button', { name: 'Дії з нотаткою' }))
  const menu = await screen.findByRole('menu', { name: 'Дії з нотаткою' })
  const items = within(menu)
    .getAllByRole('menuitem')
    .map((item) => item.textContent)
  fireEvent.keyDown(menu, { key: 'Escape' })
  await waitFor(() => expect(screen.queryByRole('menu', { name: 'Дії з нотаткою' })).toBeNull())
  return items
}

describe('карточка сделки: права', () => {
  it('менеджер без права удалять не видит этих кнопок; свою сделку передать может (тикет crm-pipedrive-look/78)', async () => {
    await renderCard({ api: fakeDealCardApi({ role: 'manager' }) })
    expect(screen.getByRole('button', { name: 'Власник — змінити відповідального' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Інші дії з угодою' }))
    const menu = await screen.findByRole('menu')
    expect(
      within(menu)
        .getAllByRole('menuitem')
        .map((item) => item.textContent),
    ).toEqual(['Виграно з датою…', 'В архів', "Об'єднати з…", 'Дублювати', 'Створити допродаж'])
    // Свою заметку менеджер удаляет, чужую — нет.
    const notes = within(await historyList()).getAllByRole('article', { name: 'Нотатка' })
    const own = notes.find((note) => note.textContent?.includes('Своя нотатка'))
    const foreign = notes.find((note) => note.textContent?.includes('Чужа нотатка'))
    expect(await noteMenu(own as HTMLElement)).toContain('Видалити нотатку')
    expect(await noteMenu(foreign as HTMLElement)).not.toContain('Видалити нотатку')
    expect(within(foreign as HTMLElement).queryByRole('button', { name: 'Змінити' })).toBeNull()
  })

  it('администратор меняет ответственного, удаляет сделку и чужие заметки', async () => {
    const api = fakeDealCardApi({ role: 'admin' })
    const { router } = await renderCard({ api })
    fireEvent.click(screen.getByRole('button', { name: 'Власник — змінити відповідального' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Загальна черга' }))
    await waitFor(() => expect(api.deals[0]?.ownerId).toBeNull())
    expect(screen.getByText('Загальна черга', { selector: '.deal-card__owner-name' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Взяти в роботу' })).toBeTruthy()

    const foreign = within(await historyList())
      .getAllByRole('article', { name: 'Нотатка' })
      .find((note) => note.textContent?.includes('Чужа нотатка'))
    expect(await noteMenu(foreign as HTMLElement)).toContain('Видалити нотатку')

    fireEvent.click(screen.getByRole('button', { name: 'Інші дії з угодою' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Видалити угоду' }))
    const dialog = await screen.findByRole('dialog', { name: 'Видалити угоду?' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Видалити' }))
    await waitFor(() => expect(api.calls).toContain('remove'))
    await waitFor(() => expect(router.state.location.pathname).toBe('/p/alpi/deals'))
    expect((await screen.findByRole('heading', { level: 1 })).textContent).toBe('Угоди')
  })

  it('чужая или удалённая сделка — «Немає доступу» без её данных', async () => {
    const api = fakeDealCardApi({
      deals: [
        sampleDeal(),
        sampleDeal({
          id: FOREIGN_DEAL_ID,
          title: 'Чужа угода',
          deletedAt: '2026-11-10T00:00:00.000Z',
        }),
      ],
    })
    await renderCard({ api, dealId: FOREIGN_DEAL_ID })
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Немає доступу')
    expect(screen.queryByText('Чужа угода', { exact: false })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Виграно' })).toBeNull()
  })

  it('название сделки на канбане ведёт на её карточку', async () => {
    const kanban = fakeDealsApi([fakeDeal({ id: DEAL_ID, title: TITLE })])
    const { router } = await renderCard({ kanban, path: '/p/alpi/deals' })
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Угоди')
    const link = await screen.findByRole('link', { name: TITLE })
    router.history.push(link.getAttribute('href') as string)
    await waitFor(() => expect(router.state.location.pathname).toBe(`/p/alpi/deals/${DEAL_ID}`))
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(TITLE))
    expect(screen.getByRole('button', { name: 'Виграно' })).toBeTruthy()
  })
})

describe('карточка сделки: допродажа', () => {
  it('у контакта уже есть открытая сделка в воронке допродаж — подсказка со ссылкой, допродажа создаётся', async () => {
    const existing = sampleDeal({
      id: '00000000-0000-4000-9200-000000000002',
      title: 'Ірина Мельник — допродаж',
      pipelineId: UPSELL_PIPELINE_ID,
      stageId: STAGES.upsellFirst,
      primaryContactId: CONTACT_ID,
    })
    const api = fakeDealCardApi({ deals: [sampleDeal({ status: 'won' }), existing] })
    await renderCard({ api })
    fireEvent.click(screen.getByRole('button', { name: 'Створити допродаж' }))
    const dialog = await screen.findByRole('dialog', { name: 'Нова угода-допродаж' })
    expect(
      (within(dialog).getByRole('combobox', { name: 'Воронка' }) as HTMLSelectElement).value,
    ).toBe(UPSELL_PIPELINE_ID)
    // Название — как по умолчанию в API: имя основного контакта и «допродаж».
    await waitFor(() =>
      expect(
        (within(dialog).getByRole('textbox', { name: 'Назва' }) as HTMLInputElement).value,
      ).toBe('Ірина Мельник — допродаж'),
    )
    const link = await within(dialog).findByRole('link', { name: existing.title })
    expect(link.getAttribute('href')).toBe(`/p/alpi/deals/${existing.id}`)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Створити' }))
    await waitFor(() => expect(api.deals).toHaveLength(3))
    expect(api.deals[2]).toMatchObject({
      status: 'open',
      pipelineId: UPSELL_PIPELINE_ID,
      primaryContactId: CONTACT_ID,
    })
  })

  it('сделка без контакта (тикет crm-deals/20): допродажа создаётся, подсказки об открытых сделках нет', async () => {
    const api = fakeDealCardApi({
      deals: [sampleDeal({ status: 'won', primaryContactId: null, participants: [] })],
    })
    await renderCard({ api })
    fireEvent.click(screen.getByRole('button', { name: 'Створити допродаж' }))
    const dialog = await screen.findByRole('dialog', { name: 'Нова угода-допродаж' })
    // Название — по организации, как у сервера (тикет crm-deals/21).
    await waitFor(() =>
      expect(
        (within(dialog).getByRole('textbox', { name: 'Назва' }) as HTMLInputElement).value,
      ).toBe('Студія Мельник — допродаж'),
    )
    fireEvent.click(within(dialog).getByRole('button', { name: 'Створити' }))
    await waitFor(() => expect(api.deals).toHaveLength(2))
    expect(api.deals[1]?.primaryContactId).toBeNull()
  })

  it('у контакта нет открытых сделок — без подсказки; допродажа создаётся и открывается', async () => {
    const api = fakeDealCardApi({ deals: [sampleDeal({ status: 'won' })] })
    const { router } = await renderCard({ api })
    fireEvent.click(screen.getByRole('button', { name: 'Створити допродаж' }))
    const dialog = await screen.findByRole('dialog', { name: 'Нова угода-допродаж' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Створити' }))
    await waitFor(() => expect(api.deals).toHaveLength(2))
    const created = api.deals[1]
    expect(created?.pipelineId).toBe(UPSELL_PIPELINE_ID)
    await waitFor(() => expect(router.state.location.pathname).toBe(`/p/alpi/deals/${created?.id}`))
    expect(
      await screen.findByRole('heading', { level: 1, name: 'Ірина Мельник — допродаж' }),
    ).toBeTruthy()
  })

  it('ответ на допродажу потерялся, нажали ещё раз — допродажа одна; окно заново — вторая создаётся', async () => {
    const api = fakeDealCardApi({ deals: [sampleDeal({ status: 'won' })] })
    api.idempotency.loseNext = true
    const { router } = await renderCard({ api })
    const open = async () => {
      fireEvent.click(await screen.findByRole('button', { name: 'Створити допродаж' }))
      return screen.findByRole('dialog', { name: 'Нова угода-допродаж' })
    }
    const dialog = await open()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Створити' }))
    await within(dialog).findByText('Не вдалося виконати дію. Спробуйте ще раз.')
    expect(api.deals).toHaveLength(2)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Створити' }))
    await waitFor(() =>
      expect(router.state.location.pathname).toBe(`/p/alpi/deals/${api.deals[1]?.id}`),
    )
    expect(api.deals).toHaveLength(2)

    await router.navigate({
      to: '/p/$code/deals/$dealId',
      params: { code: 'alpi', dealId: DEAL_ID },
    })
    const second = await open()
    fireEvent.click(within(second).getByRole('button', { name: 'Створити' }))
    await waitFor(() => expect(api.deals).toHaveLength(3))
  })

  it('ответ 403 на допродажу потерян, название изменили — уходит новое, допродажа создаётся', async () => {
    const api = fakeDealCardApi({ deals: [sampleDeal({ status: 'won' })] })
    api.idempotency.loseNext = true
    api.idempotency.refuseNext = { status: 403, code: 'PERMISSION_DENIED' }
    await renderCard({ api })
    fireEvent.click(screen.getByRole('button', { name: 'Створити допродаж' }))
    const dialog = await screen.findByRole('dialog', { name: 'Нова угода-допродаж' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Створити' }))
    await within(dialog).findByText('Не вдалося виконати дію. Спробуйте ще раз.')
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Назва' }), {
      target: { value: 'Інший курс' },
    })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Створити' }))
    await waitFor(() => expect(api.deals).toHaveLength(2))
    expect(api.deals[1]?.title).toBe('Інший курс')
  })

  it('ответ на допродажу потерялся, название изменили — ссылка на созданную, второй молча нет', async () => {
    const api = fakeDealCardApi({ deals: [sampleDeal({ status: 'won' })] })
    api.idempotency.loseNext = true
    await renderCard({ api })
    fireEvent.click(screen.getByRole('button', { name: 'Створити допродаж' }))
    const dialog = await screen.findByRole('dialog', { name: 'Нова угода-допродаж' })
    const create = within(dialog).getByRole('button', { name: 'Створити' })
    fireEvent.click(create)
    await within(dialog).findByText('Не вдалося виконати дію. Спробуйте ще раз.')
    fireEvent.change(within(dialog).getByRole('textbox', { name: 'Назва' }), {
      target: { value: 'Інший курс' },
    })
    fireEvent.click(create)
    const alert = await within(dialog).findByText(/^Угоду вже створила попередня спроба/)
    expect(within(alert).getByRole('link').getAttribute('href')).toBe(
      `/p/alpi/deals/${api.deals[1]?.id}`,
    )
    expect(api.deals).toHaveLength(2)
  })

  // Телефон и email в предложенное название не попадают (тикет crm-integrations-api/21).
  it.each([
    ['у контакта вместо имени телефон', '+380 67 765 4321', null],
    ['у контакта вместо имени email', 'olena@example.com', null],
    ['телефон поделён между именем и фамилией', '+380', '67 765 43 21'],
    // Контакт вне доступа: название берётся из сделки, а в старой сделке приёма в нём телефон.
    ['контакта не видно, телефон в названии сделки', null, null],
  ])(
    '%s — предложено «Без імені — допродаж», введённое название остаётся',
    async (_, firstName, lastName) => {
      const deal = sampleDeal({ status: 'won', title: '+380 67 765 4321 · Вебінар' })
      const api = fakeDealCardApi({ deals: [deal] })
      api.contacts = api.contacts.flatMap((contact) => {
        if (contact.id !== CONTACT_ID) return [contact]
        return firstName === null ? [] : [{ ...contact, firstName, lastName }]
      })
      await renderCard({ api })
      fireEvent.click(screen.getByRole('button', { name: 'Створити допродаж' }))
      const dialog = await screen.findByRole('dialog', { name: 'Нова угода-допродаж' })
      const title = within(dialog).getByRole('textbox', { name: 'Назва' }) as HTMLInputElement
      expect(title.value).toBe('Без імені — допродаж')
      fireEvent.change(title, { target: { value: 'Дзвінок 067 765 43 21' } })
      expect(title.value).toBe('Дзвінок 067 765 43 21')
    },
  )

  // Обязательные поля (тикет crm-fields/04): допродажа встаёт на первый этап выбранной воронки.
  it('обязательные поля первого этапа воронки допродаж — в окне; без значения не уходит, со значением — уходит с допродажей', async () => {
    const api = fakeDealCardApi({ deals: [sampleDeal({ status: 'won' })] })
    api.required = { [STAGES.upsellFirst]: ['offer'] }
    const group = fieldGroup()
    const fields = fakeCustomFieldsApi({
      groups: [group],
      fields: [
        fieldDef({
          groupId: group.id,
          code: 'offer',
          nameUk: 'Що пропонуємо',
          required: {
            mode: 'stages',
            stages: [{ pipelineId: UPSELL_PIPELINE_ID, stageId: STAGES.upsellFirst }],
          },
        }),
        fieldDef({
          groupId: group.id,
          code: 'budget',
          nameUk: 'Бюджет',
          position: 2,
          required: {
            mode: 'stages',
            stages: [{ pipelineId: PIPELINE_ID, stageId: STAGES.decision }],
          },
        }),
      ],
    })
    await renderCard({ api, fields })
    fireEvent.click(screen.getByRole('button', { name: 'Створити допродаж' }))
    const dialog = await screen.findByRole('dialog', { name: 'Нова угода-допродаж' })
    const offer = await within(dialog).findByRole('textbox', { name: 'Що пропонуємо' })
    expect(within(dialog).queryByRole('textbox', { name: 'Бюджет' })).toBeNull()

    fireEvent.click(within(dialog).getByRole('button', { name: 'Створити' }))
    expect(await within(dialog).findByText('Заповніть поле.')).toBeTruthy()
    expect(api.calls).not.toContain('upsell')

    fireEvent.change(offer, { target: { value: 'Курс 2' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Створити' }))
    await waitFor(() => expect(api.deals).toHaveLength(2))
    expect(api.sentCustom).toEqual([{ offer: 'Курс 2' }])
    expect(api.deals[1]?.custom).toEqual({ offer: 'Курс 2' })
  })

  it('обязательные системные поля первого этапа (тикет crm-fields/11) — в окне после отказа, введённое остаётся', async () => {
    const api = fakeDealCardApi({ deals: [sampleDeal({ status: 'won' })] })
    api.requiredSystem = { [STAGES.upsellFirst]: [{ code: 'amount', fillable: true }] }
    await renderCard({ api })
    fireEvent.click(screen.getByRole('button', { name: 'Створити допродаж' }))
    const dialog = await screen.findByRole('dialog', { name: 'Нова угода-допродаж' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Створити' }))
    fireEvent.change(await within(dialog).findByLabelText('Сума * (EUR)'), {
      target: { value: '450,50' },
    })
    expect(api.deals).toHaveLength(1)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Створити' }))
    await waitFor(() => expect(api.deals).toHaveLength(2))
    expect(api.sentFill).toEqual([{ amount: 450.5 }])
  })

  // Тикет crm-fields/11: «Перенести товари» сам заполняет обязательные товары.
  describe('обязательные товары первого этапа', () => {
    async function refusedUpsell(api: FakeDealCardApi) {
      api.requiredSystem = { [STAGES.upsellFirst]: [{ code: 'products', fillable: true }] }
      await renderCard({ api })
      fireEvent.click(screen.getByRole('button', { name: 'Створити допродаж' }))
      return screen.findByRole('dialog', { name: 'Нова угода-допродаж' })
    }
    const create = (dialog: HTMLElement) =>
      fireEvent.click(within(dialog).getByRole('button', { name: 'Створити' }))
    const withProducts = (dialog: HTMLElement) =>
      fireEvent.click(within(dialog).getByRole('checkbox', { name: 'Перенести товари' }))

    it('с «Перенести товари» форма строку не требует', async () => {
      const api = fakeDealCardApi({ deals: [sampleDeal({ status: 'won' })] })
      const dialog = await refusedUpsell(api)
      create(dialog)
      expect(await within(dialog).findByRole('group', { name: 'Товари *' })).toBeTruthy()
      withProducts(dialog)
      expect(within(dialog).queryByRole('group', { name: 'Товари *' })).toBeNull()
      create(dialog)
      await waitFor(() => expect(api.deals).toHaveLength(2))
      expect(api.deals[1]?.products).toHaveLength(1)
      expect(api.sentFill).toEqual([])
    })

    it('перенести нечего (товары в архиве) — отказ, и строка набирается в форме', async () => {
      const api = fakeDealCardApi({ deals: [sampleDeal({ status: 'won' })] })
      api.notCopied = ['products']
      const dialog = await refusedUpsell(api)
      withProducts(dialog)
      create(dialog)
      expect(await within(dialog).findByRole('group', { name: 'Товари *' })).toBeTruthy()
      expect(api.deals).toHaveLength(1)
    })
  })

  // Тикет crm-deals/32: допродажа — из сделки в любом статусе, у открытой и проигранной — в «⋯».
  it.each(['open', 'lost'] as const)(
    'из сделки «%s» — пунктом меню; «Перенести товари» выключено, включённое переносит строки',
    async (status) => {
      const api = fakeDealCardApi({ deals: [sampleDeal({ status, currency: 'UAH' })] })
      const { router } = await renderCard({ api })
      expect(screen.queryByRole('button', { name: 'Створити допродаж' })).toBeNull()
      const open = async () => {
        await chooseMore('Створити допродаж')
        return screen.findByRole('dialog', { name: 'Нова угода-допродаж' })
      }
      const plain = await open()
      const off = within(plain).getByRole('checkbox', { name: 'Перенести товари' })
      expect((off as HTMLInputElement).checked).toBe(false)
      fireEvent.click(within(plain).getByRole('button', { name: 'Створити' }))
      await waitFor(() => expect(api.deals).toHaveLength(2))
      expect(api.deals[1]).toMatchObject({ status: 'open', products: [], currency: 'EUR' })
      await waitFor(() =>
        expect(router.state.location.pathname).toBe(`/p/alpi/deals/${api.deals[1]?.id}`),
      )

      await router.navigate({
        to: '/p/$code/deals/$dealId',
        params: { code: 'alpi', dealId: DEAL_ID },
      })
      await screen.findByRole('heading', { level: 1, name: TITLE })
      const full = await open()
      fireEvent.click(within(full).getByRole('checkbox', { name: 'Перенести товари' }))
      fireEvent.click(within(full).getByRole('button', { name: 'Створити' }))
      await waitFor(() => expect(api.deals).toHaveLength(3))
      expect(api.deals[2]).toMatchObject({
        status: 'open',
        amount: 0,
        currency: 'UAH',
        products: api.deals[0]?.products,
      })
    },
  )

  it('у сделки нет товаров — «Перенести товари» нет', async () => {
    const api = fakeDealCardApi({
      deals: [sampleDeal({ status: 'won', products: [], productsTotal: 0 })],
    })
    await renderCard({ api })
    fireEvent.click(screen.getByRole('button', { name: 'Створити допродаж' }))
    const dialog = await screen.findByRole('dialog', { name: 'Нова угода-допродаж' })
    expect(within(dialog).queryByRole('checkbox')).toBeNull()
  })

  it('нет организации и части товаров — окно называет это, «Відкрити нову угоду» открывает допродажу', async () => {
    const api = fakeDealCardApi({ deals: [sampleDeal({ status: 'won' })] })
    api.notCopied = ['organization', 'products']
    const { router } = await renderCard({ api })
    fireEvent.click(screen.getByRole('button', { name: 'Створити допродаж' }))
    const dialog = await screen.findByRole('dialog', { name: 'Нова угода-допродаж' })
    fireEvent.click(within(dialog).getByRole('checkbox', { name: 'Перенести товари' }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Створити' }))
    const partial = await screen.findByRole('dialog', { name: 'Скопійовано не все' })
    expect(within(partial).getAllByRole('listitem')).toHaveLength(2)
    expect(partial.textContent).toContain('Організація: вона в кошику.')
    fireEvent.click(within(partial).getByRole('button', { name: 'Відкрити нову угоду' }))
    await waitFor(() =>
      expect(router.state.location.pathname).toBe(`/p/alpi/deals/${api.deals[1]?.id}`),
    )
  })
})

/** Пункт `name` меню «⋯» карточки. */
async function chooseMore(name: string) {
  fireEvent.click(await screen.findByRole('button', { name: 'Інші дії з угодою' }))
  fireEvent.click(await screen.findByRole('menuitem', { name }))
}

describe('карточка сделки: «Дублювати» (тикет crm-deals/32)', () => {
  async function openDuplicate() {
    await chooseMore('Дублювати')
    return screen.findByRole('dialog', { name: 'Дублювати угоду' })
  }

  it('скопировано всё — открывается копия; исходная не изменилась', async () => {
    const api = fakeDealCardApi()
    const before = structuredClone(api.deals[0])
    const { router } = await renderCard({ api })
    const dialog = await openDuplicate()
    expect(dialog.textContent).toContain('Нотатки, файли, задачі')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Дублювати' }))
    await waitFor(() => expect(api.deals).toHaveLength(2))
    await waitFor(() =>
      expect(router.state.location.pathname).toBe(`/p/alpi/deals/${api.deals[1]?.id}`),
    )
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(api.deals[0]).toEqual(before)
    expect(api.calls).toEqual(['duplicate'])
  })

  it('воронка закрыта роли ответственного — копия на нём, уведомление (тикет crm-build/33)', async () => {
    const api = fakeDealCardApi()
    const duplicate = api.duplicate.bind(api)
    api.duplicate = async (...args) => ({
      ...(await duplicate(...args)),
      warnings: ['OWNER_PIPELINE_HIDDEN'],
    })
    await renderCard({ api })
    fireEvent.click(within(await openDuplicate()).getByRole('button', { name: 'Дублювати' }))
    expect(
      await screen.findByText(/Воронку закрито для ролі цього учасника: угоди він не побачить\./),
    ).toBeTruthy()
  })

  it.each([
    [
      'uk',
      'Інші дії з угодою',
      'Дублювати',
      'Дублювати угоду',
      'Скопійовано не все',
      'Залишитися тут',
      ['Відповідальний:', 'Товари:', 'Поля:'],
    ],
    [
      'ru',
      'Другие действия со сделкой',
      'Дублировать',
      'Дублировать сделку',
      'Скопировано не всё',
      'Остаться здесь',
      ['Ответственный:', 'Товары:', 'Поля:'],
    ],
  ] as const)(
    'скопировано не всё — окно называет, чего нет; остаться можно (%s)',
    async (language, more, action, title, partialTitle, stay, parts) => {
      const api = fakeDealCardApi()
      api.notCopied = ['owner', 'products', 'fields']
      const { router } = await renderCard({ api, language })
      fireEvent.click(screen.getByRole('button', { name: more }))
      fireEvent.click(await screen.findByRole('menuitem', { name: action }))
      const dialog = await screen.findByRole('dialog', { name: title })
      fireEvent.click(within(dialog).getByRole('button', { name: action }))
      const partial = await screen.findByRole('dialog', { name: partialTitle })
      const items = within(partial).getAllByRole('listitem')
      expect(items).toHaveLength(parts.length)
      for (const [index, part] of parts.entries()) {
        expect(items[index]?.textContent?.startsWith(part)).toBe(true)
      }
      expect(await axeViolations(partial)).toEqual([])
      fireEvent.click(within(partial).getByRole('button', { name: stay }))
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
      expect(router.state.location.pathname).toBe(`/p/alpi/deals/${DEAL_ID}`)
      expect(api.deals).toHaveLength(2)
    },
  )

  // Одинаковый ключ — одна сделка: это держит сервер (apps/api/src/deals/duplicate.test.ts).
  it('два нажатия подряд уходят с одним Idempotency-Key, дальше кнопка занята', async () => {
    const api = fakeDealCardApi()
    const keys: string[] = []
    api.duplicate = (_projectId, _id, key) => {
      keys.push(key)
      return new Promise(() => {})
    }
    await renderCard({ api })
    const dialog = await openDuplicate()
    const submit = within(dialog).getByRole('button', { name: 'Дублювати' }) as HTMLButtonElement
    fireEvent.click(submit)
    fireEvent.click(submit)
    await waitFor(() => expect(submit.disabled).toBe(true))
    expect(new Set(keys).size).toBe(1)
  })

  it('ответ потерялся, нажали ещё раз — копия одна', async () => {
    const api = fakeDealCardApi()
    api.idempotency.loseNext = true
    const { router } = await renderCard({ api })
    const dialog = await openDuplicate()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Дублювати' }))
    await within(dialog).findByText('Не вдалося виконати дію. Спробуйте ще раз.')
    expect(api.deals).toHaveLength(2)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Дублювати' }))
    await waitFor(() =>
      expect(router.state.location.pathname).toBe(`/p/alpi/deals/${api.deals[1]?.id}`),
    )
    expect(api.deals).toHaveLength(2)
    expect(new Set(api.idempotency.keys).size).toBe(1)
  })

  it('нет права создавать сделки — ни копии, ни допродажи', async () => {
    const api = fakeDealCardApi()
    api.me.permissions.actions.deals = ['view', 'edit']
    await renderCard({ api })
    fireEvent.click(screen.getByRole('button', { name: 'Інші дії з угодою' }))
    await screen.findByRole('menu')
    expect(screen.queryByRole('menuitem', { name: 'Дублювати' })).toBeNull()
    expect(screen.queryByRole('menuitem', { name: 'Створити допродаж' })).toBeNull()
  })

  it('чужую сделку менять нельзя, а копия и допродажа с товарами есть', async () => {
    const api = fakeDealCardApi({
      role: 'manager',
      deals: [sampleDeal({ ownerId: OTHER_USER_ID, status: 'won' })],
    })
    await renderCard({ api })
    expect(screen.queryByRole('button', { name: 'Відкрити знову' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Створити допродаж' }))
    const upsell = await screen.findByRole('dialog', { name: 'Нова угода-допродаж' })
    expect(within(upsell).getByRole('checkbox', { name: 'Перенести товари' })).toBeTruthy()
    fireEvent.click(within(upsell).getByRole('button', { name: 'Скасувати' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    const dialog = await openDuplicate()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Дублювати' }))
    await waitFor(() => expect(api.deals).toHaveLength(2))
  })
})

describe('карточка сделки: пользовательские поля (тикет crm-fields/06)', () => {
  // Поля здесь пустые, а их надо открыть для правки: режим «Тільки заповнені» (тикет
  // crm-pipedrive-look/28) выключен, как после нажатия переключателя в этой вкладке.
  beforeEach(() => window.sessionStorage.setItem(FILLED_ONLY_KEY, 'false'))
  afterEach(() => window.sessionStorage.clear())

  const GROUP = fieldGroup({ nameUk: 'Анкета' })
  const OPTIONS = [
    { id: 'opt-a', nameUk: 'Ранок', nameRu: null, position: 1, archivedAt: null },
    { id: 'opt-c', nameUk: 'Вечір', nameRu: null, position: 2, archivedAt: null },
  ]

  function withFields(
    api: FakeDealCardApi,
    options: Parameters<typeof fakeCustomFieldsApi>[0] = {},
  ): FakeCustomFieldsApi {
    return fakeCustomFieldsApi({
      groups: [GROUP],
      record: (_entity, id) => api.deals.find((deal) => deal.id === id),
      ...options,
    })
  }

  it('поле, видимое только в воронке B, появляется после переноса сделки в B со старым значением', async () => {
    const api = fakeDealCardApi({
      deals: [sampleDeal({ custom: { upsell_note: 'Друга група' } })],
    })
    const fields = withFields(api, {
      fields: [
        fieldDef({ groupId: GROUP.id, code: 'source', nameUk: 'Джерело', position: 1 }),
        fieldDef({
          groupId: GROUP.id,
          code: 'upsell_note',
          nameUk: 'Примітка допродажу',
          position: 2,
          pipelines: [UPSELL_PIPELINE_ID],
        }),
      ],
    })
    await renderCard({ api, fields })
    await screen.findByText('Джерело')
    expect(screen.queryByText('Примітка допродажу')).toBeNull()
    expect(screen.queryByText('Друга група')).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: /^Воронка ALPI → / }))
    const dialog = await screen.findByRole('dialog', { name: 'Воронка й етап' })
    fireEvent.change(within(dialog).getByRole('combobox', { name: 'Воронка' }), {
      target: { value: UPSELL_PIPELINE_ID },
    })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Перенести' }))

    expect(await screen.findByText('Примітка допродажу')).toBeTruthy()
    expect(screen.getByText('Друга група')).toBeTruthy()
    expect(api.deals[0]?.pipelineId).toBe(UPSELL_PIPELINE_ID)
    expect(api.deals[0]?.custom).toEqual({ upsell_note: 'Друга група' })
  })

  it('поле группы «только чтение» не открывает редактор; полей скрытой группы нет в разметке', async () => {
    const api = fakeDealCardApi({
      deals: [sampleDeal({ custom: { source: 'Instagram', salary: '1000' } })],
    })
    const hidden = fieldGroup({ nameUk: 'Фінанси', position: 2 })
    api.me.permissions.fieldGroups[GROUP.id] = 'read'
    api.me.permissions.fieldGroups[hidden.id] = 'hidden'
    // Подставной API отдаёт и скрытую группу (сервер её не отдаёт): карточка не покажет её и сама.
    const fields = withFields(api, {
      groups: [GROUP, hidden],
      fields: [
        fieldDef({ groupId: GROUP.id, code: 'source', nameUk: 'Джерело' }),
        fieldDef({ groupId: hidden.id, code: 'salary', nameUk: 'Зарплата' }),
      ],
    })
    await renderCard({ api, fields })
    const group = await screen.findByRole('region', { name: 'Анкета' })
    expect(within(group).getByText('Instagram')).toBeTruthy()
    expect(within(group).queryByRole('button', { name: 'Змінити «Джерело»' })).toBeNull()
    expect(screen.queryByRole('region', { name: 'Фінанси' })).toBeNull()
    expect(document.body.textContent).not.toContain('Зарплата')
  })

  it('правка на месте уходит запросом записи с одним кодом в custom', async () => {
    const api = fakeDealCardApi()
    const fields = withFields(api, {
      fields: [
        fieldDef({ groupId: GROUP.id, code: 'source', nameUk: 'Джерело' }),
        fieldDef({ groupId: GROUP.id, code: 'city', nameUk: 'Місто', position: 2 }),
      ],
    })
    await renderCard({ api, fields })
    fireEvent.click(await screen.findByRole('button', { name: 'Змінити «Джерело»' }))
    const form = await screen.findByRole('form', { name: 'Джерело' })
    fireEvent.change(within(form).getByLabelText('Джерело'), { target: { value: 'Instagram' } })
    fireEvent.click(within(form).getByRole('button', { name: 'Зберегти' }))
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Змінити «Джерело»' }).textContent).toBe(
        'Instagram',
      ),
    )
    expect(fields.saves).toEqual([{ entity: 'deal', id: DEAL_ID, custom: { source: 'Instagram' } }])
    expect(api.deals[0]?.custom).toEqual({ source: 'Instagram' })
  })

  it('поле, обязательное с этапа воронки сделки, помечено подсказкой', async () => {
    const api = fakeDealCardApi()
    const fields = withFields(api, {
      fields: [
        fieldDef({
          groupId: GROUP.id,
          code: 'budget',
          nameUk: 'Бюджет',
          required: {
            mode: 'stages',
            stages: [{ pipelineId: PIPELINE_ID, stageId: STAGES.decision }],
          },
        }),
        fieldDef({
          groupId: GROUP.id,
          code: 'upsell_only',
          nameUk: 'Лише допродаж',
          position: 2,
          required: {
            mode: 'stages',
            stages: [{ pipelineId: UPSELL_PIPELINE_ID, stageId: STAGES.upsellFirst }],
          },
        }),
      ],
    })
    await renderCard({ api, fields })
    expect(await screen.findByText('обов’язкове з етапу «Рішення»')).toBeTruthy()
    expect(screen.getAllByText(/^обов’язкове/)).toHaveLength(1)
  })

  it('изменение поля в ленте — «було → стало» с текущим названием поля и названиями вариантов', async () => {
    const api = fakeDealCardApi()
    const fields = withFields(api, {
      fields: [
        fieldDef({
          groupId: GROUP.id,
          code: 'slot',
          nameUk: 'Зручний час',
          type: 'single_option',
          options: OPTIONS,
        }),
      ],
    })
    const timeline = fakeTimelineApi([
      {
        kind: 'change',
        id: '00000000-0000-4000-9300-200000000001',
        occurredAt: '2026-11-06T10:00:00.000Z',
        actorId: USER_ID,
        actorName: 'Власник',
        change: { field: 'custom.slot', before: 'opt-a', after: 'opt-c' },
      },
    ])
    await renderCard({ api, fields, timeline })
    const history = await historyList()
    await waitFor(() =>
      expect(within(history).getByText(/^Зручний час:/).textContent).toBe(
        'Зручний час: Ранок → Вечір',
      ),
    )
  })

  // Тикет crm-build/19: номер в узкой колонке ленты не рвётся по пробелам.
  it('поле «телефон» в ленте — номер в элементе без переноса; пустое — прочерк', async () => {
    const api = fakeDealCardApi()
    const fields = withFields(api, {
      fields: [
        fieldDef({ groupId: GROUP.id, code: 'spare', nameUk: 'Запасний номер', type: 'phone' }),
      ],
    })
    const timeline = fakeTimelineApi([
      {
        kind: 'change',
        id: '00000000-0000-4000-9300-200000000002',
        occurredAt: '2026-11-06T10:00:00.000Z',
        actorId: USER_ID,
        actorName: 'Власник',
        change: { field: 'custom.spare', before: null, after: '+380706000010' },
      },
    ])
    await renderCard({ api, fields, timeline })
    const history = await historyList()
    const row = await within(history).findByText(/^Запасний номер:/)
    expect(row.textContent).toBe('Запасний номер: — → +380 70 600 0010')
    expect(row.querySelector('.whitespace-nowrap')?.textContent).toBe('+380 70 600 0010')
  })
})

describe('карточка сделки: «Деталі» — счётчики групп и «Тільки заповнені» (тикет crm-pipedrive-look/28)', () => {
  afterEach(() => window.sessionStorage.clear())

  const PROFILE = fieldGroup({ nameUk: 'Анкета', position: 1 })
  const WEBINAR = fieldGroup({ nameUk: 'Вебінар', position: 2 })

  async function renderDetails() {
    const api = fakeDealCardApi({ deals: [sampleDeal({ custom: { source: 'Instagram' } })] })
    const fields = fakeCustomFieldsApi({
      groups: [PROFILE, WEBINAR],
      record: (_entity, id) => api.deals.find((deal) => deal.id === id),
      fields: [
        fieldDef({ groupId: PROFILE.id, code: 'source', nameUk: 'Джерело', position: 1 }),
        fieldDef({ groupId: PROFILE.id, code: 'city', nameUk: 'Місто', position: 2 }),
        fieldDef({ groupId: WEBINAR.id, code: 'topic', nameUk: 'Тема', position: 1 }),
      ],
    })
    await renderCard({ api, fields })
    await screen.findByRole('region', { name: 'Анкета' })
    const details = screen.getByText('Деталі').closest('details')
    if (!(details instanceof HTMLElement)) throw new Error('нет блока «Деталі»')
    return details
  }
  const toggle = (details: HTMLElement) =>
    within(details).getByRole('button', { name: 'Тільки заповнені' })

  it('по умолчанию в «Деталях» пустые поля и группы скрыты, у группы счётчик; переключатель показывает всё', async () => {
    const details = await renderDetails()
    expect(toggle(details).getAttribute('aria-pressed')).toBe('true')
    const profile = within(details).getByRole('region', { name: 'Анкета' })
    expect(within(profile).getByText('1/2')).toBeTruthy()
    expect(within(profile).getByText('Instagram')).toBeTruthy()
    expect(within(profile).queryByText('Місто')).toBeNull()
    expect(within(details).queryByRole('region', { name: 'Вебінар' })).toBeNull()
    // Основные поля сделки — по тому же правилу: пустой «Дати закриття» нет.
    expect(within(details).queryByText('Дата закриття')).toBeNull()

    fireEvent.click(toggle(details))
    expect(toggle(details).getAttribute('aria-pressed')).toBe('false')
    expect(within(profile).getByText('Місто')).toBeTruthy()
    const webinar = within(details).getByRole('region', { name: 'Вебінар' })
    expect(within(webinar).getByText('0/1')).toBeTruthy()
    expect(within(webinar).getByText('—')).toBeTruthy()
    expect(within(details).getByText('Дата закриття')).toBeTruthy()
    // Переключатель вне заголовка <summary>: блок не свернулся.
    expect(details.hasAttribute('open')).toBe(true)
  })

  it('поиск «Фільтрувати поля» находит пустое поле при включённом переключателе', async () => {
    const details = await renderDetails()
    fireEvent.change(screen.getByRole('searchbox', { name: 'Фільтрувати поля' }), {
      target: { value: 'тема' },
    })
    const webinar = await within(details).findByRole('region', { name: 'Вебінар' })
    expect(within(webinar).getByText('Тема')).toBeTruthy()
    expect(within(details).queryByRole('region', { name: 'Анкета' })).toBeNull()
    expect(toggle(details).getAttribute('aria-pressed')).toBe('true')
  })
})

describe('карточка сделки: «Заповніть» — важные поля сделки, контакта и организации (тикет crm-pipedrive-look/29)', () => {
  const DEAL_GROUP = fieldGroup({ nameUk: 'Анкета', entity: 'deal' })
  const CONTACT_GROUP = fieldGroup({ nameUk: 'Профіль', entity: 'contact' })
  const SECRET_GROUP = fieldGroup({ nameUk: 'Секретне', entity: 'contact', position: 2 })
  const ORG_GROUP = fieldGroup({ nameUk: 'Компанія', entity: 'organization' })

  /** Подставные поля трёх сущностей; правка меняет `custom` записи подставного API карточки. */
  function importantFields(api: FakeDealCardApi): FakeCustomFieldsApi {
    return fakeCustomFieldsApi({
      groups: [DEAL_GROUP, CONTACT_GROUP, SECRET_GROUP, ORG_GROUP],
      record: (entity, id) =>
        entity === 'deal'
          ? api.deals.find((item) => item.id === id)
          : entity === 'contact'
            ? api.contacts.find((item) => item.id === id)
            : api.organizations.find((item) => item.id === id),
      fields: [
        fieldDef({ groupId: DEAL_GROUP.id, code: 'budget', nameUk: 'Бюджет', isImportant: true }),
        fieldDef({ groupId: DEAL_GROUP.id, code: 'note', nameUk: 'Примітка', position: 2 }),
        fieldDef({
          groupId: CONTACT_GROUP.id,
          entity: 'contact',
          code: 'role',
          nameUk: 'Роль у компанії',
          isImportant: true,
        }),
        fieldDef({
          groupId: CONTACT_GROUP.id,
          entity: 'contact',
          code: 'lang',
          nameUk: 'Мова спілкування',
          position: 2,
          isImportant: true,
        }),
        fieldDef({
          groupId: SECRET_GROUP.id,
          entity: 'contact',
          code: 'passport',
          nameUk: 'Паспорт',
          isImportant: true,
        }),
        fieldDef({
          groupId: ORG_GROUP.id,
          entity: 'organization',
          code: 'vip',
          nameUk: 'VIP-клієнт',
          isImportant: true,
        }),
      ],
    })
  }

  function cardApi(deal = sampleDeal()): FakeDealCardApi {
    const api = fakeDealCardApi({ deals: [deal] })
    const contact = api.contacts.find((item) => item.id === CONTACT_ID)
    if (contact) contact.custom = { lang: 'Українська' }
    return api
  }

  async function toFillBlock() {
    const title = await screen.findByText('Заповніть')
    const block = title.closest('details')
    if (!(block instanceof HTMLElement)) throw new Error('нет блока «Заповніть»')
    await within(block).findByRole('region', { name: 'Контакт' })
    return block
  }

  it('пустые важные поля — сначала сделки, затем группы «Контакт» и «Організація»; поле контакта заполняется на месте и уходит из блока', async () => {
    const api = cardApi()
    const fields = importantFields(api)
    await renderCard({ api, fields })
    const block = await toFillBlock()

    // Поля сделки: стандартное пустое и важное пользовательское; неважного нет.
    expect(within(block).getByText('Дата закриття')).toBeTruthy()
    expect(within(block).getByText('Бюджет')).toBeTruthy()
    expect(within(block).queryByText('Примітка')).toBeNull()
    const contact = within(block).getByRole('region', { name: 'Контакт' })
    expect(within(contact).getByText('Роль у компанії')).toBeTruthy()
    // Заполненное важное поле в блок не попадает.
    expect(within(contact).queryByText('Мова спілкування')).toBeNull()
    const organization = within(block).getByRole('region', { name: 'Організація' })
    expect(within(organization).getByText('VIP-клієнт')).toBeTruthy()
    expect(
      within(organization).getByRole('button', { name: 'Заповнити «VIP-клієнт»' }),
    ).toBeTruthy()
    // Порядок: поля сделки, затем контакт, затем организация.
    const text = block.textContent ?? ''
    expect(text.indexOf('Бюджет')).toBeLessThan(text.indexOf('Роль у компанії'))
    expect(text.indexOf('Роль у компанії')).toBeLessThan(text.indexOf('VIP-клієнт'))

    fireEvent.click(within(contact).getByRole('button', { name: 'Заповнити «Роль у компанії»' }))
    const form = await within(contact).findByRole('form', { name: 'Роль у компанії' })
    fireEvent.change(within(form).getByLabelText('Роль у компанії'), {
      target: { value: 'Директор' },
    })
    fireEvent.click(within(form).getByRole('button', { name: 'Зберегти' }))

    await waitFor(() => expect(within(block).queryByText('Роль у компанії')).toBeNull())
    expect(fields.saves).toEqual([
      { entity: 'contact', id: CONTACT_ID, custom: { role: 'Директор' } },
    ])
    expect(api.contacts.find((item) => item.id === CONTACT_ID)?.custom).toEqual({
      lang: 'Українська',
      role: 'Директор',
    })
    expect(within(block).getByText('VIP-клієнт')).toBeTruthy()
  })

  it('поле скрытой от роли группы не показано; без права «змінювати» контакти у полей контакта нет карандаша', async () => {
    const api = cardApi()
    api.me.permissions.fieldGroups[SECRET_GROUP.id] = 'hidden'
    // Группа открыта на правку, но менять сами контакты роль не может — карандаша нет.
    api.me.permissions.fieldGroups[CONTACT_GROUP.id] = 'edit'
    api.me.permissions.actions.contacts = ['view']
    // Группа сделки «только чтение»: её поле без карандаша, стандартные поля сделки — с ним.
    api.me.permissions.fieldGroups[DEAL_GROUP.id] = 'read'
    // Подставной API отдаёт и скрытую группу (сервер её не отдаёт): блок не покажет её и сам.
    await renderCard({ api, fields: importantFields(api) })
    const block = await toFillBlock()
    expect(within(block).getByText('Бюджет')).toBeTruthy()
    expect(within(block).queryByRole('button', { name: 'Заповнити «Бюджет»' })).toBeNull()
    expect(within(block).getByRole('button', { name: 'Заповнити «Дата закриття»' })).toBeTruthy()
    const contact = within(block).getByRole('region', { name: 'Контакт' })
    expect(within(contact).getByText('Роль у компанії')).toBeTruthy()
    expect(within(contact).queryByRole('button')).toBeNull()
    expect(document.body.textContent).not.toContain('Паспорт')
    const organization = within(block).getByRole('region', { name: 'Організація' })
    expect(
      within(organization).getByRole('button', { name: 'Заповнити «VIP-клієнт»' }),
    ).toBeTruthy()
  })

  it('отказ API на правку поля организации — ошибка у поля, поле остаётся в блоке', async () => {
    const api = cardApi()
    const fields = importantFields(api)
    fields.failNext = new CustomFieldsApiError(403, 'PERMISSION_DENIED')
    await renderCard({ api, fields })
    const block = await toFillBlock()
    const organization = within(block).getByRole('region', { name: 'Організація' })
    fireEvent.click(within(organization).getByRole('button', { name: 'Заповнити «VIP-клієнт»' }))
    const form = await within(organization).findByRole('form', { name: 'VIP-клієнт' })
    fireEvent.change(within(form).getByLabelText('VIP-клієнт'), { target: { value: 'Так' } })
    fireEvent.click(within(form).getByRole('button', { name: 'Зберегти' }))
    expect(await within(organization).findByRole('alert')).toBeTruthy()
    expect(within(organization).getByText('VIP-клієнт')).toBeTruthy()
    expect(api.organizations[0]?.custom).toEqual({})
  })

  it('у сделки без организации группы «Організація» нет, поле «Організація» сделки — в списке', async () => {
    const api = cardApi(sampleDeal({ organizationId: null }))
    await renderCard({ api, fields: importantFields(api) })
    const block = await toFillBlock()
    expect(within(block).getByText('Організація')).toBeTruthy()
    expect(within(block).queryByRole('region', { name: 'Організація' })).toBeNull()
    expect(within(block).queryByText('VIP-клієнт')).toBeNull()
  })

  it('стандартное поле сделки заполняется на месте тем же редактором, что в «Деталях»', async () => {
    const api = cardApi()
    await renderCard({ api, fields: importantFields(api) })
    const block = await toFillBlock()
    fireEvent.click(within(block).getByRole('button', { name: 'Заповнити «Дата закриття»' }))
    const form = await within(block).findByRole('form', { name: 'Дата закриття' })
    fireEvent.change(within(form).getByLabelText('Дата закриття'), {
      target: { value: '2026-12-31' },
    })
    fireEvent.click(within(form).getByRole('button', { name: 'Зберегти' }))
    await waitFor(() => expect(within(block).queryByText('Дата закриття')).toBeNull())
    expect(api.deals[0]?.expectedCloseDate).toBe('2026-12-31')
  })

  // Тикет crm-pipedrive-look/87.
  it('дата закрытия: недописанная и год 0026 — ошибка у поля, запроса нет; пустая — очищает', async () => {
    const api = cardApi(sampleDeal({ expectedCloseDate: '2026-12-31' }))
    await renderCard({ api, fields: importantFields(api) })
    fireEvent.click(await screen.findByRole('button', { name: 'Змінити: Дата закриття' }))
    const form = await screen.findByRole('form', { name: 'Дата закриття' })
    const input = within(form).getByLabelText('Дата закриття')
    const press = () => fireEvent.click(within(form).getByRole('button', { name: 'Зберегти' }))
    typePart(input)
    press()
    expect((await within(form).findByRole('alert')).textContent).toBe(
      'Введіть дату повністю або очистьте поле.',
    )
    typeWhole(input, '0026-12-31')
    press()
    await waitFor(() =>
      expect(within(form).getByRole('alert').textContent).toBe('Рік має бути від 1800 до 2999.'),
    )
    expect(api.deals[0]?.expectedCloseDate).toBe('2026-12-31')
    typeWhole(input, '')
    press()
    await waitFor(() => expect(api.deals[0]?.expectedCloseDate).toBeNull())
  })

  it('axe: блок с группами и открытой правкой — без нарушений; тексты ru', async () => {
    const api = cardApi()
    await renderCard({ api, fields: importantFields(api), language: 'ru' })
    const title = await screen.findByText('Заполните')
    const block = title.closest('details')
    if (!(block instanceof HTMLElement)) throw new Error('нет блока «Заполните»')
    const contact = await within(block).findByRole('region', { name: 'Контакт' })
    expect(within(block).getByRole('region', { name: 'Организация' })).toBeTruthy()
    expect(await axeViolations(block)).toEqual([])
    fireEvent.click(within(contact).getByRole('button', { name: 'Заполнить «Роль у компанії»' }))
    await within(contact).findByRole('form', { name: 'Роль у компанії' })
    expect(await axeViolations(block)).toEqual([])
  })

  // Правка проверки PR #211: заголовки групп — h2, и правило `.app-layout__main h2`
  // (layout/app-layout.css) делало их крупнее заголовка блока. happy-dom считает каскад со
  // специфичностью, поэтому стили подключаются из файлов; общий каркас — последним, как худший
  // порядок загрузки.
  it('заголовки групп «Контакт» и «Організація» — мелкая подпись 12px, не крупный h2 каркаса', async () => {
    const style = document.createElement('style')
    style.textContent = [
      '../../../styles/tokens.css',
      '../../../styles/base.css',
      './deal-card.css',
      '../../../layout/app-layout.css',
    ]
      .map((path) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8'))
      .join('\n')
    document.head.append(style)
    try {
      const api = cardApi()
      await renderCard({ api, fields: importantFields(api) })
      const block = await toFillBlock()
      for (const name of ['Контакт', 'Організація']) {
        const heading = within(within(block).getByRole('region', { name })).getByRole('heading', {
          level: 2,
        })
        // Правило каркаса до заголовка дотягивается — проверка не пустая.
        expect(heading.closest('.app-layout__main')).not.toBeNull()
        const font = getComputedStyle(heading)
        expect([font.fontSize, font.fontWeight, font.lineHeight, font.textTransform]).toEqual([
          '12px',
          '600',
          '18px',
          'uppercase',
        ])
        expect(font.fontFamily).toContain('Fixel Text')
      }
    } finally {
      style.remove()
    }
  })
})

describe('карточка сделки: блок «Контакт» — все поля контакта (тикет crm-pipedrive-look/31)', () => {
  const PROFILE = fieldGroup({ nameUk: 'Профіль', nameRu: 'Профиль', entity: 'contact' })
  const HOBBY = fieldDef({
    groupId: PROFILE.id,
    entity: 'contact',
    code: 'hobby',
    nameUk: 'Хобі',
    nameRu: 'Хобби',
  })
  const CITY = fieldDef({
    groupId: PROFILE.id,
    entity: 'contact',
    code: 'city',
    nameUk: 'Місто',
    nameRu: 'Город',
    position: 2,
  })

  /** Свои поля контакта; правка меняет `custom` контакта подставного API карточки. */
  function contactFields(api: FakeDealCardApi): FakeCustomFieldsApi {
    return fakeCustomFieldsApi({
      groups: [PROFILE],
      fields: [HOBBY, CITY],
      record: (entity, id) =>
        entity === 'contact' ? api.contacts.find((item) => item.id === id) : undefined,
    })
  }

  function cardApi(): FakeDealCardApi {
    const api = fakeDealCardApi()
    const contact = api.contacts.find((item) => item.id === CONTACT_ID)
    if (contact) contact.custom = { hobby: 'Футбол' }
    return api
  }

  /** Блок «Контакт» колонки — не группа «Контакт» внутри «Заповніть». */
  async function contactBlock(title = 'Контакт') {
    const summary = await waitFor(() => {
      const found = [...document.querySelectorAll('.deal-card__block-head')].find(
        (head) => head.textContent === title,
      )
      if (!found) throw new Error(`нет блока «${title}»`)
      return found
    })
    const block = summary.closest('details')
    if (!(block instanceof HTMLElement)) throw new Error(`нет блока «${title}»`)
    return block
  }

  it('аватар и имя-ссылка, стандартные поля и группа своих полей со счётчиком', async () => {
    const api = cardApi()
    await renderCard({ api, fields: contactFields(api) })
    const block = await contactBlock()

    const name = await within(block).findByRole('link', { name: 'Ірина Мельник' })
    expect(name.getAttribute('href')).toBe(`/p/alpi/contacts/${CONTACT_ID}`)
    expect(block.querySelector('.deal-card__avatar')?.textContent).toBe('ІМ')
    expect(within(block).getByText('можливий дубль')).toBeTruthy()
    // Стандартные поля без строк имени и фамилии: их показывает ссылка в шапке.
    const labels = [...block.querySelectorAll('dt')].map((dt) => dt.textContent)
    expect(labels.slice(0, 6)).toEqual([
      'Телефон',
      'Email',
      'Посада',
      'День народження',
      'Мова спілкування',
      'Організація',
    ])
    expect(labels).not.toContain("Ім'я")
    expect(within(block).getByRole('link', { name: '+380 50 123 4567' })).toBeTruthy()
    expect(within(block).getByRole('link', { name: 'iryna@example.test' })).toBeTruthy()
    expect(await within(block).findByRole('link', { name: 'Студія Мельник' })).toBeTruthy()
    // Группа своих полей со счётчиком «заполнено/всего»; «Тільки заповнені» прячет пустое поле.
    expect(await within(block).findByText('1/2')).toBeTruthy()
    expect(within(block).getByText('Футбол')).toBeTruthy()
    expect(within(block).queryByText('Місто')).toBeNull()
    fireEvent.click(within(block).getByRole('button', { name: 'Тільки заповнені' }))
    expect(within(block).getByText('Місто')).toBeTruthy()
  })

  it('своё поле контакта правится на месте и сохраняется в контакт', async () => {
    const api = cardApi()
    const fields = contactFields(api)
    await renderCard({ api, fields })
    const block = await contactBlock()
    fireEvent.click(await within(block).findByRole('button', { name: 'Змінити «Хобі»' }))
    const form = await within(block).findByRole('form', { name: 'Хобі' })
    fireEvent.change(within(form).getByLabelText('Хобі'), { target: { value: 'Шахи' } })
    fireEvent.click(within(form).getByRole('button', { name: 'Зберегти' }))

    await waitFor(() => expect(within(block).queryByRole('form', { name: 'Хобі' })).toBeNull())
    expect(fields.saves).toEqual([{ entity: 'contact', id: CONTACT_ID, custom: { hobby: 'Шахи' } }])
    expect(api.contacts.find((item) => item.id === CONTACT_ID)?.custom).toEqual({ hobby: 'Шахи' })
    expect(within(block).getByRole('button', { name: 'Змінити «Хобі»' }).textContent).toBe('Шахи')
  })

  it('стандартное поле контакта правится на месте запросом изменения контакта', async () => {
    const api = cardApi()
    const { contacts } = await renderCard({ api, fields: contactFields(api) })
    const block = await contactBlock()
    fireEvent.click(
      await within(block).findByRole('button', { name: 'Змінити «Мова спілкування»' }),
    )
    const form = await within(block).findByRole('form', { name: 'Мова спілкування' })
    await within(form).findByRole('option', { name: 'Російська' })
    fireEvent.change(within(form).getByLabelText('Мова спілкування'), { target: { value: 'ru' } })
    fireEvent.click(within(form).getByRole('button', { name: 'Зберегти' }))

    await waitFor(() =>
      expect(within(block).queryByRole('form', { name: 'Мова спілкування' })).toBeNull(),
    )
    expect(contacts.calls).toEqual([`updateContact:${CONTACT_ID}`])
    expect(contacts.contacts.find((item) => item.id === CONTACT_ID)?.language).toBe('ru')
    expect(
      within(block).getByRole('button', { name: 'Змінити «Мова спілкування»' }).textContent,
    ).not.toContain('—')
  })

  it('«Змінити основний контакт» — в меню «⋯» блока: поиск и выбор меняют основной контакт сделки', async () => {
    const api = cardApi()
    await renderCard({ api, fields: contactFields(api) })
    const block = await contactBlock()
    await within(block).findByRole('link', { name: 'Ірина Мельник' })
    expect(within(block).queryByRole('button', { name: 'Змінити основний контакт' })).toBeNull()

    fireEvent.click(within(block).getByRole('button', { name: 'Дії з контактом' }))
    fireEvent.click(
      await within(block).findByRole('menuitem', { name: 'Змінити основний контакт' }),
    )
    const search = await within(block).findByRole('combobox', { name: 'Знайти контакт' })
    await waitFor(() => expect(document.activeElement).toBe(search))
    fireEvent.change(search, { target: { value: 'Петро' } })
    fireEvent.mouseDown(await within(block).findByRole('option', { name: /Петро Мельник/ }))

    await waitFor(() => expect(api.deals[0]?.primaryContactId).toBe(PARTICIPANT_ID))
    expect(await within(block).findByRole('link', { name: 'Петро Мельник' })).toBeTruthy()
    // Поиск закрывается, когда правка закончена, — позже нового контакта.
    await waitFor(() =>
      expect(within(block).queryByRole('combobox', { name: 'Знайти контакт' })).toBeNull(),
    )
  })

  it('новый основной контакт: один запрос на набор', async () => {
    const api = cardApi()
    const search = vi.spyOn(api, 'searchContacts')
    await renderCard({ api, fields: contactFields(api) })
    const block = await contactBlock()
    fireEvent.click(await within(block).findByRole('button', { name: 'Дії з контактом' }))
    fireEvent.click(
      await within(block).findByRole('menuitem', { name: 'Змінити основний контакт' }),
    )
    typeFast(await within(block).findByRole('combobox', { name: 'Знайти контакт' }), 'Петро')
    await within(block).findByRole('option', { name: /Петро Мельник/ })
    expect(search.mock.calls.map(([, text]) => text)).toEqual(['Петро'])
  })

  // Находка проверки PR #224: новый основной контакт уже в кэше — заглушки загрузки нет, и без
  // сброса полей открытая правка прежнего контакта сохранялась бы в новый.
  it('смена основного контакта закрывает открытую правку поля: черновик не уходит в новый контакт', async () => {
    const api = cardApi()
    const { contacts } = await renderCard({ api, fields: contactFields(api) })
    const block = await contactBlock()
    const change = async (query: string, name: RegExp, id: string) => {
      fireEvent.click(within(block).getByRole('button', { name: 'Дії з контактом' }))
      fireEvent.click(
        await within(block).findByRole('menuitem', { name: 'Змінити основний контакт' }),
      )
      const search = await within(block).findByRole('combobox', { name: 'Знайти контакт' })
      fireEvent.change(search, { target: { value: query } })
      fireEvent.mouseDown(await within(block).findByRole('option', { name }))
      await waitFor(() => expect(api.deals[0]?.primaryContactId).toBe(id))
    }
    await within(block).findByRole('link', { name: 'Ірина Мельник' })

    await change('Петро', /Петро Мельник/, PARTICIPANT_ID)
    await within(block).findByRole('link', { name: 'Петро Мельник' })
    fireEvent.click(within(block).getByRole('button', { name: 'Змінити «Email»' }))
    const form = await within(block).findByRole('form', { name: 'Email' })
    fireEvent.change(within(form).getByRole('textbox'), {
      target: { value: 'race@example.com' },
    })

    // Ірина уже в кэше: блок показывает её сразу, без заглушки загрузки.
    await change('Ірина', /Ірина Мельник/, CONTACT_ID)
    await within(block).findByRole('link', { name: 'Ірина Мельник' })
    expect(within(block).queryByRole('form', { name: 'Email' })).toBeNull()
    expect(within(block).queryByDisplayValue('race@example.com')).toBeNull()
    expect(contacts.calls).toEqual([])
    expect(api.contacts.find((item) => item.id === CONTACT_ID)?.emails).toEqual([
      'iryna@example.test',
    ])
  })

  it('без права менять сделку меню блока нет; без права менять контакты поля без карандашей', async () => {
    const api = cardApi()
    api.me.permissions.actions.deals = ['view']
    api.me.permissions.actions.contacts = ['view']
    await renderCard({ api, fields: contactFields(api) })
    const block = await contactBlock()
    expect(await within(block).findByText('Футбол')).toBeTruthy()
    expect(within(block).queryByRole('button', { name: 'Дії з контактом' })).toBeNull()
    expect(within(block).queryByRole('button', { name: /^Змінити «/ })).toBeNull()
  })

  it('контакт вне охвата не раскрывается: текст «поза вашим доступом», без полей и меню', async () => {
    const api = cardApi()
    api.contacts = api.contacts.filter((item) => item.id !== CONTACT_ID)
    await renderCard({ api, fields: contactFields(api) })
    const block = await contactBlock()
    expect(await within(block).findByText('Контакт поза вашим доступом.')).toBeTruthy()
    expect(within(block).queryByRole('link')).toBeNull()
    expect(within(block).queryByText('Хобі')).toBeNull()
    expect(within(block).queryByRole('button', { name: 'Дії з контактом' })).toBeNull()
  })

  it('axe: блок с полями, открытой правкой и поиском контакта — без нарушений; тексты ru', async () => {
    const api = cardApi()
    await renderCard({ api, fields: contactFields(api), language: 'ru' })
    const block = await contactBlock()
    await within(block).findByText('Хобби')
    expect(within(block).getByRole('button', { name: 'Действия с контактом' })).toBeTruthy()
    expect(await axeViolations(block)).toEqual([])

    fireEvent.click(within(block).getByRole('button', { name: 'Действия с контактом' }))
    fireEvent.click(
      await within(block).findByRole('menuitem', { name: 'Сменить основной контакт' }),
    )
    await within(block).findByRole('combobox', { name: 'Найти контакт' })
    fireEvent.click(within(block).getByRole('button', { name: 'Изменить «Хобби»' }))
    await within(block).findByRole('form', { name: 'Хобби' })
    expect(await axeViolations(block)).toEqual([])
  })

  // Имя — h2 (группы своих полей ниже — h3), а правило `.app-layout__main h2` каркаса делает h2
  // крупным подзаголовком экрана. Стили — из файлов, каркас последним, как в проверке «Заповніть».
  it('имя контакта — заголовок h2 шрифтом 14px, не крупный h2 каркаса', async () => {
    const style = document.createElement('style')
    style.textContent = [
      '../../../styles/tokens.css',
      '../../../styles/base.css',
      './deal-card.css',
      '../../../layout/app-layout.css',
    ]
      .map((path) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8'))
      .join('\n')
    document.head.append(style)
    try {
      const api = cardApi()
      await renderCard({ api, fields: contactFields(api) })
      const block = await contactBlock()
      const heading = await within(block).findByRole('heading', { level: 2 })
      expect(heading.textContent).toContain('Ірина Мельник')
      expect(heading.closest('.app-layout__main')).not.toBeNull()
      const font = getComputedStyle(heading)
      expect([font.fontSize, font.fontWeight, font.lineHeight]).toEqual(['14px', '600', '21px'])
      expect(font.fontFamily).toContain('Fixel Text')
    } finally {
      style.remove()
    }
  })
})

describe('карточка сделки: метки в «Підсумку» (тикет crm-pipedrive-look/26)', () => {
  const HOT = dealLabel({ name: 'Гарячий клієнт', color: 'red', position: 1 })
  const VIP = dealLabel({ name: 'VIP', color: 'purple', position: 2 })

  function summaryBlock(title = 'Підсумок') {
    const head = [...document.querySelectorAll('.deal-card__block-head')].find(
      (item) => item.textContent === title,
    )
    const block = head?.closest('details')
    if (!(block instanceof HTMLElement)) throw new Error(`нет блока «${title}»`)
    return block
  }

  /** Названия чипов строки «Мітки» (без чипов выбора меток). */
  function chipNames(block: HTMLElement, name = 'Мітки') {
    const list = within(block).queryByRole('list', { name })
    return list
      ? within(list)
          .getAllByRole('listitem')
          .map((item) => item.textContent)
      : []
  }

  const checkbox = (scope: HTMLElement, name: string) =>
    within(scope).getByRole('checkbox', { name }) as HTMLInputElement

  it('поставить две метки и снять одну — три запроса по одной метке, чипы верны; лента перечитана', async () => {
    const api = fakeDealCardApi()
    const labels = labelsOver(api, [HOT, VIP])
    const timeline = fakeTimelineApi(timelineItems())
    const page = timeline.page.bind(timeline)
    let reads = 0
    timeline.page = (...args) => {
      reads += 1
      return page(...args)
    }
    await renderCard({ api, labels, timeline })
    const block = summaryBlock()
    fireEvent.click(await within(block).findByRole('button', { name: 'Додати мітки' }))
    const picker = await within(block).findByRole('group', { name: 'Мітки' })
    await historyList()
    const before = reads

    fireEvent.click(checkbox(picker, 'VIP'))
    await waitFor(() => expect(chipNames(block)).toEqual(['VIP']))
    await waitFor(() => expect(checkbox(picker, 'VIP').disabled).toBe(false))
    fireEvent.click(checkbox(picker, 'Гарячий клієнт'))
    await waitFor(() => expect(chipNames(block)).toEqual(['Гарячий клієнт', 'VIP']))
    await waitFor(() => expect(checkbox(picker, 'Гарячий клієнт').disabled).toBe(false))
    fireEvent.click(checkbox(picker, 'VIP'))
    await waitFor(() => expect(chipNames(block)).toEqual(['Гарячий клієнт']))

    expect(labels.calls.filter((call) => call.method !== 'list')).toEqual([
      { method: 'addToDeal', dealId: DEAL_ID, labelId: VIP.id },
      { method: 'addToDeal', dealId: DEAL_ID, labelId: HOT.id },
      { method: 'removeFromDeal', dealId: DEAL_ID, labelId: VIP.id },
    ])
    expect(api.deals[0]?.labelIds).toEqual([HOT.id])
    expect(checkbox(picker, 'VIP').checked).toBe(false)
    expect(checkbox(picker, 'Гарячий клієнт').checked).toBe(true)
    // Изменение меток пишется в историю сделки (тикет 43): лента перечитывается.
    await waitFor(() => expect(reads).toBeGreaterThan(before))

    fireEvent.click(within(block).getByRole('button', { name: 'Готово' }))
    expect(within(block).queryByRole('group', { name: 'Мітки' })).toBeNull()
    const toggle = within(block).getByRole('button', { name: 'Змінити мітки' })
    expect(document.activeElement).toBe(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
  })

  it('Escape закрывает выбор меток, фокус — на кнопке', async () => {
    const api = fakeDealCardApi({ deals: [sampleDeal({ labelIds: [VIP.id] })] })
    await renderCard({ api, labels: labelsOver(api, [HOT, VIP]) })
    const block = summaryBlock()
    await waitFor(() => expect(chipNames(block)).toEqual(['VIP']))
    const toggle = within(block).getByRole('button', { name: 'Змінити мітки' })
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    const picker = await within(block).findByRole('group', { name: 'Мітки' })
    fireEvent.keyDown(checkbox(picker, 'VIP'), { key: 'Escape' })
    expect(within(block).queryByRole('group', { name: 'Мітки' })).toBeNull()
    expect(document.activeElement).toBe(toggle)
  })

  it('предел 100 меток: 101-я — сообщение DEAL_LABEL_LIMIT_REACHED, флажок снят; чипы — первые 10 и «ще 90» с раскрытием', async () => {
    const many = Array.from({ length: 101 }, (_, index) =>
      dealLabel({ name: `Мітка ${index + 1}`, position: index + 1 }),
    )
    const api = fakeDealCardApi({
      deals: [sampleDeal({ labelIds: many.slice(0, 100).map((label) => label.id) })],
    })
    const labels = labelsOver(api, many)
    await renderCard({ api, labels })
    const block = summaryBlock()
    await waitFor(() => expect(chipNames(block)).toHaveLength(11))
    expect(chipNames(block).slice(-2)).toEqual(['Мітка 10', 'ще 90'])
    fireEvent.click(within(block).getByRole('button', { name: 'ще 90' }))
    expect(chipNames(block)).toHaveLength(101)
    fireEvent.click(within(block).getByRole('button', { name: 'Згорнути' }))
    expect(chipNames(block)).toHaveLength(11)
    fireEvent.click(within(block).getByRole('button', { name: 'Змінити мітки' }))
    const picker = await within(block).findByRole('group', { name: 'Мітки' })
    // Поиском: доступные имена сотни флажков happy-dom считает долго.
    fireEvent.change(within(block).getByRole('searchbox', { name: 'Пошук мітки' }), {
      target: { value: 'Мітка 101' },
    })
    await waitFor(() => expect(within(picker).getAllByRole('checkbox')).toHaveLength(1))
    fireEvent.click(checkbox(picker, 'Мітка 101'))
    expect((await within(block).findByRole('alert')).textContent).toBe(
      'В угоди вже 100 міток — більше поставити не можна.',
    )
    await waitFor(() => expect(checkbox(picker, 'Мітка 101').disabled).toBe(false))
    expect(checkbox(picker, 'Мітка 101').checked).toBe(false)
    expect(chipNames(block)).toHaveLength(11)
    expect(labels.calls.filter((call) => call.method !== 'list')).toEqual([
      { method: 'addToDeal', dealId: DEAL_ID, labelId: many[100]?.id },
    ])
  })

  it('без права «угоди: змінювати» — чипы без кнопки и без флажков', async () => {
    const api = fakeDealCardApi({ deals: [sampleDeal({ labelIds: [VIP.id] })] })
    api.me.permissions.actions.deals = ['view']
    await renderCard({ api, labels: labelsOver(api, [HOT, VIP]) })
    const block = summaryBlock()
    await waitFor(() => expect(chipNames(block)).toEqual(['VIP']))
    expect(within(block).queryByRole('button', { name: /мітки/i })).toBeNull()
    expect(within(block).queryByRole('checkbox')).toBeNull()
  })

  it('менеджер у чужой сделки (охват «свои») — без кнопки; без меток — «Не вказано»', async () => {
    const api = fakeDealCardApi({
      role: 'manager',
      deals: [sampleDeal({ ownerId: OTHER_USER_ID })],
    })
    await renderCard({ api, labels: labelsOver(api, [HOT, VIP]) })
    const block = summaryBlock()
    const row = await waitFor(() => {
      const found = [...block.querySelectorAll('.deal-card__row')].find(
        (item) => item.querySelector('dt')?.textContent === 'Мітки',
      )
      if (!found) throw new Error('нет строки «Мітки»')
      return found as HTMLElement
    })
    await waitFor(() => expect(row.querySelector('dd')?.textContent).toBe('Не вказано'))
    expect(within(block).queryByRole('button', { name: /мітки/i })).toBeNull()
  })

  it('axe: строка с чипами и открытый выбор меток — без нарушений; тексты ru', async () => {
    const api = fakeDealCardApi({ deals: [sampleDeal({ labelIds: [VIP.id] })] })
    await renderCard({ api, labels: labelsOver(api, [HOT, VIP]), language: 'ru' })
    const block = summaryBlock('Сводка')
    await waitFor(() => expect(chipNames(block, 'Метки')).toEqual(['VIP']))
    expect(await axeViolations(block)).toEqual([])
    fireEvent.click(within(block).getByRole('button', { name: 'Изменить метки' }))
    await within(block).findByRole('group', { name: 'Метки' })
    expect(within(block).getByRole('button', { name: 'Готово' })).toBeTruthy()
    expect(await axeViolations(block)).toEqual([])
  })
})

// Тикет crm-pipedrive-look/75: правила названий — в deal-changes.test.tsx, здесь — что карточка
// отдаёт ленте свой клиент и права.
describe('карточка сделки: организация и контакт в истории', () => {
  const change = (n: number, field: string, before: unknown, after: unknown): TimelineItem => ({
    kind: 'change',
    id: `00000000-0000-4000-9300-75000000000${n}`,
    occurredAt: `2026-11-0${n}T10:00:00.000Z`,
    actorId: USER_ID,
    actorName: 'Власник',
    change: { field, before, after },
  })
  const rows = async () =>
    [...(await historyList()).querySelectorAll('.timeline__change')].map((row) => row.textContent)
  const timeline = () =>
    fakeTimelineApi([
      change(2, 'primaryContactId', PARTICIPANT_ID, CONTACT_ID),
      change(1, 'organizationId', null, ORGANIZATION_ID),
    ])

  it('показаны названием и именем', async () => {
    await renderCard({ timeline: timeline() })
    await waitFor(async () =>
      expect((await rows()).toSorted()).toEqual([
        'Контакт: Петро Мельник → Ірина Мельник',
        'Організація: — → Студія Мельник',
      ]),
    )
  })

  it('без права на организации и контакты — «інший запис»', async () => {
    const api = fakeDealCardApi()
    api.me.permissions.actions.organizations = []
    api.me.permissions.actions.contacts = []
    await renderCard({ api, timeline: timeline() })
    expect((await rows()).toSorted()).toEqual([
      'Контакт: інший запис → інший запис',
      'Організація: — → інший запис',
    ])
  })
})

describe('карточка сделки: слияние (тикет crm-intake/02)', () => {
  const SECOND_ID = '00000000-0000-4000-9200-0000000000b2'
  const SECOND = 'Петро — консультація'
  const twoDeals = () =>
    fakeDealCardApi({ deals: [sampleDeal(), sampleDeal({ id: SECOND_ID, title: SECOND })] })

  async function openMergeDialog() {
    fireEvent.click(screen.getByRole('button', { name: 'Інші дії з угодою' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: "Об'єднати з…" }))
    const dialog = await screen.findByRole('dialog', { name: "Об'єднати угоди" })
    fireEvent.change(within(dialog).getByRole('combobox', { name: 'Друга угода' }), {
      target: { value: 'Петро' },
    })
    fireEvent.mouseDown(await within(dialog).findByRole('option', { name: new RegExp(SECOND) }))
    return dialog
  }

  it('слияние сделок без контакта (тикет crm-deals/21): в поиске только состояние, слова «null» нет', async () => {
    const api = twoDeals()
    for (const deal of api.deals) deal.primaryContactId = null
    await renderCard({ api, merges: fakeDealMergesApi({ cards: api }) })
    fireEvent.click(screen.getByRole('button', { name: 'Інші дії з угодою' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: "Об'єднати з…" }))
    const dialog = await screen.findByRole('dialog', { name: "Об'єднати угоди" })
    fireEvent.change(within(dialog).getByRole('combobox', { name: 'Друга угода' }), {
      target: { value: 'Петро' },
    })
    const option = await within(dialog).findByRole('option', { name: new RegExp(SECOND) })
    expect(option.textContent).toBe(`${SECOND}Відкрита`)
    fireEvent.mouseDown(option)
    await within(dialog).findByText(/^Заповнені поля угоди/)
    expect(within(dialog).queryByText(/контакт/i)).toBeNull()
    expect(dialog.textContent).not.toContain('null')
  })

  it("«Об'єднати з…»: направление, «Поміняти місцями», предпросмотр, отказ, слияние и откат из списка", async () => {
    const api = twoDeals()
    const merges = fakeDealMergesApi({
      cards: api,
      preview: {
        notes: 2,
        fields: [{ field: 'amount', value: { amount: 300, currency: 'EUR' } }],
        convertedProducts: 1,
      },
    })
    await renderCard({ api, merges })
    const dialog = await openMergeDialog()
    const direction = () =>
      within(dialog).getByLabelText("Що залишиться після об'єднання").textContent
    expect(direction()).toBe(`Залишиться${TITLE}Буде прихована${SECOND}`)
    const preview = await within(dialog).findByRole('region', { name: 'Що перейде' })
    expect(
      within(preview)
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual(['Заповниться: Сума: 300\u00a0€', '2 нотатки'])
    expect(within(preview).getByRole('status').textContent).toBe(
      '1 рядок товарів отримає ціну товару в EUR.',
    )

    fireEvent.click(within(dialog).getByRole('button', { name: 'Поміняти місцями' }))
    expect(direction()).toBe(`Залишиться${SECOND}Буде прихована${TITLE}`)
    await waitFor(() => expect(merges.calls).toContain(`preview ${SECOND_ID} ${DEAL_ID}`))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Поміняти місцями' }))
    await within(dialog).findByRole('region', { name: 'Що перейде' })

    merges.fail = new DealMergesApiError(404, 'DEAL_MERGED')
    fireEvent.click(within(dialog).getByRole('button', { name: "Об'єднати" }))
    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      "Угоду вже об'єднано з іншою.",
    )
    fireEvent.click(within(dialog).getByRole('button', { name: "Об'єднати" }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(merges.calls.filter((call) => call.startsWith('merge '))).toEqual([
      `merge ${DEAL_ID} ${SECOND_ID}`,
      `merge ${DEAL_ID} ${SECOND_ID}`,
    ])

    const list = await screen.findByRole('region', { name: "Об'єднані угоди" })
    expect(within(list).getByRole('listitem').textContent).toContain(SECOND)
    merges.skipped = [
      { kind: 'note', itemId: 'n-1', field: null, value: null, reason: 'gone' },
      { kind: 'field', itemId: null, field: 'amount', value: 300, reason: 'changed' },
    ]
    fireEvent.click(within(list).getByRole('button', { name: "Скасувати об'єднання" }))
    const confirm = await screen.findByRole('dialog', { name: "Скасувати об'єднання?" })
    expect(confirm.textContent).toContain(`«${SECOND}» знову стане окремою угодою`)
    fireEvent.click(within(confirm).getByRole('button', { name: "Скасувати об'єднання" }))
    const done = await screen.findByRole('dialog', { name: "Об'єднання скасовано" })
    expect(within(done).getByRole('status').textContent).toBe(`«${SECOND}» знову окрема угода.`)
    expect(
      within(within(done).getByRole('list', { name: 'Не повернулося:' }))
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual(['Нотатка — видалено', "Сума — змінено після об'єднання, залишено як є"])
    fireEvent.click(within(done).getAllByRole('button', { name: 'Закрити' }).at(-1) as HTMLElement)
    await waitFor(() =>
      expect(screen.queryByRole('region', { name: "Об'єднані угоди" })).toBeNull(),
    )
  })

  // Тикет crm-pipedrive-look/81: строки «0 учасників», «0 файлів» не показываем.
  it.each([
    [
      'все ненулевые — на месте',
      { products: 1, participants: 2, labels: 2, notes: 5, files: 3, tasks: 4 },
      ['1 рядок товарів', '2 учасники', '2 мітки', '5 нотаток', '3 файли', '4 задачі'],
    ],
    ['только метка', { labels: 1 }, ['1 мітка']],
    [
      'только основной контакт',
      { primaryContactId: 'c-9' },
      ['Контакт другої угоди стане учасником'],
    ],
    [
      'только поле',
      { fields: [{ field: 'amount', value: { amount: 300, currency: 'EUR' } }] },
      ['Заповниться: Сума: 300\u00a0€'],
    ],
  ])('предпросмотр без строк с нулём: %s', async (_name, preview, lines) => {
    const api = twoDeals()
    await renderCard({ api, merges: fakeDealMergesApi({ cards: api, preview }) })
    const dialog = await openMergeDialog()
    const block = await within(dialog).findByRole('region', { name: 'Що перейде' })
    expect(
      within(block)
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual(lines)
  })

  // Тикет crm-deals/19: вторая сделка — и по телефону или email клиента; чья она, видно в строке.
  describe('поиск второй сделки по клиенту', () => {
    const MARKO_ID = '00000000-0000-4000-9200-0000000000c9'
    async function searchDeal(query: string, inScope = true) {
      const api = fakeDealCardApi({
        deals: [
          sampleDeal(),
          sampleDeal({ id: SECOND_ID, title: SECOND, primaryContactId: MARKO_ID }),
        ],
      })
      if (inScope) {
        api.contacts.push({
          id: MARKO_ID,
          firstName: 'Марко',
          lastName: 'Вигаданий',
          organizationId: null,
          possibleDuplicate: false,
          phones: ['+380671112233', '032 212 34 56'],
          emails: ['marko@example.test'],
          custom: {},
        })
      }
      await renderCard({ api, merges: fakeDealMergesApi({ cards: api }) })
      fireEvent.click(screen.getByRole('button', { name: 'Інші дії з угодою' }))
      fireEvent.click(await screen.findByRole('menuitem', { name: "Об'єднати з…" }))
      const dialog = await screen.findByRole('dialog', { name: "Об'єднати угоди" })
      fireEvent.change(within(dialog).getByRole('combobox', { name: 'Друга угода' }), {
        target: { value: query },
      })
      return dialog
    }

    it.each([
      ['имя клиента', 'вигад', '+380 67 111 2233'],
      ['часть номера', '111 22', '+380 67 111 2233'],
      ['номер в другой записи', '(067) 111-22-33', '+380 67 111 2233'],
      ['второй номер клиента', '212 34', '032 212 34 56'],
      ['email', 'marko@', '+380 67 111 2233'],
    ])('%s: сделка находится, в строке — клиент, email и номер', async (_label, query, phone) => {
      const dialog = await searchDeal(query)
      const option = await within(dialog).findByRole('option', { name: /Петро/ })
      expect(option.textContent).toBe(
        `${SECOND}Марко Вигаданий · marko@example.test · ${phone} · Відкрита`,
      )
    })

    // Две сделки одного клиента: названия начинаются одинаково, различает их конец.
    it('пара сделок одного клиента: имя не повторяется, конец названия не обрезается', async () => {
      const contact = {
        id: MARKO_ID,
        firstName: 'Світлана',
        lastName: 'Вигадана',
        organizationId: null,
        possibleDuplicate: false,
        phones: ['+380671112233'],
        emails: [],
        custom: {},
      }
      const titles = [
        'Світлана Вигадана — вебінар',
        'Світлана Вигадана — заявка з сайту',
        // Название начинается не с имени клиента, а с похожего слова.
        'Світлана Вигаданаська — курс',
      ]
      const api = fakeDealCardApi({
        deals: [
          sampleDeal(),
          ...titles.map((title, n) =>
            sampleDeal({
              id: `00000000-0000-4000-9200-0000000000e${n}`,
              title,
              primaryContactId: MARKO_ID,
            }),
          ),
        ],
      })
      api.contacts.push(contact)
      await renderCard({ api })
      fireEvent.click(screen.getByRole('button', { name: 'Інші дії з угодою' }))
      fireEvent.click(await screen.findByRole('menuitem', { name: "Об'єднати з…" }))
      const dialog = await screen.findByRole('dialog', { name: "Об'єднати угоди" })
      fireEvent.change(within(dialog).getByRole('combobox', { name: 'Друга угода' }), {
        target: { value: '111 22' },
      })
      const options = await within(dialog).findAllByRole('option')
      expect(options.map((option) => option.textContent)).toEqual([
        `${titles[0]}+380 67 111 2233 · Відкрита`,
        `${titles[1]}+380 67 111 2233 · Відкрита`,
        `${titles[2]}Світлана Вигадана · +380 67 111 2233 · Відкрита`,
      ])
      const tails = options.map((option) => option.querySelector('.ui-popup__tail')?.textContent)
      expect(tails.slice(0, 2)).toEqual([' Вигадана — вебінар', ' — заявка з сайту'])
    })

    it('один запрос на набор', async () => {
      const api = twoDeals()
      const merges = fakeDealMergesApi({ cards: api })
      const search = vi.spyOn(merges, 'searchDeals')
      await renderCard({ api, merges })
      fireEvent.click(screen.getByRole('button', { name: 'Інші дії з угодою' }))
      fireEvent.click(await screen.findByRole('menuitem', { name: "Об'єднати з…" }))
      const dialog = await screen.findByRole('dialog', { name: "Об'єднати угоди" })
      typeFast(within(dialog).getByRole('combobox', { name: 'Друга угода' }), 'Петро')
      await within(dialog).findByRole('option', { name: /Петро/ })
      expect(search.mock.calls.map(([, text]) => text)).toEqual(['Петро'])
    })

    it('клиент вне доступа: по номеру сделка не находится, по названию — без клиента', async () => {
      const dialog = await searchDeal('111 22', false)
      await within(dialog).findByText('Угод не знайдено')
      fireEvent.change(within(dialog).getByRole('combobox', { name: 'Друга угода' }), {
        target: { value: 'Петро' },
      })
      const option = await within(dialog).findByRole('option', { name: /Петро/ })
      expect(option.textContent).toBe(`${SECOND}Відкрита`)
    })
  })

  // Строк нет — это ещё не «ничего не перейдёт»: о полях, закрытых от роли, API не сообщает.
  it('предпросмотр без единой строки: ни заголовка, ни «нічого не перейде»', async () => {
    const api = twoDeals()
    await renderCard({ api, merges: fakeDealMergesApi({ cards: api }) })
    const dialog = await openMergeDialog()
    await within(dialog).findByText(/Заповнені поля/)
    expect(within(dialog).queryByRole('region', { name: 'Що перейде' })).toBeNull()
    expect(within(dialog).queryByRole('heading', { name: 'Що перейде' })).toBeNull()
    expect(within(dialog).queryByText(/нічого/i)).toBeNull()
  })

  // Тикет crm-pipedrive-look/88: о задачах, закрытых от пользователя, — без числа.
  it.each([
    [{ tasks: 1, tasksHidden: true }, ['1 задача']],
    [{ tasksHidden: true }, []],
  ])('закрытые задачи в предпросмотре названы: %o', async (preview, lines) => {
    const api = twoDeals()
    await renderCard({ api, merges: fakeDealMergesApi({ cards: api, preview }) })
    const dialog = await openMergeDialog()
    await within(dialog).findByText('Є задачі поза вашим доступом. Вони теж перейдуть.')
    expect(
      within(dialog)
        .queryAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual(lines)
  })

  it('после слияния прежний список задач из кэша забыт', async () => {
    const api = twoDeals()
    const queryClient = new QueryClient()
    const list = [...tasksQueryKey(PROJECT_ALPI.id), 'list', 'прежний экран']
    queryClient.setQueryData(list, ['задача'])
    await renderCard({ api, queryClient })
    const dialog = await openMergeDialog()
    const submit = within(dialog).getByRole('button', { name: "Об'єднати" }) as HTMLButtonElement
    await waitFor(() => expect(submit.disabled).toBe(false))
    expect(queryClient.getQueryData(list)).toEqual(['задача'])
    fireEvent.click(submit)
    await screen.findByRole('region', { name: "Об'єднані угоди" })
    expect(queryClient.getQueryData(list)).toBeUndefined()
  })

  // Тикет crm-pipedrive-look/70: вместо названия поля стоял его код.
  it('своё поле в предпросмотре — названием из настроек; код — только если поля больше нет', async () => {
    const api = twoDeals()
    const merges = fakeDealMergesApi({
      cards: api,
      preview: {
        fields: [
          { field: 'custom.barrier', value: 'Ціна' },
          { field: 'custom.archived', value: 'x' },
          { field: 'custom.gone', value: 'x' },
        ],
      },
    })
    const fields = fakeCustomFieldsApi({
      fields: [
        fieldDef({ groupId: 'g-1', code: 'barrier', nameUk: 'Що заважає купити' }),
        fieldDef({
          groupId: 'g-1',
          code: 'archived',
          nameUk: 'Старе поле',
          archivedAt: '2026-11-01T10:00:00.000Z',
        }),
      ],
    })
    await renderCard({ api, merges, fields })
    const preview = await within(await openMergeDialog()).findByRole('region', {
      name: 'Що перейде',
    })
    await waitFor(() =>
      expect(
        within(preview)
          .getAllByRole('listitem')
          .slice(0, 3)
          .map((item) => item.textContent),
      ).toEqual([
        'Заповниться: Що заважає купити',
        'Заповниться: Старе поле',
        'Заповниться: Поле gone',
      ]),
    )
  })

  const barrier = () =>
    fakeCustomFieldsApi({
      fields: [fieldDef({ groupId: 'g-1', code: 'barrier', nameUk: 'Що заважає купити' })],
    })
  const changed = (field: string) => ({
    kind: 'field',
    itemId: null,
    field,
    value: 'x',
    reason: 'changed' as const,
  })

  /** Откат, который не вернул `skipped`: пункты итога; `onUndo` — пока он идёт. */
  async function undoSkipped(
    skipped: FakeDealMergesApi['skipped'],
    {
      fields = barrier(),
      onUndo = () => {},
    }: { fields?: FakeCustomFieldsApi; onUndo?: () => void } = {},
  ) {
    const api = twoDeals()
    const merges = fakeDealMergesApi({ cards: api })
    merges.merges.push(
      sampleDealMerge({
        survivorId: DEAL_ID,
        mergedId: SECOND_ID,
        mergedDeal: { id: SECOND_ID, title: SECOND },
      }),
    )
    merges.skipped = skipped
    const undo = merges.undo
    merges.undo = async (...args) => {
      onUndo()
      return undo(...args)
    }
    await renderCard({ api, merges, fields })
    const list = await screen.findByRole('region', { name: "Об'єднані угоди" })
    fireEvent.click(within(list).getByRole('button', { name: "Скасувати об'єднання" }))
    const confirm = await screen.findByRole('dialog', { name: "Скасувати об'єднання?" })
    fireEvent.click(within(confirm).getByRole('button', { name: "Скасувати об'єднання" }))
    const done = await screen.findByRole('dialog', { name: "Об'єднання скасовано" })
    return () =>
      within(within(done).getByRole('list', { name: 'Не повернулося:' }))
        .getAllByRole('listitem')
        .map((item) => item.textContent)
  }

  // Тикет crm-pipedrive-look/75: итог отмены называл своё поле кодом.
  it('итог отмены: своё поле — названием, код — только если поля больше нет; остальное с подписями', async () => {
    const items = await undoSkipped([
      ...['organizationId', 'expectedCloseDate', 'amount', 'custom.barrier', 'custom.gone'].map(
        changed,
      ),
      { kind: 'deal_label', itemId: 'l-1', field: null, value: null, reason: 'gone' },
      { kind: 'registration', itemId: 'r-1', field: null, value: null, reason: 'changed' },
    ])
    const kept = "змінено після об'єднання, залишено як є"
    await waitFor(() =>
      expect(items()).toEqual([
        `Організація — ${kept}`,
        `Дата закриття — ${kept}`,
        `Сума — ${kept}`,
        `Що заважає купити — ${kept}`,
        `Поле gone — ${kept}`,
        'Мітка — видалено',
        "Реєстрація — змінено після об'єднання",
      ]),
    )
  })

  it('итог отмены: задачи — подписями и числом, закрытые — одной строкой', async () => {
    const task = (itemId: string, reason: 'gone' | 'changed') => ({
      kind: 'task',
      itemId,
      field: null,
      value: null,
      reason,
    })
    const items = await undoSkipped([
      task('t-1', 'changed'),
      task('t-2', 'changed'),
      task('t-3', 'gone'),
      { kind: 'hidden_task', itemId: null, field: null, value: null, reason: 'changed' },
    ])
    expect(items()).toEqual([
      "Задача — змінено після об'єднання (2)",
      'Задача — видалено',
      "Задачі поза вашим доступом — змінено після об'єднання",
    ])
  })

  it('итог отмены: список полей отказан — код, прежнего названия из кэша нет', async () => {
    const fields = barrier()
    const items = await undoSkipped([changed('custom.barrier')], {
      fields,
      // Карточка список уже получила; пока шёл откат, его закрыли.
      onUndo: () => {
        fields.fields = async () => {
          throw new CustomFieldsApiError(403, 'PERMISSION_DENIED')
        }
      },
    })
    await waitFor(() =>
      expect(items()).toEqual(["Поле barrier — змінено після об'єднання, залишено як є"]),
    )
  })

  it('итог отмены без своих полей их список не запрашивает', async () => {
    const fields = barrier()
    let asked = 0
    const items = await undoSkipped([changed('amount')], {
      fields,
      onUndo: () => {
        const list = fields.fields
        fields.fields = (...args) => {
          asked += 1
          return list(...args)
        }
      },
    })
    expect(items()).toEqual(["Сума — змінено після об'єднання, залишено як є"])
    expect(asked).toBe(0)
  })

  // Тикет crm-integrations-api/29: вместо полей, которых роль не видит, сервер отдаёт одну строку.
  it('итог отмены: недоступное поле — подписью, без кода и без запроса списка полей', async () => {
    const fields = barrier()
    let asked = 0
    const items = await undoSkipped(
      [{ kind: 'hidden_field', itemId: null, field: null, value: null, reason: 'changed' }],
      {
        fields,
        onUndo: () => {
          const list = fields.fields
          fields.fields = (...args) => {
            asked += 1
            return list(...args)
          }
        },
      },
    )
    expect(items()).toEqual(["Недоступне поле — змінено після об'єднання"])
    expect(document.body.textContent).not.toContain('hidden_field')
    expect(asked).toBe(0)
  })

  it('слияние, где остаётся вторая сделка, ведёт в её карточку', async () => {
    const api = twoDeals()
    const { merges } = await renderCard({ api })
    const dialog = await openMergeDialog()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Поміняти місцями' }))
    await within(dialog).findByText(/Заповнені поля/)
    fireEvent.click(within(dialog).getByRole('button', { name: "Об'єднати" }))
    await screen.findByRole('heading', { level: 1, name: SECOND })
    expect(merges.calls).toContain(`merge ${SECOND_ID} ${DEAL_ID}`)
  })

  it("ссылка на слитую сделку: «Угоду об'єднано» со ссылкой на оставшуюся и откатом", async () => {
    const api = twoDeals()
    const merges = fakeDealMergesApi({ cards: api })
    await merges.merge('p', DEAL_ID, SECOND_ID)
    await renderCard({ api, merges, dealId: SECOND_ID })
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe("Угоду об'єднано")
    const link = await screen.findByRole('link', { name: TITLE })
    expect(link.getAttribute('href')).toBe(`/p/alpi/deals/${DEAL_ID}`)

    fireEvent.click(screen.getByRole('button', { name: "Скасувати об'єднання" }))
    const confirm = await screen.findByRole('dialog', { name: "Скасувати об'єднання?" })
    fireEvent.click(within(confirm).getByRole('button', { name: "Скасувати об'єднання" }))
    const done = await screen.findByRole('dialog', { name: "Об'єднання скасовано" })
    fireEvent.click(within(done).getAllByRole('button', { name: 'Закрити' }).at(-1) as HTMLElement)
    await screen.findByRole('heading', { level: 1, name: SECOND })
  })

  it('регистрации перечитываются после слияния и после отката (тикет crm-intake/09)', async () => {
    const api = twoDeals()
    const own = sampleRegistration({ dealId: DEAL_ID, sourceName: 'Своя' })
    const moved = sampleRegistration({ dealId: DEAL_ID, sourceName: 'Перенесена' })
    const registrations = fakeRegistrationsApi({ [`deal:${DEAL_ID}`]: [own] })
    await renderCard({ api, registrations })
    const sources = async () =>
      within(await screen.findByRole('list', { name: 'Реєстрації' }))
        .getAllByText(/^(Своя|Перенесена)$/)
        .map((node) => node.textContent)
    expect(await sources()).toEqual(['Своя'])

    // Слияние переносит регистрации второй сделки к этой.
    const dialog = await openMergeDialog()
    await within(dialog).findByText(/Заповнені поля/)
    registrations.byOwner.set(`deal:${DEAL_ID}`, [moved, own])
    fireEvent.click(within(dialog).getByRole('button', { name: "Об'єднати" }))
    await waitFor(async () => expect(await sources()).toEqual(['Перенесена', 'Своя']))

    // Откат возвращает их второй сделке.
    registrations.byOwner.set(`deal:${DEAL_ID}`, [own])
    const list = await screen.findByRole('region', { name: "Об'єднані угоди" })
    fireEvent.click(within(list).getByRole('button', { name: "Скасувати об'єднання" }))
    const confirm = await screen.findByRole('dialog', { name: "Скасувати об'єднання?" })
    fireEvent.click(within(confirm).getByRole('button', { name: "Скасувати об'єднання" }))
    await screen.findByRole('dialog', { name: "Об'єднання скасовано" })
    await waitFor(async () => expect(await sources()).toEqual(['Своя']))
  })

  it('срок отката прошёл — на странице слитой сделки кнопки отката нет', async () => {
    const api = twoDeals()
    api.mergedInto[SECOND_ID] = {
      merged_into_id: DEAL_ID,
      merge_id: sampleDealMerge().id,
      undo_until: '2020-01-01T00:00:00.000Z',
    }
    await renderCard({ api, dealId: SECOND_ID })
    await screen.findByRole('link', { name: TITLE })
    expect(screen.queryByRole('button', { name: "Скасувати об'єднання" })).toBeNull()
  })

  it('изменения слитой сделки в ленте оставшейся — с пометкой «зі злитої угоди»', async () => {
    const merged: TimelineItem = {
      kind: 'change',
      id: '00000000-0000-4000-9300-100000000009',
      occurredAt: '2026-11-06T10:00:00.000Z',
      actorId: USER_ID,
      actorName: 'Власник',
      change: {
        field: 'title',
        before: 'Стара',
        after: 'Нова',
        mergedDealId: SECOND_ID,
      } as NonNullable<TimelineItem['change']>,
    }
    await renderCard({ timeline: fakeTimelineApi([...timelineItems(), merged]) })
    const all = await historyList()
    await waitFor(() => expect(within(all).getAllByRole('listitem')).toHaveLength(5))
    const marks = within(all).getAllByText('(зі злитої угоди)')
    expect(marks).toHaveLength(1)
    expect(marks[0]?.parentElement?.textContent).toContain('Назва: Стара → Нова (зі злитої угоди)')
  })

  it('изменение товаров в ленте — словами, цены в валюте на тот момент (тикет crm-integrations-api/26)', async () => {
    const line = { id: 'line-1', productId: 'product-1', name: 'Курс', quantity: 1, unitPrice: 100 }
    const at = (day: string, change: Record<string, unknown>): TimelineItem => ({
      kind: 'change',
      id: `00000000-0000-4000-9300-1000000001${day}`,
      occurredAt: `2026-11-${day}T10:00:00.000Z`,
      actorId: USER_ID,
      actorName: 'Власник',
      change: change as unknown as NonNullable<TimelineItem['change']>,
    })
    await renderCard({
      timeline: fakeTimelineApi([
        at('06', { field: 'products', before: [], after: [line] }),
        at('07', { field: 'currency', before: 'UAH', after: 'EUR' }),
        at('08', { field: 'products', before: [line], after: [{ ...line, unitPrice: 90 }] }),
        at('09', { field: 'products', before: [line], after: [], mergedDealId: SECOND_ID }),
      ]),
    })
    const texts = within(await historyList())
      .getAllByRole('listitem')
      .map((row) => row.querySelector('.timeline__change')?.textContent?.replaceAll(' ', ' '))
    expect(texts).toEqual([
      'Товари: прибрано Курс, 1 × 100 (зі злитої угоди)',
      'Товари: змінено Курс: ціна 100 € → 90 €',
      'Валюта: UAH → EUR',
      'Товари: додано Курс, 1 × 100 ₴',
    ])
  })

  it('слияние сменило валюту сделки, откат вернул: товар добавлен и убран по цене в валюте слитой (тикет crm-integrations-api/26)', async () => {
    const line = { id: 'line-1', productId: 'product-1', name: 'Курс', quantity: 1, unitPrice: 15 }
    // Записи одного действия — с одним временем; их порядок между собой случаен (по id).
    type Change = NonNullable<TimelineItem['change']>
    const at = (id: string, day: string, change: Change): TimelineItem => ({
      kind: 'change',
      id: `00000000-0000-4000-9300-1000000002${id}`,
      occurredAt: `2026-11-${day}T10:00:00.000Z`,
      actorId: USER_ID,
      actorName: 'Власник',
      change,
    })
    await renderCard({
      timeline: fakeTimelineApi([
        at('01', '08', { field: 'currency', before: 'EUR', after: 'USD' }),
        at('02', '08', { field: 'products', before: [], after: [line] }),
        at('03', '09', { field: 'products', before: [line], after: [] }),
        at('04', '09', { field: 'currency', before: 'USD', after: 'EUR' }),
      ]),
    })
    const texts = within(await historyList())
      .getAllByRole('listitem')
      .map((row) => row.querySelector('.timeline__change')?.textContent?.replaceAll(' ', ' '))
      .filter((text) => text?.startsWith('Товари'))
    expect(texts).toEqual(['Товари: прибрано Курс, 1 × 15 $', 'Товари: додано Курс, 1 × 15 $'])
  })

  it('изменение отката в ленте — автор «кто откатил» и пометка «скасування операції» со ссылкой (тикет crm-history/07)', async () => {
    const undone: TimelineItem = {
      kind: 'change',
      id: '00000000-0000-4000-9300-100000000010',
      occurredAt: '2026-11-07T10:00:00.000Z',
      actorId: 'user-2',
      actorName: 'Олена',
      change: {
        field: 'title',
        before: 'Нова',
        after: 'Стара',
        operation: {
          id: '00000000-0000-4000-9700-000000000001',
          kind: 'undo',
          undoOf: { id: '00000000-0000-4000-9500-000000000001', action: 'deals.archive' },
        },
      },
    }
    // Изменение самой массовой операции — без пометки отката.
    const bulk: TimelineItem = {
      kind: 'change',
      id: '00000000-0000-4000-9300-100000000011',
      occurredAt: '2026-11-06T12:00:00.000Z',
      actorId: USER_ID,
      actorName: 'Власник',
      change: {
        field: 'title',
        before: 'Стара',
        after: 'Нова',
        operation: { id: '00000000-0000-4000-9500-000000000001', kind: 'bulk', undoOf: null },
      },
    }
    await renderCard({ timeline: fakeTimelineApi([...timelineItems(), undone, bulk]) })
    const all = await historyList()
    await waitFor(() => expect(within(all).getAllByRole('listitem')).toHaveLength(6))
    const [item] = within(all).getAllByRole('listitem')
    expect(item?.textContent).toContain('Олена')
    const mark = within(item as HTMLElement).getByRole('link', {
      name: 'скасування операції «Архівування угод»',
    })
    expect(mark.getAttribute('href')).toMatch(/\/p\/alpi\/settings\/history$/)
    // Изменение массовой операции и обычные строки — без пометки.
    expect(within(all).getAllByRole('link', { name: /скасування/ })).toHaveLength(1)
    const bulkRow = within(all)
      .getAllByRole('listitem')
      .find((row) => row.textContent?.includes('Стара → Нова'))
    expect(bulkRow).toBeDefined()
    expect(within(bulkRow as HTMLElement).queryByRole('link')).toBeNull()
  })
})

describe('карточка сделки: регистрации (тикет crm-intake/09)', () => {
  /** Значение строки «подпись — значение» блока регистраций. */
  const rowValue = (scope: HTMLElement, label: string) =>
    within(scope).getByText(label, { selector: 'dt' }).nextElementSibling?.textContent

  const detailed = () =>
    sampleRegistration({
      contactId: CONTACT_ID,
      dealId: DEAL_ID,
      dealTitle: TITLE,
      createdAt: '2026-11-20T10:00:00.000Z',
      form: 'Форма на головній',
      webinar: 'Вебінар 12 листопада',
      planName: 'Базовий',
      pageUrl: 'https://example.test/kurs?utm_source=facebook',
      referrer: 'https://www.google.com/',
      userAgent: 'Mozilla/5.0 (test)',
      utmSource: 'facebook',
      gclid: 'g-1',
      extra: { misto: 'Київ', vik: 30 },
      view: {
        startedAt: '2026-11-20T18:00:00.000Z',
        finishedAt: '2026-11-20T19:05:00.000Z',
        minutes: 65,
        extra: { vidsotok: 90 },
        updatedAt: '2026-11-20T19:06:00.000Z',
      },
    })

  it('блок вместо заглушки: новые сверху; раскрытие — метки, extra строками «ключ: значение», просмотр', async () => {
    const older = sampleRegistration({
      contactId: CONTACT_ID,
      dealId: DEAL_ID,
      sourceName: 'Старий лендінг',
      createdAt: '2026-11-19T10:00:00.000Z',
    })
    const registrations = fakeRegistrationsApi({ [`deal:${DEAL_ID}`]: [detailed(), older] })
    await renderCard({ registrations })

    const list = await screen.findByRole('list', { name: 'Реєстрації' })
    const [first, second] = within(list).getAllByRole('listitem')
    if (!first || !second) throw new Error('нет двух регистраций')
    expect(rowValue(first, 'Джерело')).toBe('Лендінг курсу')
    expect(rowValue(second, 'Джерело')).toBe('Старий лендінг')
    expect(rowValue(first, 'Форма')).toBe('Форма на головній')
    expect(rowValue(first, 'Вебінар')).toBe('Вебінар 12 листопада')
    expect(rowValue(first, 'Тариф')).toBe('Базовий')
    expect(within(first).getByText(rowValue(first, 'Час') ?? '', { selector: 'time' })).toBeTruthy()
    // В карточке сделки ссылки на сделку нет — она и так открыта.
    expect(within(first).queryByText('Угода', { selector: 'dt' })).toBeNull()

    const more = within(first).getByText('Усі дані').closest('details')
    if (!more) throw new Error('нет раскрытия')
    expect(more.open).toBe(false)
    expect(rowValue(more, 'Сторінка')).toBe('https://example.test/kurs?utm_source=facebook')
    expect(rowValue(more, 'referrer')).toBe('https://www.google.com/')
    expect(rowValue(more, 'user_agent')).toBe('Mozilla/5.0 (test)')
    expect(rowValue(more, 'utm_source')).toBe('facebook')
    expect(rowValue(more, 'gclid')).toBe('g-1')
    expect(within(more).queryByText('fbclid', { selector: 'dt' })).toBeNull()
    expect(rowValue(more, 'misto')).toBe('Київ')
    expect(rowValue(more, 'vik')).toBe('30')
    expect(within(more).getByText('Перегляд вебінару')).toBeTruthy()
    expect(rowValue(more, 'Почав дивитися')).toBeTruthy()
    expect(rowValue(more, 'Вийшов')).toBeTruthy()
    expect(rowValue(more, 'Хвилин переглянуто')).toBe('65')
    expect(rowValue(more, 'vidsotok')).toBe('90')
    // У старой регистрации просмотра нет.
    expect(within(second).getByText('Даних про перегляд немає.')).toBeTruthy()
    expect(screen.queryByText('Реєстрації з’являться разом із прийомом заявок.')).toBeNull()
  })

  it('пометки заявки — словами, рядом номер и email, как прислал источник; без пометок их нет', async () => {
    const marked = sampleRegistration({
      contactId: CONTACT_ID,
      dealId: DEAL_ID,
      phone: null,
      phoneRaw: 'немає',
      email: 'olena@example,com',
      warnings: ['PHONE_INVALID', 'PHONE_SHARED', 'CONTACT_KEYS_MISSING'],
    })
    const plain = sampleRegistration({ contactId: CONTACT_ID, phoneRaw: '067 123 45 67' })
    await renderCard({
      registrations: fakeRegistrationsApi({ [`deal:${DEAL_ID}`]: [marked, plain] }),
    })
    const list = await screen.findByRole('list', { name: 'Реєстрації' })
    const [first, second] = within(list).getAllByRole('listitem')
    if (!first || !second) throw new Error('нет двух регистраций')
    for (const text of ['номер неповний', 'номер у кількох клієнтів', 'без контактів']) {
      expect(within(first).getByText(text)).toBeTruthy()
      expect(within(second).queryByText(text)).toBeNull()
    }
    expect(rowValue(first, 'Телефон')).toBe('немає')
    expect(rowValue(first, 'Email')).toBe('olena@example,com')
    expect(within(second).queryByText('067 123 45 67')).toBeNull()
  })

  it('много регистраций — «Показати ще» подгружает следующую страницу по курсору', async () => {
    const rows = [1, 2, 3].map((n) =>
      sampleRegistration({ contactId: CONTACT_ID, dealId: DEAL_ID, sourceName: `Джерело ${n}` }),
    )
    const registrations = fakeRegistrationsApi({ [`deal:${DEAL_ID}`]: rows }, 2)
    await renderCard({ registrations })

    const list = await screen.findByRole('list', { name: 'Реєстрації' })
    expect(within(list).getAllByRole('listitem')).toHaveLength(2)
    fireEvent.click(screen.getByRole('button', { name: 'Показати ще' }))
    await waitFor(() => expect(within(list).getAllByRole('listitem')).toHaveLength(3))
    expect(
      within(list)
        .getAllByRole('listitem')
        .map((item) => rowValue(item, 'Джерело')),
    ).toEqual(['Джерело 1', 'Джерело 2', 'Джерело 3'])
    expect(screen.queryByRole('button', { name: 'Показати ще' })).toBeNull()
    expect(registrations.calls).toEqual([`deal:${DEAL_ID}@0`, `deal:${DEAL_ID}@2`])
  })

  it('без регистраций — «Реєстрацій немає.»', async () => {
    await renderCard()
    expect(await screen.findByText('Реєстрацій немає.')).toBeTruthy()
  })

  it('отказ API — текст ошибки, а не пустой список', async () => {
    const registrations = fakeRegistrationsApi()
    registrations.fail = new RegistrationsApiError(500, 'INTERNAL')
    await renderCard({ registrations })
    expect(await screen.findByText('Не вдалося завантажити реєстрації.')).toBeTruthy()
    expect(screen.queryByText('Реєстрацій немає.')).toBeNull()
  })

  it('тексты ru и экран 375 px', async () => {
    setViewportWidth(375)
    const registrations = fakeRegistrationsApi({ [`deal:${DEAL_ID}`]: [detailed()] })
    await renderCard({ registrations, language: 'ru' })

    const list = await screen.findByRole('list', { name: 'Регистрации' })
    const [item] = within(list).getAllByRole('listitem')
    if (!item) throw new Error('нет регистрации')
    expect(rowValue(item, 'Источник')).toBe('Лендінг курсу')
    expect(rowValue(item, 'Вебинар')).toBe('Вебінар 12 листопада')
    expect(within(item).getByText('Все данные')).toBeTruthy()
    expect(within(item).getByText('Другие поля')).toBeTruthy()
    expect(within(item).getByText('Просмотр вебинара')).toBeTruthy()
    expect(rowValue(item, 'Начал смотреть')).toBeTruthy()
    expect(rowValue(item, 'Вышел')).toBeTruthy()
    expect(rowValue(item, 'Минут просмотрено')).toBe('65')
  })
})

describe('карточка сделки: «Фокус» (тикет crm-tasks/06)', () => {
  it('над историей — невыполненные задачи сделки; «виконано» переносит задачу в историю', async () => {
    const tasks = fakeTasksApi()
    tasks.tasks.push(
      fakeTask({ subject: 'Задача угоди', dealId: DEAL_ID, startDate: '2026-12-10' }),
      fakeTask({ subject: 'Задача іншої угоди', startDate: '2026-12-10' }),
    )
    await renderCard({ tasks, timeline: fakeTimelineApi(timelineItems(), { tasks }) })
    const region = await screen.findByRole('region', { name: 'Фокус' })
    expect(await within(region).findByText('Задача угоди')).toBeTruthy()
    expect(within(region).queryByText('Задача іншої угоди')).toBeNull()

    fireEvent.click(
      within(region).getByRole('checkbox', { name: 'Позначити виконаною: Задача угоди' }),
    )
    await waitFor(() => expect(within(region).queryByText('Задача угоди')).toBeNull())
    const record = (await within(await historyList()).findByText('Задача угоди')).closest('li')
    expect(record?.textContent).toContain('Виконано')
  })
})

describe('карточка сделки: подсказки задач (тикет crm-tasks/08)', () => {
  /** Тип «Задача» стартового набора (значок task) — им ставится задача после выигрыша. */
  const TASK_TYPE_ID = '00000000-0000-4000-9400-000000000004'

  function tasksWithTaskType(): FakeTasksApi {
    const tasks = fakeTasksApi()
    tasks.taskTypes.push({
      id: TASK_TYPE_ID,
      name: 'Задача',
      icon: 'task',
      position: 4,
      archivedAt: null,
    })
    return tasks
  }

  /** День YYYY-MM-DD в поясе проекта, `days` дней назад. */
  const projectDay = (days = 0) =>
    createFormat({ ...DEFAULT_FORMAT_SETTINGS, timeZone: 'Europe/Kyiv' })
      .toLocalInput(Date.now() - days * 86_400_000)
      .slice(0, 10)

  /** «Виграно з датою…» с датой `value` в поясе проекта. */
  async function winOn(value: string) {
    fireEvent.click(screen.getByRole('button', { name: 'Інші дії з угодою' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Виграно з датою…' }))
    const dialog = await screen.findByRole('dialog', { name: 'Позначити як виграну' })
    fireEvent.change(within(dialog).getByLabelText('Дата виграшу'), { target: { value } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Позначити як виграну' }))
    await screen.findByRole('button', { name: 'Відкрити знову' })
  }

  const HINT = 'Запланувати задачу через 3 місяці?'
  const hint = () => screen.findByRole('region', { name: HINT })

  it('выигрыш показывает подсказку; «Запланувати» отправляет задачу типа «Задача» на +3 месяца без времени', async () => {
    const tasks = tasksWithTaskType()
    await renderCard({ tasks })
    fireEvent.click(screen.getByRole('button', { name: 'Виграно' }))
    fireEvent.click(within(await hint()).getByRole('button', { name: 'Запланувати' }))

    const form = await screen.findByRole('form', { name: 'Нова задача' })
    const type = await within(form).findByRole('button', { name: 'Задача' })
    expect(type.getAttribute('aria-pressed')).toBe('true')
    // «Зберегти» — в подвале окна, вне <form> (тикет crm-pipedrive-look/49).
    const dialog = form.closest('dialog') as HTMLElement
    fireEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }))
    await waitFor(() => expect(tasks.calls.create).toHaveLength(1))
    expect(tasks.calls.create[0]).toMatchObject({
      typeId: TASK_TYPE_ID,
      ownerId: USER_ID,
      startDate: addMonths(projectDay(), 3),
      startTime: null,
      endTime: null,
      dealId: DEAL_ID,
    })
    await waitFor(() => expect(screen.queryByRole('region', { name: HINT })).toBeNull())
  })

  it('день выигрыша — в поясе проекта, а не браузера (тикет crm-deals/28)', async () => {
    vi.stubEnv('TZ', 'America/New_York')
    try {
      const tasks = tasksWithTaskType()
      await renderCard({ tasks })
      const day = projectDay(1)
      // В Киеве — уже `day`, в Нью-Йорке — ещё предыдущий день.
      await winOn(`${day}T00:30`)
      fireEvent.click(within(await hint()).getByRole('button', { name: 'Запланувати' }))
      const form = await screen.findByRole('form', { name: 'Нова задача' })
      await within(form).findByRole('button', { name: 'Задача' })
      const dialog = form.closest('dialog') as HTMLElement
      fireEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }))
      await waitFor(() => expect(tasks.calls.create).toHaveLength(1))
      expect(tasks.calls.create[0]?.startDate).toBe(addMonths(day, 3))
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('выигрыш задним числом, три месяца уже прошли — подсказки нет (тикет crm-deals/28)', async () => {
    await renderCard()
    await winOn(`${projectDay(100)}T12:30`)
    expect(screen.queryByRole('region', { name: HINT })).toBeNull()
  })

  it('без типа «Задача» — первый тип списка', async () => {
    await renderCard({ tasks: fakeTasksApi() })
    fireEvent.click(screen.getByRole('button', { name: 'Виграно' }))
    fireEvent.click(within(await hint()).getByRole('button', { name: 'Запланувати' }))
    const form = await screen.findByRole('form', { name: 'Нова задача' })
    const first = await within(form).findByRole('button', { name: 'Дзвінок' })
    expect(first.getAttribute('aria-pressed')).toBe('true')
  })

  it('«Ні» закрывает подсказку — запроса создания задачи нет (ADR 0003)', async () => {
    const tasks = tasksWithTaskType()
    const { api } = await renderCard({ tasks })
    fireEvent.click(screen.getByRole('button', { name: 'Виграно' }))
    fireEvent.click(within(await hint()).getByRole('button', { name: 'Ні' }))
    await waitFor(() => expect(screen.queryByRole('region', { name: HINT })).toBeNull())
    expect(api.calls).toEqual(['win'])
    // Задача сама не создаётся: дать отложенным запросам время дойти.
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(tasks.calls.create).toEqual([])
    expect(screen.queryByRole('form', { name: 'Нова задача' })).toBeNull()
  })

  it('«виконано» в «Фокусе» открывает окно «Запланувати наступну задачу» со сделкой', async () => {
    const tasks = fakeTasksApi()
    tasks.tasks.push(fakeTask({ subject: 'Задача угоди', dealId: DEAL_ID, ownerId: OTHER_USER_ID }))
    await renderCard({ tasks, timeline: fakeTimelineApi(timelineItems(), { tasks }) })
    const region = await screen.findByRole('region', { name: 'Фокус' })
    fireEvent.click(
      await within(region).findByRole('checkbox', { name: 'Позначити виконаною: Задача угоди' }),
    )
    const dialog = await screen.findByRole('dialog', { name: 'Запланувати наступну задачу' })
    const form = await within(dialog).findByRole('form', { name: 'Нова задача' })
    const owner = within(form).getByRole('combobox', { name: 'Відповідальний' })
    expect((owner as HTMLSelectElement).value).toBe(OTHER_USER_ID)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Пропустити' }))
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Запланувати наступну задачу' })).toBeNull(),
    )
    expect(tasks.calls.create).toEqual([])
  })
})

describe('карточка сделки: формат дат и денег по личным настройкам (тикет crm-pipedrive-look/05)', () => {
  // 15:13 по Киеву (UTC+2): момент записи ленты — в поясе проекта (тикет crm-pipedrive-look/48).
  const occurredAt = '2026-12-04T13:13:00.000Z'
  const card = () =>
    fakeDealCardApi({ deals: [sampleDeal({ amount: 10455, expectedCloseDate: '2026-12-04' })] })
  const timeline = () =>
    fakeTimelineApi([
      {
        kind: 'note',
        id: '00000000-0000-4000-9300-100000000051',
        occurredAt,
        actorId: USER_ID,
        actorName: 'Власник',
        note: { text: 'Нотатка про формат', truncated: false, updatedAt: occurredAt },
      },
    ])
  const when = () => document.querySelector(`time[datetime="${occurredAt}"]`)?.textContent

  it('dmy и 24h (по умолчанию): 10 455 €, 04.12.2026, 04.12.2026 15:13', async () => {
    await renderCard({ api: card(), timeline: timeline() })
    expect(screen.getByTestId('deal-amount').textContent).toBe('10\u00a0455\u00a0€')
    // Сводка и «Деталі»: срок закрытия — календарный день.
    expect(screen.getAllByText('04.12.2026').length).toBe(2)
    await waitFor(() => expect(when()).toBe('04.12.2026 15:13'))
  })

  it('us и 12h: €10,455, Dec 4, 2026, Dec 4, 2026, 3:13 PM', async () => {
    const preferences = fakePreferencesApi({ language: 'uk', dateFormat: 'us', timeFormat: '12h' })
    await renderCard({ api: card(), timeline: timeline(), preferences })
    await waitFor(() => expect(screen.getByTestId('deal-amount').textContent).toBe('€10,455'))
    expect(screen.getAllByText('Dec 4, 2026').length).toBe(2)
    await waitFor(() => expect(when()).toBe('Dec 4, 2026, 3:13\u00a0PM'))
  })
})

// Полоса этапов (тикет crm-pipedrive-look/34): «N дн. · Етап» на пройденных и текущем — по
// ответу `stage-entries`; будущие — только название, серым текстом без фона.
describe('карточка сделки: дни на этапах', () => {
  const stagesPath = () => screen.getByRole('list', { name: 'Етапи воронки' })
  const stageTexts = () =>
    within(stagesPath())
      .getAllByRole('button')
      .map((button) => button.textContent)

  it('дни на пройденном и текущем, на будущем — только название', async () => {
    await renderCard()
    await waitFor(() =>
      expect(stageTexts()).toEqual(['5 дн. · Новий лід', '3 дн. · Контакт', 'Рішення']),
    )
    expect(within(stagesPath()).getByRole('button', { current: 'step' }).textContent).toBe(
      '3 дн. · Контакт',
    )
  })

  it('этап, который сделка проходила, но он теперь впереди, — без дней', async () => {
    const api = fakeDealCardApi()
    api.stageDaysOf[DEAL_ID] = [
      { stageId: STAGES.lead, days: 1 },
      { stageId: STAGES.contact, days: 2 },
      { stageId: STAGES.decision, days: 4 },
    ]
    await renderCard({ api })
    await waitFor(() =>
      expect(stageTexts()).toEqual(['1 дн. · Новий лід', '2 дн. · Контакт', 'Рішення']),
    )
  })

  it('история только текущего этапа (сделка старше истории) — у пройденного только название', async () => {
    const api = fakeDealCardApi()
    api.stageDaysOf[DEAL_ID] = [{ stageId: STAGES.contact, days: 40 }]
    await renderCard({ api })
    await waitFor(() => expect(stageTexts()).toEqual(['Новий лід', '40 дн. · Контакт', 'Рішення']))
  })

  it('без истории — только названия, и у текущего тоже', async () => {
    const api = fakeDealCardApi()
    api.stageDaysOf = {}
    let answered = 0
    const stageDays = api.stageDays
    api.stageDays = async (...args) => {
      const days = await stageDays(...args)
      answered += 1
      return days
    }
    await renderCard({ api })
    await waitFor(() => expect(answered).toBeGreaterThan(0))
    // Ответ пришёл и отрисован: подождать ещё один круг событий.
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(stageTexts()).toEqual(['Новий лід', 'Контакт', 'Рішення'])
  })

  it('смена этапа перечитывает дни', async () => {
    const { api } = await renderCard()
    await waitFor(() => expect(stageTexts()[1]).toBe('3 дн. · Контакт'))
    api.stageDaysOf[DEAL_ID] = [
      { stageId: STAGES.lead, days: 5 },
      { stageId: STAGES.contact, days: 3 },
      { stageId: STAGES.decision, days: 0 },
    ]
    fireEvent.click(within(stagesPath()).getByRole('button', { name: 'Рішення' }))
    await waitFor(() =>
      expect(stageTexts()).toEqual(['5 дн. · Новий лід', '3 дн. · Контакт', '0 дн. · Рішення']),
    )
  })

  it('ru: «N дн. · Этап»; axe полосы — без нарушений', async () => {
    await renderCard({ language: 'ru' })
    const path = screen.getByRole('list', { name: 'Этапы воронки' })
    await waitFor(() =>
      expect(within(path).getByRole('button', { current: 'step' }).textContent).toBe(
        '3 дн. · Контакт',
      ),
    )
    expect(await axeViolations(path)).toEqual([])
  })

  // Стили — из файлов, как в проверке заголовков групп выше: happy-dom считает каскад.
  it('будущий этап — без фона, серым текстом; пройденный и текущий — зелёные', async () => {
    const style = document.createElement('style')
    style.textContent = ['../../../styles/tokens.css', './deal-card.css']
      .map((path) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8'))
      .join('\n')
    document.head.append(style)
    try {
      await renderCard()
      const [done, current, future] = within(stagesPath()).getAllByRole('button')
      if (!done || !current || !future) throw new Error('нет трёх этапов')
      const background = (node: Element) => getComputedStyle(node).backgroundColor
      expect(background(done)).toBe(background(current))
      expect(background(current)).not.toBe('')
      expect(['transparent', 'rgba(0, 0, 0, 0)']).toContain(background(future))
      // Цвет токена непустой — иначе сравнение ниже прошло бы впустую.
      const ink3 = getComputedStyle(document.documentElement).getPropertyValue('--ink-3').trim()
      expect(ink3).toMatch(/^#[0-9a-f]{6}$/i)
      expect(getComputedStyle(future).color).toBe(ink3)
      expect(getComputedStyle(current).color).not.toBe(ink3)
    } finally {
      style.remove()
    }
  })
})

// Шапка в одну строку и полоса этапов на всю ширину (тикет crm-pipedrive-look/53): владелец — меню
// у имени вместо отдельного выбора, длинное название обрезается, полное — в `title`.
describe('карточка сделки: шапка в одну строку и полоса этапов', () => {
  const headRow = () => {
    const row = screen.getByRole('heading', { level: 1 }).closest('.deal-card__row1')
    if (!(row instanceof HTMLElement)) throw new Error('нет первой строки шапки')
    return row
  }
  const head = () => {
    const header = screen.getByRole('heading', { level: 1 }).closest('header')
    if (!header) throw new Error('нет шапки')
    return header
  }
  const OLENA = {
    userId: OTHER_USER_ID,
    email: 'olena@example.test',
    name: 'Олена Коваль',
    roleId: 'manager',
    teamId: null,
    teamIds: [],
    acceptsNewDeals: true,
    disabled: false,
  }

  it('одна строка: название, владелец, «Виграно», «Програно», «⋯»; отдельного выбора владельца нет', async () => {
    await renderCard({ api: fakeDealCardApi({ role: 'admin' }) })
    const row = headRow()
    expect(within(row).getByRole('heading', { level: 1 }).textContent).toBe(TITLE)
    for (const name of [
      'Власник — змінити відповідального',
      'Виграно',
      'Програно',
      'Інші дії з угодою',
    ]) {
      expect(within(row).getByRole('button', { name })).toBeTruthy()
    }
    // Меню у имени: имя и подпись «Власник» — внутри кнопки, рядом выбора нет.
    const owner = within(row).getByRole('button', { name: 'Власник — змінити відповідального' })
    expect(owner.getAttribute('aria-haspopup')).toBe('menu')
    expect(owner.querySelector('.deal-card__owner-name')?.textContent).toBe('Власник')
    expect(screen.queryByRole('combobox', { name: /відповідальн/i })).toBeNull()
    expect(head().querySelector('select')).toBeNull()
  })

  it('смена владельца из меню у имени: другой участник, общая очередь; нынешний не выбирается', async () => {
    const api = fakeDealCardApi({ role: 'admin' })
    api.memberList = [OLENA]
    await renderCard({ api })
    fireEvent.click(screen.getByRole('button', { name: 'Власник — змінити відповідального' }))
    const menu = await screen.findByRole('menu', { name: 'Власник — змінити відповідального' })
    const items = within(menu).getAllByRole('menuitem')
    // Сначала вошедший пользователь, затем участники, в конце — общая очередь.
    expect(items.map((item) => item.textContent)).toEqual([
      'Власник',
      'Олена Коваль',
      'Загальна черга',
    ])
    expect(items.map((item) => item.getAttribute('aria-disabled'))).toEqual(['true', null, null])

    fireEvent.click(within(menu).getByRole('menuitem', { name: 'Олена Коваль' }))
    await waitFor(() => expect(api.deals[0]?.ownerId).toBe(OTHER_USER_ID))
    const next = await screen.findByRole('button', {
      name: 'Олена Коваль — змінити відповідального',
    })
    expect(next.querySelector('.deal-card__avatar')?.textContent).toBe('ОК')

    fireEvent.click(next)
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Загальна черга' }))
    await waitFor(() => expect(api.deals[0]?.ownerId).toBeNull())
    expect(
      await screen.findByRole('button', { name: 'Загальна черга — змінити відповідального' }),
    ).toBeTruthy()
  })

  it('без права передачи — имя и подпись без меню', async () => {
    // Чужая сделка: свою менеджер передаёт и без «передачи сделок» (deal-owner.test.tsx).
    const api = fakeDealCardApi({
      role: 'manager',
      deals: [sampleDeal({ ownerId: OTHER_USER_ID })],
    })
    api.ownerNames = { [OTHER_USER_ID]: 'Олена Коваль' }
    await renderCard({ api })
    const row = headRow()
    await waitFor(() =>
      expect(row.querySelector('.deal-card__owner-name')?.textContent).toBe('Олена Коваль'),
    )
    expect(row.querySelector('.deal-card__owner [aria-haspopup="menu"]')).toBeNull()
  })

  it('длинное название — полное в title', async () => {
    const api = fakeDealCardApi()
    const long = `${'Дуже довга назва угоди '.repeat(8)}— курс`
    const deal = api.deals[0]
    if (!deal) throw new Error('нет сделки')
    deal.title = long
    await renderCard({ api })
    const heading = screen.getByRole('heading', { level: 1 })
    expect(heading.textContent).toBe(long)
    expect(heading.getAttribute('title')).toBe(long)
  })

  it('каждому этапу полосы — полное название в title', async () => {
    await renderCard()
    const path = screen.getByRole('list', { name: 'Етапи воронки' })
    await waitFor(() =>
      expect(within(path).getByRole('button', { current: 'step' }).textContent).toBe(
        '3 дн. · Контакт',
      ),
    )
    expect(
      within(path)
        .getAllByRole('button')
        .map((button) => button.getAttribute('title')),
    ).toEqual(['Новий лід', 'Контакт', 'Рішення'])
  })

  it('axe шапки без нарушений, и с открытым меню владельца', async () => {
    await renderCard({ api: fakeDealCardApi({ role: 'admin' }) })
    expect(await axeViolations(head())).toEqual([])
    fireEvent.click(screen.getByRole('button', { name: 'Власник — змінити відповідального' }))
    await screen.findByRole('menu')
    expect(await axeViolations(head())).toEqual([])
  })

  it('ru: меню владельца — «… — передать право собственности»; axe без нарушений', async () => {
    await renderCard({ api: fakeDealCardApi({ role: 'admin' }), language: 'ru' })
    expect(
      within(head()).getByRole('button', { name: 'Власник — передать право собственности' }),
    ).toBeTruthy()
    expect(await axeViolations(head())).toEqual([])
  })

  // Стили — из файлов, как в проверках выше: happy-dom считает каскад, но не раскладку, поэтому
  // проверяются правила, от которых раскладка зависит.
  it('стили: строка без переноса, название с многоточием 26 px, аватар 32×32, этапы 30 px на всю ширину', async () => {
    const style = document.createElement('style')
    style.textContent = [
      '../../../styles/tokens.css',
      '../../../styles/base.css',
      '../../../ui/ui.css',
      './deal-card.css',
      '../../../layout/app-layout.css',
    ]
      .map((path) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8'))
      .join('\n')
    document.head.append(style)
    try {
      await renderCard({ api: fakeDealCardApi({ role: 'admin' }) })
      const css = (node: Element | null | undefined) => {
        if (!node) throw new Error('нет элемента')
        return getComputedStyle(node)
      }
      const row = headRow()
      expect([css(row).flexWrap, css(row).alignItems]).toEqual(['nowrap', 'center'])

      const heading = screen.getByRole('heading', { level: 1 })
      // Правило каркаса `.app-layout__main h1` до заголовка дотягивается — проверка не пустая.
      expect(heading.closest('.app-layout__main')).not.toBeNull()
      const title = css(heading)
      expect([title.fontSize, title.whiteSpace, title.textOverflow, title.overflow]).toEqual([
        '26px',
        'nowrap',
        'ellipsis',
        'hidden',
      ])
      expect(css(row.querySelector('.deal-card__title-wrap')).minWidth).toMatch(/^0(px)?$/)
      expect(css(row.querySelector('.deal-card__head-actions')).flexWrap).toBe('nowrap')

      const avatar = css(row.querySelector('.deal-card__avatar'))
      expect([avatar.width, avatar.height, avatar.borderRadius, avatar.flexShrink]).toEqual([
        '32px',
        '32px',
        '50%',
        '0',
      ])
      expect(css(row.querySelector('.deal-card__owner-name')).whiteSpace).toBe('nowrap')

      const path = screen.getByRole('list', { name: 'Етапи воронки' })
      for (const item of path.querySelectorAll('.deal-card__path-item')) {
        expect([css(item).flexGrow, css(item).flexShrink]).toEqual(['1', '1'])
      }
      expect(css(within(path).getAllByRole('button')[0]).height).toBe('30px')

      const crumbs = screen.getByRole('button', { name: 'Воронка ALPI → Контакт' })
      const accent = getComputedStyle(document.documentElement)
        .getPropertyValue('--accent-text')
        .trim()
      expect(accent).toMatch(/^#[0-9a-f]{6}$/i)
      expect(css(crumbs).color).toBe(accent)
      expect(css(crumbs.parentElement).fontSize).toBe('13px')
    } finally {
      style.remove()
    }
  })
})

// Левая колонка (тикет crm-pipedrive-look/54): одна сетка «подпись — значение» во всех блоках —
// подпись около 110 px серым справа с переносом, как в Pipedrive; строка нового товара в одну
// линию; «Тільки заповнені» — в заголовке блока; один стиль пустых значений и заголовков.
describe('левая колонка сделки: одна сетка «подпись — значение»', () => {
  afterEach(() => window.sessionStorage.clear())

  const DEAL_GROUP = fieldGroup({ nameUk: 'Анкета', entity: 'deal' })
  const CONTACT_GROUP = fieldGroup({ nameUk: 'Профіль', entity: 'contact' })

  /** Своё поле сделки (заполнено), важное пустое (в «Заповніть») и своё поле контакта. */
  function columnFields(api: FakeDealCardApi): FakeCustomFieldsApi {
    return fakeCustomFieldsApi({
      groups: [DEAL_GROUP, CONTACT_GROUP],
      record: (entity, id) =>
        entity === 'deal'
          ? api.deals.find((item) => item.id === id)
          : api.contacts.find((item) => item.id === id),
      fields: [
        fieldDef({ groupId: DEAL_GROUP.id, code: 'source', nameUk: 'Джерело заявки' }),
        fieldDef({
          groupId: DEAL_GROUP.id,
          code: 'budget',
          nameUk: 'Бюджет',
          position: 2,
          isImportant: true,
        }),
        fieldDef({ groupId: CONTACT_GROUP.id, entity: 'contact', code: 'hobby', nameUk: 'Хобі' }),
      ],
    })
  }

  function cardApi(): FakeDealCardApi {
    const api = fakeDealCardApi({ deals: [sampleDeal({ custom: { source: 'Instagram' } })] })
    const contact = api.contacts.find((item) => item.id === CONTACT_ID)
    if (contact) contact.custom = {}
    return api
  }

  /** CSS колонки — из файлов, как в проверках выше: happy-dom считает каскад, но не раскладку. */
  function columnStyles(): () => void {
    const style = document.createElement('style')
    style.textContent = [
      '../../../styles/tokens.css',
      '../../../styles/base.css',
      '../../../ui/ui.css',
      '../../../layout/app-layout.css',
      './deal-card.css',
      '../../../components/custom-fields/custom-fields.css',
      '../../../components/record-fields/record-fields.css',
      '../../../components/contact-form/record-card.css',
      '../../../components/deal-products/deal-products.css',
      '../../../components/participants/participants.css',
    ]
      .map((path) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8'))
      .join('\n')
    document.head.append(style)
    return () => style.remove()
  }

  /** Блок колонки по заголовку (не группа «Контакт» внутри «Заповніть»). */
  async function block(title: string) {
    const summary = await waitFor(() => {
      const found = [...document.querySelectorAll('.deal-card__block-head')].find(
        (head) => head.firstElementChild?.textContent === title,
      )
      if (!found) throw new Error(`нет блока «${title}»`)
      return found
    })
    const details = summary.closest('details')
    if (!(details instanceof HTMLElement)) throw new Error(`нет блока «${title}»`)
    return details
  }

  const side = () => screen.getByRole('complementary', { name: 'Поля угоди' })

  it('все строки «подпись — значение» — одна сетка: подпись 110 px справа, значение по baseline', async () => {
    window.sessionStorage.setItem(FILLED_ONLY_KEY, 'false')
    const remove = columnStyles()
    try {
      const api = cardApi()
      await renderCard({ api, fields: columnFields(api) })
      // Загружены все блоки: «Заповніть», «Підсумок», «Деталі» со своей группой, «Контакт».
      await within(await block('Контакт')).findByText('Хобі')
      await within(await block('Деталі')).findByText('Instagram')
      await within(await block('Заповніть')).findByText('Бюджет')

      const rows = [...side().querySelectorAll('dt')]
        .map((dt) => dt.parentElement)
        .filter((row): row is HTMLElement => row instanceof HTMLElement)
        // Регистрации — своя карточка со своей сеткой (registrations.css, вне тикета).
        .filter((row) => row.closest('[class^="registrations"]') === null)
      const kinds = new Set(rows.map((row) => row.classList[0]))
      expect([...kinds].sort()).toEqual([
        'custom-field',
        'deal-card__fill-row',
        'deal-card__row',
        'record-card__row',
      ])
      for (const row of rows) {
        const label = row.querySelector('dt')
        if (!label) throw new Error('строка без подписи')
        const grid = getComputedStyle(row)
        const text = getComputedStyle(label)
        expect(
          [
            grid.display,
            grid.gridTemplateColumns,
            grid.columnGap,
            grid.alignItems,
            grid.minHeight,
            grid.paddingLeft,
            text.textAlign,
            text.fontSize,
          ],
          `${row.className}: ${label.textContent}`,
        ).toEqual([
          'grid',
          '110px minmax(0, 1fr)',
          '12px',
          'baseline',
          '36px',
          '8px',
          'right',
          '12px',
        ])
      }

      // Нижняя строка карточки канбана — тоже `.deal-card__row` (components/deal-card): сетка
      // колонки сделки на неё не ложится.
      const kanban = document.createElement('article')
      kanban.className = 'deal-card'
      kanban.innerHTML = '<div class="deal-card__row"><span>Власник</span></div>'
      document.body.append(kanban)
      try {
        const row = getComputedStyle(kanban.firstElementChild as Element)
        expect(row.display).not.toBe('grid')
        expect(row.minHeight).not.toBe('36px')
        expect(['', '0px']).toContain(row.paddingLeft)
      } finally {
        kanban.remove()
      }
    } finally {
      remove()
    }
  })

  it('«Тільки заповнені» — в заголовке «Деталей» и «Контакту», у «Контакту» рядом с «⋯»', async () => {
    const api = cardApi()
    await renderCard({ api, fields: columnFields(api) })
    await within(await block('Деталі')).findByRole('region', { name: 'Анкета' })
    await within(await block('Контакт')).findByRole('link', { name: 'Ірина Мельник' })
    for (const title of ['Деталі', 'Контакт']) {
      const details = await block(title)
      const toggles = within(details).getAllByRole('button', { name: 'Тільки заповнені' })
      expect(toggles).toHaveLength(1)
      const actions = toggles[0]?.parentElement
      expect(actions?.className).toBe('deal-card__block-actions')
      expect(actions?.parentElement).toBe(details)
      expect(actions?.previousElementSibling?.className).toBe('deal-card__block-head')
    }
    const contact = await block('Контакт')
    const toggle = within(contact).getByRole('button', { name: 'Тільки заповнені' })
    expect(
      within(contact)
        .getByRole('button', { name: 'Дії з контактом' })
        .closest('.deal-card__block-actions'),
    ).toBe(toggle.parentElement)
    // Переключатель в заголовке управляет своими полями контакта: пустое «Хобі» появляется.
    expect(toggle.getAttribute('aria-pressed')).toBe('true')
    expect(within(contact).queryByText('Хобі')).toBeNull()
    fireEvent.click(toggle)
    expect(await within(contact).findByText('Хобі')).toBeTruthy()
  })

  it('строка нового товара: подсказка «Ціна» под всей строкой, «Додати товар» — в конце строки', async () => {
    const remove = columnStyles()
    try {
      await renderCard()
      const form = await screen.findByRole('form', { name: 'Новий рядок товару' })
      const row = form.querySelector('.deal-products__new-row')
      if (!(row instanceof HTMLElement)) throw new Error('нет строки полей')
      const price = within(form).getByLabelText('Ціна')
      const hint = document.getElementById(price.getAttribute('aria-describedby') ?? '')
      expect(hint?.textContent).toBe('Порожньо — ціна з каталогу.')
      expect(form.contains(hint)).toBe(true)
      expect(row.contains(hint)).toBe(false)
      expect(row.querySelector('.ui-field__hint')).toBeNull()
      expect(row.lastElementChild?.textContent).toBe('Додати товар')
      // Поля по верху строки и одной высоты 36 px; кнопка — по низу, на линии полей.
      expect(getComputedStyle(row).alignItems).toBe('start')
      for (const control of [within(form).getByLabelText('Товар'), price]) {
        expect(getComputedStyle(control).minHeight).toBe('36px')
      }
      const button = within(row).getByRole('button', { name: 'Додати товар' })
      expect(getComputedStyle(button).minHeight).toBe('36px')
      expect(getComputedStyle(row.lastElementChild as Element).alignSelf).toBe('end')
    } finally {
      remove()
    }
  })

  it('пустые значения — 14 px серым; «+ Учасник» — по левому краю текста, без отступа', async () => {
    const remove = columnStyles()
    try {
      const api = fakeDealCardApi({
        deals: [sampleDeal({ participants: [], products: [], productsTotal: 0 })],
      })
      await renderCard({ api })
      const ink3 = getComputedStyle(document.documentElement).getPropertyValue('--ink-3').trim()
      expect(ink3).toMatch(/^#[0-9a-f]{6}$/i)
      const empties = [
        await within(side()).findByText('Учасників немає.'),
        within(side()).getByText('Товарів немає.'),
        within(side()).getByText('Платежі з’являться разом із розділом платежів.'),
        // «Не вказано» в «Підсумку»: дата закрытия не задана.
        within(await block('Підсумок')).getByText('Не вказано'),
      ]
      for (const empty of empties) {
        const font = getComputedStyle(empty)
        expect([font.fontSize, font.color], empty.textContent ?? '').toEqual(['14px', ink3])
      }
      const add = getComputedStyle(within(side()).getByRole('button', { name: '+ Учасник' }))
      expect([add.alignSelf, add.paddingLeft, add.paddingRight]).toEqual([
        'flex-start',
        '0px',
        '0px',
      ])
    } finally {
      remove()
    }
  })

  // Сенсорный экран: styles/base.css даёт кнопкам 44 px (`@media (pointer: coarse)`), happy-dom
  // считает этот запрос по navigator.maxTouchPoints. Кнопка значения в строке сетки остаётся целью
  // 44 px, а отрицательные поля сводят её высоту в раскладке к строке текста 21 px.
  it('сенсорный экран: кнопки значений в сетке — цель 44 px, в раскладке строка текста; ссылка с карандашом — одной строкой', async () => {
    window.sessionStorage.setItem(FILLED_ONLY_KEY, 'false')
    Object.defineProperty(window.navigator, 'maxTouchPoints', { value: 5, configurable: true })
    const remove = columnStyles()
    try {
      const api = cardApi()
      const fields = columnFields(api)
      fields.fieldList.push(
        fieldDef({
          groupId: DEAL_GROUP.id,
          code: 'site',
          nameUk: 'Сайт',
          type: 'url',
          position: 3,
        }),
      )
      const deal = api.deals[0]
      if (deal) deal.custom = { ...deal.custom, site: 'https://example.test/duzhe-dovga-storinka' }
      await renderCard({ api, fields })
      expect(window.matchMedia('(pointer: coarse)').matches).toBe(true)
      await within(await block('Контакт')).findByText('Хобі')
      await within(await block('Деталі')).findByRole('link', { name: /example\.test/ })

      // happy-dom отдаёт calc() как есть: `calc((21px - 44px) / 2)` считается здесь.
      const px = (value: string) => {
        const plain = value.match(/^(-?[\d.]+)px$/)
        if (plain) return Number(plain[1])
        const half = value.match(/^calc\(\((-?[\d.]+)px - (-?[\d.]+)px\) \/ 2\)$/)
        if (half) return (Number(half[1]) - Number(half[2])) / 2
        throw new Error(`не px: ${value}`)
      }
      const buttons = [
        ...side().querySelectorAll<HTMLElement>(
          '.deal-card__value, .deal-card__fill-edit, .record-field__value, .record-field__edit, .custom-field__value, .custom-field__edit, .deal-card__row .deal-summary-labels__toggle',
        ),
      ]
      expect(new Set(buttons.map((button) => button.classList[0]))).toEqual(
        new Set([
          'deal-card__value',
          'deal-card__fill-edit',
          'record-field__value',
          'record-field__edit',
          'custom-field__value',
          'custom-field__edit',
          'deal-summary-labels__toggle',
        ]),
      )
      for (const button of buttons) {
        const style = getComputedStyle(button)
        const name = `${button.className}: ${button.getAttribute('aria-label')}`
        expect(style.minHeight, name).toBe('44px')
        // Высота в раскладке — строка текста значения (21 px), а не 44 px.
        expect(px(style.minHeight) + px(style.marginTop) + px(style.marginBottom), name).toBe(21)
      }

      // Ссылка с карандашом — одной строкой: длинная обрезается многоточием, полный текст — в title.
      for (const linked of side().querySelectorAll(
        '.record-field__linked, .custom-field__linked',
      )) {
        expect(getComputedStyle(linked).flexWrap, linked.className).toBe('nowrap')
      }
      const email = within(await block('Контакт')).getByRole('link', {
        name: 'iryna@example.test',
      })
      expect(email.getAttribute('title')).toBe('iryna@example.test')
      const site = within(await block('Деталі')).getByRole('link', { name: /example\.test/ })
      for (const link of [email, site]) {
        const style = getComputedStyle(link)
        expect([style.whiteSpace, style.textOverflow, style.overflow]).toEqual([
          'nowrap',
          'ellipsis',
          'hidden',
        ])
      }
    } finally {
      remove()
      Reflect.deleteProperty(window.navigator, 'maxTouchPoints')
    }
  })

  it('заголовки блоков — 16 px semibold', async () => {
    const remove = columnStyles()
    try {
      await renderCard()
      const head = await block('Підсумок')
      const font = getComputedStyle(head.querySelector('.deal-card__block-head') as Element)
      expect([font.fontSize, font.fontWeight]).toEqual(['16px', '600'])
      expect(font.fontFamily).toContain('Fixel Text')
    } finally {
      remove()
    }
  })

  it('axe: колонка с переключателями в заголовках и строкой нового товара — без нарушений', async () => {
    window.sessionStorage.setItem(FILLED_ONLY_KEY, 'false')
    const api = cardApi()
    await renderCard({ api, fields: columnFields(api) })
    await within(await block('Контакт')).findByRole('region', { name: 'Профіль' })
    await screen.findByRole('form', { name: 'Новий рядок товару' })
    expect(await axeViolations(side())).toEqual([])
  })
})

// Общий контейнер страницы записи (тикет crm-pipedrive-look/55): шапка — карточка со скруглением
// карточек правой колонки; одна верхняя линия у колонок; левая колонка — от левого края шапки,
// карточки правой — до её правого края; на 390 px обе части во всю ширину шапки. Стили — из
// файлов: happy-dom считает каскад, но не раскладку, поэтому проверяются поля и скругления.
describe('карточка сделки: общий контейнер шапки и колонок', () => {
  let style: HTMLStyleElement | null = null
  afterEach(() => {
    style?.remove()
    style = null
  })

  function injectStyles() {
    style = document.createElement('style')
    style.textContent = [
      '../../../styles/tokens.css',
      '../../../styles/base.css',
      '../../../ui/ui.css',
      '../../../layout/app-layout.css',
      '../../../components/timeline/timeline.css',
      './deal-card.css',
    ]
      .map((path) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8'))
      .join('\n')
    document.head.append(style)
  }

  /** Шапка, обе колонки, первая карточка правой и панель ввода — их вычисленные стили. */
  async function parts() {
    const header = screen.getByRole('heading', { level: 1 }).closest('header')
    const side = screen.getByRole('complementary', { name: 'Поля угоди' })
    const main = side.nextElementSibling
    const composer = await screen.findByRole('region', { name: 'Додати до історії' })
    const first = main?.firstElementChild
    if (!header?.parentElement || !main || !first) throw new Error('нет шапки или колонки')
    return {
      card: getComputedStyle(header.parentElement),
      head: getComputedStyle(header),
      side: getComputedStyle(side),
      main: getComputedStyle(main),
      first: getComputedStyle(first),
      composer: getComputedStyle(composer),
    }
  }

  it('1440 px: радиус шапки — как у карточек, один правый край и одна верхняя линия', async () => {
    injectStyles()
    setViewportWidth(1440)
    await renderCard()
    const { card, head, side, main, first, composer } = await parts()
    expect([head.borderTopLeftRadius, head.borderTopWidth, head.borderTopStyle]).toEqual([
      composer.borderTopLeftRadius,
      composer.borderTopWidth,
      composer.borderTopStyle,
    ])
    expect(head.borderTopLeftRadius).toBe('14px')
    expect(card.getPropertyValue('gap')).toBe('16px')
    // Одна верхняя линия: обе колонки начинаются на одном расстоянии от верха тела.
    expect(side.paddingTop).toBe(main.paddingTop)
    // Один правый край: у правой колонки нет поля справа и своего предела ширины карточек.
    expect(main.paddingRight).toBe('0px')
    expect(['', 'none']).toContain(first.maxWidth)
    // Левая колонка — от левого края шапки.
    expect(side.paddingLeft).toBe('0px')
  })

  it('390 px: левая и правая части во всю ширину шапки', async () => {
    injectStyles()
    setViewportWidth(390)
    await renderCard()
    const { side, main } = await parts()
    expect([side.paddingLeft, side.paddingRight, main.paddingLeft, main.paddingRight]).toEqual([
      '0px',
      '0px',
      '0px',
      '0px',
    ])
  })

  it('боковая панель канбана: контейнер отступает от краёв панели', () => {
    injectStyles()
    const body = document.createElement('div')
    body.className = 'deal-panel__body'
    body.innerHTML = '<article class="deal-card"></article>'
    document.body.append(body)
    try {
      const card = getComputedStyle(body.firstElementChild as Element)
      expect([card.paddingTop, card.paddingRight, card.paddingLeft]).toEqual([
        '16px',
        '16px',
        '16px',
      ])
    } finally {
      body.remove()
    }
  })
})

describe('даты сделки (тикет crm-deals/28)', () => {
  /** Проект — в киевском поясе: 12:30 — это 10:30 UTC. */
  const typeDate = async (label: string, value: string) => {
    fireEvent.click(await screen.findByRole('button', { name: `Змінити: ${label}` }))
    const form = await screen.findByRole('form', { name: label })
    fireEvent.change(within(form).getByLabelText(label), { target: { value } })
    fireEvent.click(within(form).getByRole('button', { name: 'Зберегти' }))
    return form
  }

  it('у открытой правится дата создания, дат выигрыша и проигрыша нет; пустую не сохранить', async () => {
    const api = fakeDealCardApi()
    await renderCard({ api })
    const form = await typeDate('Створена', '')
    expect(within(form).getByRole('alert').textContent).toBe(
      'Цю дату можна змінити, але не прибрати.',
    )
    fireEvent.click(within(form).getByRole('button', { name: 'Скасувати' }))
    expect(screen.queryByRole('button', { name: 'Змінити: Дата виграшу' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Змінити: Дата програшу' })).toBeNull()

    await typeDate('Створена', '2026-10-20T12:30')
    await waitFor(() => expect(api.deals[0]?.createdAt).toBe('2026-10-20T09:30:00.000Z'))
    expect((await screen.findByRole('button', { name: 'Змінити: Створена' })).textContent).toBe(
      '20.10.2026 12:30',
    )
  })

  it.each([
    ['won', 'wonAt', 'Дата виграшу', 'Дата програшу'],
    ['lost', 'lostAt', 'Дата програшу', 'Дата виграшу'],
  ] as const)('%s: правится своя дата, второй нет', async (status, field, label, other) => {
    const api = fakeDealCardApi({
      deals: [sampleDeal({ status, [field]: '2026-11-05T10:00:00.000Z' })],
    })
    await renderCard({ api })
    await typeDate(label, '2026-11-02T12:30')
    await waitFor(() => expect(api.deals[0]?.[field]).toBe('2026-11-02T10:30:00.000Z'))
    expect(screen.queryByRole('button', { name: `Змінити: ${other}` })).toBeNull()
  })

  // Тикет crm-build/35: день продажи — проекта, один у всех; дата создания — часами смотрящего.
  it('у человека с личным поясом выигрыш — часами проекта с подписью, создание — своими', async () => {
    const zoneKey = `alpi.time-zone.${USER_ID}`
    window.localStorage.setItem(zoneKey, 'America/New_York')
    try {
      const api = fakeDealCardApi({
        deals: [
          sampleDeal({
            status: 'won',
            wonAt: '2026-11-05T23:30:00.000Z',
            createdAt: '2026-11-01T23:30:00.000Z',
          }),
        ],
      })
      await renderCard({ api })
      const value = (label: string) => screen.findByRole('button', { name: `Змінити: ${label}` })
      expect((await value('Дата виграшу')).textContent).toBe('06.11.2026 01:30 GMT+2')
      expect((await value('Створена')).textContent).toBe('01.11.2026 18:30')
      await typeDate('Дата виграшу', '2026-11-04T12:30')
      await waitFor(() => expect(api.deals[0]?.wonAt).toBe('2026-11-04T10:30:00.000Z'))
      await typeDate('Створена', '2026-11-02T12:30')
      await waitFor(() => expect(api.deals[0]?.createdAt).toBe('2026-11-02T17:30:00.000Z'))
    } finally {
      window.localStorage.removeItem(zoneKey)
    }
  })

  it('без права менять сделку даты — текстом', async () => {
    const api = fakeDealCardApi()
    api.me = accessOf('manager')
    api.me.permissions.actions.deals = ['view']
    await renderCard({ api })
    await screen.findByText('Створена')
    expect(screen.queryByRole('button', { name: 'Змінити: Створена' })).toBeNull()
  })

  it('«Виграно з датою…» — окно с датой; отказ API виден в нём, введённое остаётся', async () => {
    const api = fakeDealCardApi()
    await renderCard({ api })
    const open = async () => {
      fireEvent.click(await screen.findByRole('button', { name: 'Інші дії з угодою' }))
      fireEvent.click(await screen.findByRole('menuitem', { name: 'Виграно з датою…' }))
      return screen.findByRole('dialog', { name: 'Позначити як виграну' })
    }
    const dialog = await open()
    const win = vi.spyOn(api, 'win')
    win.mockRejectedValueOnce(new DealCardApiError(422, 'DEAL_DATE_IN_FUTURE'))
    const input = within(dialog).getByLabelText<HTMLInputElement>('Дата виграшу')
    fireEvent.change(input, { target: { value: '2026-11-02T12:30' } })
    const submit = within(dialog).getByRole('button', { name: 'Позначити як виграну' })
    fireEvent.click(submit)
    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      'Дата ще не настала. Вкажіть сьогоднішню або минулу.',
    )
    expect(input.value).toBe('2026-11-02T12:30')
    fireEvent.click(submit)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(api.deals[0]).toMatchObject({ status: 'won', wonAt: '2026-11-02T10:30:00.000Z' })
    // Выигранную второй раз не выигрывают: пункта больше нет.
    fireEvent.click(await screen.findByRole('button', { name: 'Інші дії з угодою' }))
    expect(screen.queryByRole('menuitem', { name: 'Виграно з датою…' })).toBeNull()
  })
})
