import {
  type FieldDefinitionSummary,
  fullPermissions,
  type PipelineRequiredFields,
  type PipelineSummary,
  type RolePermissions,
  type SystemFieldRule,
} from '@alpi/shared'
import { focusManager, QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query'
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterProvider,
} from '@tanstack/react-router'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { I18nextProvider } from 'react-i18next'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { fakeContactsApi } from '../../../components/contact-form/fake-contacts-api.ts'
import { fieldDef, fieldGroup } from '../../../components/custom-fields/fake-custom-fields-api.ts'
import { typePart, typeWhole } from '../../../components/date-input/type-date.ts'
import {
  DealLabelsApiError,
  DealLabelsApiProvider,
} from '../../../components/deal-labels/deal-labels-api.tsx'
import { fakeDealLabelsApi } from '../../../components/deal-labels/fake-deal-labels-api.ts'
import { ContactsApiProvider } from '../../../components/organization-form/contacts-api-context.tsx'
import { CurrentProjectProvider } from '../../../components/project-switcher/current-project.tsx'
import { PROJECT_ALPI } from '../../../components/project-switcher/fake-projects-api.ts'
import { FAKE_TASK_IDS, fakeTasksApi } from '../../../components/task-form/fake-tasks-api.ts'
import { TasksApiProvider } from '../../../components/task-form/tasks-api-context.tsx'
import { createI18n } from '../../../i18n/index.ts'
import { InZones } from '../../../test/in-zones.tsx'
import { computerDay } from '../../../test/project-clock.ts'
import {
  allowedBulkActions,
  BULK_ACTIONS,
  type BulkActionCode,
  BulkDialog,
} from './bulk-dialog.tsx'
import type { BulkSources } from './bulk-forms.tsx'
import {
  type FakeListsApi,
  fakeDealRow,
  fakeListsApi,
  LIST_COLLEAGUE,
  LIST_ME,
  LIST_PIPELINE,
  LIST_STAGE_CALL,
  LIST_STAGE_NEW,
} from './fake-lists-api.ts'
import { ListsApiError } from './lists-api.ts'
import { type SelectedPipelines, selectedPipelines } from './selected-pipelines.ts'

// Окно массовых действий (тикет crm-deals/29): форма каждого действия и параметры, с которыми она
// запускает операцию, отказ в запуске, повтор после обрыва, итог с ошибками. Данные вымышленные.

const PROJECT = PROJECT_ALPI.id
const RETENTION = '00000000-0000-4000-9400-000000000101'
const RETENTION_NEW = '00000000-0000-4000-9400-000000000111'
const RETENTION_DEAL = '00000000-0000-4000-9400-000000000112'
const LABEL = '00000000-0000-4000-9400-000000000201'
const FIRM = '00000000-0000-4000-9400-000000000301'

const PIPELINES: PipelineSummary[] = [
  {
    id: LIST_PIPELINE,
    code: 'alpi',
    name: 'ALPI',
    position: 1,
    isUpsell: false,
    archivedAt: null,
    stages: [
      { id: LIST_STAGE_NEW, pipelineId: LIST_PIPELINE, name: 'Новий лід', position: 1 },
      { id: LIST_STAGE_CALL, pipelineId: LIST_PIPELINE, name: 'Дзвінок', position: 2 },
    ],
  },
  {
    id: RETENTION,
    code: 'retention',
    name: 'Супровід',
    position: 2,
    isUpsell: false,
    archivedAt: null,
    stages: [
      { id: RETENTION_NEW, pipelineId: RETENTION, name: 'Початок', position: 1 },
      { id: RETENTION_DEAL, pipelineId: RETENTION, name: 'Договір', position: 2 },
    ],
  },
]

const group = fieldGroup()
const locked = fieldGroup({ nameUk: 'Бухгалтерія', position: 2 })
const FIELDS: FieldDefinitionSummary[] = [
  fieldDef({ groupId: group.id, code: 'note', nameUk: 'Примітка' }),
  fieldDef({
    groupId: group.id,
    code: 'budget',
    nameUk: 'Бюджет',
    type: 'number',
    required: { mode: 'stages', stages: [{ pipelineId: RETENTION, stageId: RETENTION_DEAL }] },
  }),
  fieldDef({
    groupId: locked.id,
    code: 'contract',
    nameUk: 'Договір №',
    required: { mode: 'stages', stages: [{ pipelineId: RETENTION, stageId: RETENTION_DEAL }] },
  }),
]

const permissions = (): RolePermissions => {
  const all = fullPermissions()
  return { ...all, fieldGroups: { ...all.fieldGroups, [locked.id]: 'read' } }
}

type Directory = 'fields' | 'lostReasons' | 'labels'

interface Options {
  api?: FakeListsApi
  language?: 'uk' | 'ru'
  reasonRequired?: boolean
  /** Справочник, первое чтение которого не удалось. */
  broken?: Directory
  permissions?: RolePermissions
  /** Личный пояс; без него — часы компьютера. */
  personal?: string
  /** Воронки выбранных сделок; без них — по самим сделкам. */
  selected?: SelectedPipelines
}

/** Справочник экрана: прочитан заранее, а `broken` — со второго раза. */
function useDirectory<T>(name: Directory, value: T, broken: Directory | undefined) {
  const [reads] = useState({ count: 0 })
  return useQuery({
    queryKey: [name],
    queryFn: async () => {
      reads.count += 1
      if (reads.count === 1) throw new Error('нет ответа')
      return value
    },
    ...(broken === name ? {} : { initialData: value, enabled: false }),
  })
}

function Dialog({ api, ids, options }: { api: FakeListsApi; ids: string[]; options: Options }) {
  const sources: BulkSources = {
    projectId: PROJECT,
    userId: LIST_ME.id,
    permissions: options.permissions ?? permissions(),
    requiredFields: api.requiredFields,
    selected:
      options.selected ??
      selectedPipelines({
        api,
        projectId: PROJECT,
        pipelines: PIPELINES,
        rows: api.rows.deals,
        selection: { ids },
      }),
    pipelines: PIPELINES,
    owners: [LIST_ME, LIST_COLLEAGUE],
    lostReasons: useDirectory('lostReasons', [], options.broken),
    lostReasonRequired: async () => options.reasonRequired ?? false,
    fields: useDirectory('fields', FIELDS, options.broken),
  }
  return (
    <BulkDialog
      api={api}
      projectId={PROJECT}
      selection={{ ids }}
      total={String(ids.length)}
      actions={BULK_ACTIONS}
      sources={sources}
      onClose={() => {}}
      onFinished={() => {}}
    />
  )
}

async function open(action: BulkActionCode, options: Options = {}) {
  const deals = [fakeDealRow({ title: 'Альфа' }), fakeDealRow({ title: 'Бета' })]
  const api = options.api ?? fakeListsApi({ deals })
  const ids = api.rows.deals.map((deal) => deal.id)
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const rootRoute = createRootRoute({
    component: () => (
      <CurrentProjectProvider projects={[PROJECT_ALPI]} code="alpi" queryClient={queryClient}>
        {options.personal === undefined ? (
          <Dialog api={api} ids={ids} options={options} />
        ) : (
          <InZones personal={options.personal}>
            <Dialog api={api} ids={ids} options={options} />
          </InZones>
        )}
      </CurrentProjectProvider>
    ),
  })
  const labelsApi = fakeDealLabelsApi({
    labels: [{ id: LABEL, name: 'Гаряча', color: 'red', position: 1 }],
  })
  const contactsApi = fakeContactsApi()
  contactsApi.organizations = contactsApi.organizations
    .slice(0, 1)
    .map((firm) => ({ ...firm, id: FIRM, name: 'ТОВ «Вигадана школа»' }))
  if (options.broken === 'labels') labelsApi.failNext = new DealLabelsApiError(500, '')
  const router = createRouter({
    routeTree: rootRoute,
    history: createMemoryHistory({ initialEntries: ['/'] }),
  })
  render(
    <I18nextProvider i18n={createI18n(options.language ?? 'uk')}>
      <QueryClientProvider client={queryClient}>
        <DealLabelsApiProvider api={labelsApi}>
          <TasksApiProvider api={fakeTasksApi()}>
            <ContactsApiProvider api={contactsApi}>
              <RouterProvider router={router} />
            </ContactsApiProvider>
          </TasksApiProvider>
        </DealLabelsApiProvider>
      </QueryClientProvider>
    </I18nextProvider>,
  )
  const dialog = await screen.findByRole('dialog')
  const [select] = within(dialog).getAllByRole('combobox')
  if (!select) throw new Error('нет выбора действия')
  fireEvent.change(select, { target: { value: action } })
  return { api, ids, dialog: within(dialog) }
}

type Opened = Awaited<ReturnType<typeof open>>

const enter = (field: HTMLElement, value: string) => fireEvent.change(field, { target: { value } })
const startButton = ({ dialog }: Opened) =>
  dialog.findByRole('button', { name: 'Запустити' }) as Promise<HTMLButtonElement>
const run = async (opened: Opened) => {
  const button = await startButton(opened)
  await waitFor(() => expect(button.disabled).toBe(false))
  fireEvent.click(button)
}
const sent = ({ api }: Opened) =>
  api.calls.filter((call) => call.method === 'startBulk').map((call) => call.value)

/** Операция ушла один раз с этими параметрами. */
async function expectSent(opened: Opened, action: BulkActionCode, params?: object) {
  await waitFor(() => expect(sent(opened)).toHaveLength(1))
  expect(sent(opened)).toEqual([
    { action, selection: { ids: opened.ids }, ...(params ? { params } : {}) },
  ])
}

afterEach(cleanup)

describe('массовое действие: данные и запуск', () => {
  it('до запуска видно, сколько сделок выбрано', async () => {
    const { dialog } = await open('deals.win')
    expect(dialog.getByText('Записів: 2')).toBeTruthy()
  })

  it('вернуть в открытые — без данных', async () => {
    const opened = await open('deals.reopen')
    await run(opened)
    await expectSent(opened, 'deals.reopen')
  })

  it('выиграть: нетронутая дата — «сейчас», введённая уходит моментом', async () => {
    const now = await open('deals.win')
    await run(now)
    await expectSent(now, 'deals.win', {})
    cleanup()
    const dated = await open('deals.win')
    enter(dated.dialog.getByLabelText('Дата виграшу'), '2026-11-03T12:30')
    await run(dated)
    await expectSent(dated, 'deals.win', { wonAt: expect.stringMatching(/^2026-11-03T.*Z$/) })
  })

  it('проиграть: причина необязательна, комментарий уходит', async () => {
    const opened = await open('deals.lose')
    enter(opened.dialog.getByLabelText("Коментар (необов'язково)"), 'Не на часі')
    await run(opened)
    await expectSent(opened, 'deals.lose', { lostComment: 'Не на часі' })
  })

  it('проиграть, когда проект требует причину: без неё кнопка недоступна', async () => {
    const opened = await open('deals.lose', { reasonRequired: true })
    const reason = await opened.dialog.findByRole('combobox', { name: 'Причина програшу' })
    expect((await startButton(opened)).disabled).toBe(true)
    enter(reason, 'Переїзд')
    fireEvent.mouseDown(await opened.dialog.findByRole('option', { name: 'Інша причина: Переїзд' }))
    await run(opened)
    await expectSent(opened, 'deals.lose', { lostReasonText: 'Переїзд' })
  })

  it.each(['deals.label_add', 'deals.label_remove'] as const)(
    '%s: метка из справочника',
    async (action) => {
      const opened = await open(action)
      expect((await startButton(opened)).disabled).toBe(true)
      await opened.dialog.findByRole('option', { name: 'Гаряча' })
      enter(opened.dialog.getByLabelText('Мітка'), LABEL)
      await run(opened)
      await expectSent(opened, action, { labelId: LABEL })
    },
  )

  it('своё поле: значение проверяется; поле группы «только чтение» не предлагается', async () => {
    const opened = await open('deals.field')
    const field = opened.dialog.getByLabelText('Поле')
    expect(within(field).queryByRole('option', { name: 'Договір №' })).toBeNull()
    enter(field, 'budget')
    await run(opened)
    expect(opened.dialog.getByRole('alert').textContent).toBe(
      'Введіть значення або позначте «Очистити поле».',
    )
    const input = opened.dialog.getByRole('textbox', { name: 'Бюджет' })
    enter(input, 'багато')
    await run(opened)
    expect(opened.dialog.getByRole('alert')).toBeTruthy()
    expect(sent(opened)).toEqual([])
    enter(input, '1500')
    await run(opened)
    await expectSent(opened, 'deals.field', { custom: { budget: 1500 } })
  })

  it('очистить поле — null', async () => {
    const opened = await open('deals.field')
    enter(opened.dialog.getByLabelText('Поле'), 'note')
    fireEvent.click(opened.dialog.getByRole('checkbox', { name: 'Очистити поле' }))
    await run(opened)
    await expectSent(opened, 'deals.field', { custom: { note: null } })
  })

  it('сумма с валютой: запятая годится, не число — ошибка у поля', async () => {
    const opened = await open('deals.amount')
    enter(opened.dialog.getByLabelText('Сума'), '-5')
    await run(opened)
    expect(opened.dialog.getByRole('alert').textContent).toContain("невід'ємне число")
    enter(opened.dialog.getByLabelText('Сума'), '1200,50')
    enter(opened.dialog.getByLabelText('Валюта'), 'USD')
    await run(opened)
    await expectSent(opened, 'deals.amount', { amount: 1200.5, currency: 'USD' })
  })

  it('ожидаемая дата закрытия: дата и «убрать дату»', async () => {
    const dated = await open('deals.close_date')
    expect((await startButton(dated)).disabled).toBe(true)
    enter(dated.dialog.getByLabelText('Очікувана дата закриття'), '2027-02-01')
    await run(dated)
    await expectSent(dated, 'deals.close_date', { expectedCloseDate: '2027-02-01' })
    cleanup()
    const cleared = await open('deals.close_date')
    fireEvent.click(cleared.dialog.getByRole('checkbox', { name: 'Прибрати дату' }))
    await run(cleared)
    await expectSent(cleared, 'deals.close_date', { expectedCloseDate: null })
  })

  it('задача каждой сделке: по умолчанию — первый тип, сегодня, ответственный сделки', async () => {
    const opened = await open('deals.task')
    await opened.dialog.findByLabelText('Тема')
    await run(opened)
    await waitFor(() => expect(sent(opened)).toHaveLength(1))
    expect(sent(opened)[0]).toMatchObject({
      params: { typeId: expect.any(String), startDate: computerDay(), endDate: computerDay() },
    })
    const [first] = sent(opened) as { params: object }[]
    expect(Object.keys(first?.params ?? {}).sort()).toEqual(['endDate', 'startDate', 'typeId'])
  })

  it('задача с темой, временем, заметкой и ответственным; конец — через полчаса', async () => {
    const opened = await open('deals.task')
    enter(await opened.dialog.findByLabelText('Тема'), 'Передзвонити')
    enter(opened.dialog.getByLabelText('Дата початку'), '2027-01-15')
    enter(opened.dialog.getByLabelText('Час початку'), '23:45')
    enter(opened.dialog.getByLabelText('Нотатка'), 'Нагадати про договір')
    enter(opened.dialog.getByLabelText('Відповідальний'), FAKE_TASK_IDS.olena)
    await run(opened)
    await expectSent(opened, 'deals.task', {
      typeId: expect.any(String),
      subject: 'Передзвонити',
      startDate: '2027-01-15',
      startTime: '23:45',
      endDate: '2027-01-16',
      endTime: '00:15',
      note: 'Нагадати про договір',
      ownerId: FAKE_TASK_IDS.olena,
    })
  })
})

// Тикет crm-build/35: проект — в Киеве, человек — в Нью-Йорке.
describe('массовое действие человека с личным поясом', () => {
  it('время задачи — его часами, уходит часами проекта', async () => {
    const opened = await open('deals.task', { personal: 'America/New_York' })
    enter(await opened.dialog.findByLabelText('Дата початку'), '2027-01-15')
    enter(opened.dialog.getByLabelText('Час початку'), '18:00')
    await run(opened)
    await waitFor(() => expect(sent(opened)).toHaveLength(1))
    expect(sent(opened)[0]).toMatchObject({
      params: {
        startDate: '2027-01-16',
        startTime: '01:00',
        endDate: '2027-01-16',
        endTime: '01:30',
      },
    })
  })

  it('чей пояс — по введённой дате: зимой в Киеве и Йоханнесбурге одно время, летом — нет', async () => {
    const opened = await open('deals.task', { personal: 'Africa/Johannesburg' })
    const date = await opened.dialog.findByLabelText('Дата початку')
    const hint = () => opened.dialog.queryByText(/^Ваш часовий пояс/)?.textContent
    typeWhole(date, '2027-01-15')
    expect(hint()).toBeUndefined()
    typeWhole(date, '2027-07-15')
    expect(hint()).toBe('Ваш часовий пояс: Africa/Johannesburg (GMT+2)')
    // Дату переписывают — окно на месте.
    typePart(date)
    typeWhole(date, '20277-07-15')
    typeWhole(date, '2027-07-16')
    expect(hint()).toBe('Ваш часовий пояс: Africa/Johannesburg (GMT+2)')
  })

  it('дата выигрыша — часами проекта', async () => {
    const opened = await open('deals.win', { personal: 'America/New_York' })
    enter(opened.dialog.getByLabelText('Дата виграшу'), '2026-11-03T12:30')
    await run(opened)
    await expectSent(opened, 'deals.win', { wonAt: '2026-11-03T10:30:00.000Z' })
  })
})

describe('перенос в другую воронку', () => {
  it('обязательные поля этапа — в форме: пустое не мешает запуску, заполненное уходит', async () => {
    const opened = await open('deals.move')
    expect((await startButton(opened)).disabled).toBe(true)
    enter(opened.dialog.getByLabelText('Воронка'), RETENTION)
    // На первом этапе полей не требуется.
    expect(opened.dialog.queryByRole('group', { name: 'Обов’язкові поля етапу' })).toBeNull()
    enter(opened.dialog.getByLabelText('Етап'), RETENTION_DEAL)
    const required = within(opened.dialog.getByRole('group', { name: 'Обов’язкові поля етапу' }))
    // Поле группы «только чтение» — строкой, без ввода.
    expect(required.getAllByRole('textbox')).toHaveLength(1)
    expect(required.getByText(/Договір №/)).toBeTruthy()
    enter(required.getByRole('textbox', { name: 'Бюджет' }), '700')
    await run(opened)
    await expectSent(opened, 'deals.move', {
      pipelineId: RETENTION,
      stageId: RETENTION_DEAL,
      custom: { budget: 700 },
    })
  })

  it('поля оставили пустыми — перенос уходит без них', async () => {
    const opened = await open('deals.move')
    enter(opened.dialog.getByLabelText('Воронка'), RETENTION)
    enter(opened.dialog.getByLabelText('Етап'), RETENTION_DEAL)
    await run(opened)
    await expectSent(opened, 'deals.move', { pipelineId: RETENTION, stageId: RETENTION_DEAL })
  })

  // Тикет crm-fields/12: системные поля этапа, метки и поля записей сделки.
  const GROUP = { name: 'Обов’язкові поля етапу' }
  const custom = {
    fieldId: '00000000-0000-4000-9400-000000000401',
    entity: 'contact',
    code: 'club',
    nameUk: 'Клуб',
    nameRu: null,
    stageId: RETENTION_NEW,
  } as const
  const rule = (field: SystemFieldRule['field'], stageId: string | null = RETENTION_NEW) => ({
    field,
    stageId,
  })

  async function openMove(required: Partial<PipelineRequiredFields>, options: Options = {}) {
    const api = fakeListsApi({ deals: [fakeDealRow({ title: 'Альфа' })] })
    api.requiredByPipeline[RETENTION] = { rules: [], custom: [], hiddenStages: [], ...required }
    const opened = await open('deals.move', { ...options, api })
    enter(opened.dialog.getByLabelText('Воронка'), RETENTION)
    return { ...opened, group: within(await opened.dialog.findByRole('group', GROUP)) }
  }

  it('сумма с валютой, дата, организация, ответственный и метки — одним значением на все', async () => {
    const opened = await openMove({
      rules: [
        rule('amount'),
        rule('expectedCloseDate'),
        rule('organizationId'),
        rule('ownerId'),
        rule('labels'),
      ],
    })
    const { group } = opened
    expect(group.getByText(/Угодам із товарами суму не запишемо/)).toBeTruthy()
    enter(group.getByLabelText('Сума'), '700,5')
    enter(group.getByLabelText('Валюта'), 'UAH')
    typeWhole(group.getByLabelText('Очікувана дата закриття'), '2027-01-15')
    enter(group.getByRole('combobox', { name: 'Організація' }), 'Вигадана')
    fireEvent.mouseDown(await opened.dialog.findByRole('option', { name: /Вигадана школа/ }))
    enter(group.getByLabelText('Відповідальний'), LIST_COLLEAGUE.id)
    fireEvent.click(await group.findByRole('button', { name: /^Мітки/ }))
    fireEvent.click(group.getByRole('checkbox', { name: 'Гаряча' }))
    await run(opened)
    await expectSent(opened, 'deals.move', {
      pipelineId: RETENTION,
      stageId: RETENTION_NEW,
      fill: {
        amount: 700.5,
        currency: 'UAH',
        expectedCloseDate: '2027-01-15',
        organizationId: FIRM,
        ownerId: LIST_COLLEAGUE.id,
        labels: [LABEL],
      },
    })
  })

  it('можно не заполнять; неверная сумма и невыбранная организация — ошибка, запуска нет', async () => {
    const opened = await openMove({ rules: [rule('amount'), rule('organizationId')] })
    const { group } = opened
    enter(group.getByLabelText('Сума'), 'сто')
    await run(opened)
    expect(await group.findByRole('alert')).toBeTruthy()
    expect(sent(opened)).toEqual([])
    enter(group.getByRole('combobox', { name: 'Організація' }), 'Вигад')
    await run(opened)
    expect(await group.findByText('Виберіть зі списку.')).toBeTruthy()
    expect(sent(opened)).toEqual([])
    enter(group.getByLabelText('Сума'), '')
    enter(group.getByRole('combobox', { name: 'Організація' }), '')
    await run(opened)
    await expectSent(opened, 'deals.move', { pipelineId: RETENTION, stageId: RETENTION_NEW })
  })

  it('у каждой сделки своё — названо, без ввода; закрытое для роли — числом', async () => {
    const { group } = await openMove({
      rules: [
        rule('primaryContactId'),
        rule('participants'),
        rule('products'),
        rule('contactPhone'),
      ],
      custom: [custom],
      hiddenStages: [RETENTION_NEW, RETENTION_DEAL, null],
    })
    expect(
      group.getByText(/Контакт, Учасники, Товари, Телефон контакту, Клуб \(контакт\)/).textContent,
    ).toContain('залишаться на місці')
    // Требование второго этапа и «при выигрыше» на первом этапе не считаются.
    expect(group.getByText(/Обов’язкове ще 1 поле, недоступне вашій ролі/)).toBeTruthy()
    expect(group.queryAllByRole('textbox')).toEqual([])
  })

  it('только требования выбранного этапа; «при виграші» не спрашивает', async () => {
    const opened = await openMove({
      rules: [rule('amount'), rule('labels', RETENTION_DEAL), rule('ownerId', null)],
    })
    expect(opened.group.queryByText('Мітки')).toBeNull()
    enter(opened.dialog.getByLabelText('Етап'), RETENTION_DEAL)
    expect(await opened.dialog.findByText('Мітки')).toBeTruthy()
    expect(opened.dialog.queryByLabelText('Відповідальний')).toBeNull()
  })

  it('без «передачи сделок» ответственный — только сам; без права на организации она среди «своих»', async () => {
    const all = permissions()
    const { group } = await openMove(
      { rules: [rule('organizationId'), rule('ownerId')] },
      {
        permissions: {
          ...all,
          standalone: all.standalone.filter((item) => item !== 'transfer_deals'),
          actions: { ...all.actions, organizations: [] },
        },
      },
    )
    const options = within(group.getByLabelText('Відповідальний')).getAllByRole('option')
    expect(options.map((option) => (option as HTMLOptionElement).value)).toEqual(['', LIST_ME.id])
    // Суммы этап не требует — о товарах говорить не о чем.
    expect(group.queryByText(/Угодам із товарами/)).toBeNull()
    expect(group.queryByRole('combobox', { name: 'Організація' })).toBeNull()
    expect(group.getByText(/У кожної угоди своє: Організація\./)).toBeTruthy()
  })

  it('правила не прочитаны — сообщение и «повторить», перенос можно запустить', async () => {
    const api = fakeListsApi({ deals: [fakeDealRow({ title: 'Альфа' })] })
    let broken = true
    api.requiredFields = async () => {
      if (broken) throw new ListsApiError(500, '')
      return { rules: [rule('amount')], custom: [], hiddenStages: [] }
    }
    const opened = await open('deals.move', { api })
    enter(opened.dialog.getByLabelText('Воронка'), RETENTION)
    expect((await opened.dialog.findByRole('alert')).textContent).toContain(
      'Не вдалося дізнатися обов’язкові поля',
    )
    expect((await startButton(opened)).disabled).toBe(false)
    broken = false
    fireEvent.click(opened.dialog.getByRole('button', { name: 'Спробувати ще раз' }))
    expect(await opened.dialog.findByLabelText('Сума')).toBeTruthy()
  })
})

// Тикет crm-deals/35: те же поля — у смены этапа и у выигрыша.
describe('смена этапа и выигрыш: обязательные поля', () => {
  const STAGE_GROUP = 'Обов’язкові поля етапу'
  const WIN_GROUP = 'Обов’язкові поля для виграшу'
  const STAGE_FIELD = 'Новий етап (у межах воронки угоди)'
  const rules = (...list: [SystemFieldRule['field'], string | null][]): PipelineRequiredFields => ({
    rules: list.map(([field, stageId]) => ({ field, stageId })),
    custom: [],
    hiddenStages: [],
  })
  const retentionDeal = () =>
    fakeDealRow({ title: 'Гама', pipelineId: RETENTION, stageId: RETENTION_NEW })

  it('смена этапа: поля выбранного этапа в форме, введённое уходит вместе с этапом', async () => {
    const api = fakeListsApi({ deals: [retentionDeal()] })
    api.requiredByPipeline[RETENTION] = rules(['ownerId', RETENTION_DEAL], ['labels', null])
    const opened = await open('deals.stage', { api })
    expect((await startButton(opened)).disabled).toBe(true)
    enter(opened.dialog.getByLabelText(STAGE_FIELD), RETENTION_NEW)
    await waitFor(async () => expect((await startButton(opened)).disabled).toBe(false))
    expect(opened.dialog.queryByRole('group', { name: STAGE_GROUP })).toBeNull()
    enter(opened.dialog.getByLabelText(STAGE_FIELD), RETENTION_DEAL)
    const group = within(await opened.dialog.findByRole('group', { name: STAGE_GROUP }))
    // «При виграші» смена этапа не спрашивает.
    expect(group.queryByText('Мітки')).toBeNull()
    enter(group.getByLabelText('Відповідальний'), LIST_COLLEAGUE.id)
    enter(group.getByRole('textbox', { name: 'Бюджет' }), '700')
    await run(opened)
    await expectSent(opened, 'deals.stage', {
      stageId: RETENTION_DEAL,
      custom: { budget: 700 },
      fill: { ownerId: LIST_COLLEAGUE.id },
    })
  })

  it('смена этапа: ничего не ввели — уходит один этап; неверное значение запуска не даёт', async () => {
    const opened = await open('deals.stage')
    enter(opened.dialog.getByLabelText(STAGE_FIELD), RETENTION_DEAL)
    const budget = await opened.dialog.findByRole('textbox', { name: 'Бюджет' })
    enter(budget, 'багато')
    await run(opened)
    expect(await opened.dialog.findByRole('alert')).toBeTruthy()
    expect(sent(opened)).toEqual([])
    enter(budget, '')
    await run(opened)
    await expectSent(opened, 'deals.stage', { stageId: RETENTION_DEAL })
  })

  it('выигрыш: поля воронок выбранных сделок вместе, каждое один раз, с любого этапа', async () => {
    const api = fakeListsApi({ deals: [fakeDealRow({ title: 'Альфа' }), retentionDeal()] })
    api.requiredByPipeline[LIST_PIPELINE] = rules(['ownerId', null], ['amount', LIST_STAGE_CALL])
    api.requiredByPipeline[RETENTION] = rules(['ownerId', RETENTION_NEW], ['labels', null])
    const opened = await open('deals.win', { api })
    const group = within(await opened.dialog.findByRole('group', { name: WIN_GROUP }))
    expect(group.getByText(/лише порожні поля, яких вимагає її воронка/)).toBeTruthy()
    expect(group.getByText('Мітки')).toBeTruthy()
    expect(group.getAllByLabelText('Відповідальний')).toHaveLength(1)
    enter(group.getByLabelText('Відповідальний'), LIST_ME.id)
    enter(group.getByLabelText('Сума'), '700')
    enter(group.getByLabelText('Валюта'), 'UAH')
    enter(group.getByRole('textbox', { name: 'Бюджет' }), '9')
    await run(opened)
    await expectSent(opened, 'deals.win', {
      custom: { budget: 9 },
      fill: { ownerId: LIST_ME.id, amount: 700, currency: 'UAH' },
    })
  })

  it('выигрыш: воронка, сделок которой нет среди выбранных, ничего не спрашивает', async () => {
    const api = fakeListsApi({ deals: [fakeDealRow({ title: 'Альфа' })] })
    api.requiredByPipeline[RETENTION] = rules(['ownerId', null])
    const opened = await open('deals.win', { api })
    await run(opened)
    expect(opened.dialog.queryByRole('group', { name: WIN_GROUP })).toBeNull()
    await expectSent(opened, 'deals.win', {})
  })

  it('выигрыш: воронки ещё считаются — запускать рано', async () => {
    let answer = (_: PipelineSummary[]) => {}
    const read = () =>
      new Promise<PipelineSummary[]>((resolve) => {
        answer = resolve
      })
    const opened = await open('deals.win', { selected: { key: 'x', read } })
    expect(await opened.dialog.findByRole('progressbar')).toBeTruthy()
    expect((await startButton(opened)).disabled).toBe(true)
    answer([])
    await run(opened)
    await expectSent(opened, 'deals.win', {})
  })

  it('выигрыш: воронки не прочитаны — сообщение, повтор и запуск', async () => {
    const read = vi.fn(async () => PIPELINES.slice(1))
    read.mockRejectedValueOnce(new ListsApiError(500, ''))
    const opened = await open('deals.win', { selected: { key: 'x', read } })
    expect((await opened.dialog.findByRole('alert')).textContent).toContain(
      'Не вдалося дізнатися обов’язкові поля',
    )
    expect((await startButton(opened)).disabled).toBe(false)
    fireEvent.click(opened.dialog.getByRole('button', { name: 'Спробувати ще раз' }))
    expect(await opened.dialog.findByRole('textbox', { name: 'Бюджет' })).toBeTruthy()
    expect(opened.dialog.queryByRole('alert')).toBeNull()
  })

  it('выигрыш: в окно браузера вернулись — воронки заново не считаются', async () => {
    const read = vi.fn(async () => PIPELINES.slice(1))
    const opened = await open('deals.win', { selected: { key: 'x', read } })
    expect(await opened.dialog.findByRole('textbox', { name: 'Бюджет' })).toBeTruthy()
    await act(async () => {
      focusManager.setFocused(false)
      focusManager.setFocused(true)
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    focusManager.setFocused(undefined)
    expect(read).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['deals.stage', [[STAGE_FIELD, RETENTION_DEAL]]],
    [
      'deals.move',
      [
        ['Воронка', RETENTION],
        ['Етап', RETENTION_DEAL],
      ],
    ],
  ] as const)('%s: свои поля не прочитаны — сообщение, повтор и запуск', async (action, place) => {
    const opened = await open(action, { broken: 'fields' })
    for (const [label, value] of place) enter(opened.dialog.getByLabelText(label), value)
    expect((await opened.dialog.findByRole('alert')).textContent).toContain(
      'Не вдалося дізнатися обов’язкові поля',
    )
    expect((await startButton(opened)).disabled).toBe(false)
    fireEvent.click(opened.dialog.getByRole('button', { name: 'Спробувати ще раз' }))
    expect(await opened.dialog.findByRole('textbox', { name: 'Бюджет' })).toBeTruthy()
    expect(opened.dialog.queryByRole('alert')).toBeNull()
  })
})

describe('справочник формы не прочитан', () => {
  it.each([
    ['deals.field', 'fields', 'Поле'],
    ['deals.lose', 'lostReasons', "Коментар (необов'язково)"],
    ['deals.label_add', 'labels', 'Мітка'],
  ] as const)('%s: ошибка и «повторить», после него — форма', async (action, broken, field) => {
    const { dialog } = await open(action, { broken })
    expect((await dialog.findByRole('alert')).textContent).toBe(
      'Не вдалося завантажити дані для цієї дії.',
    )
    expect(dialog.queryByRole('progressbar')).toBeNull()
    fireEvent.click(dialog.getByRole('button', { name: 'Спробувати ще раз' }))
    expect(await dialog.findByLabelText(field)).toBeTruthy()
    expect(dialog.queryByRole('alert')).toBeNull()
  })
})

describe('массовое действие: отказ, повтор и итог', () => {
  it('сервер отказал до запуска — причина в окне, введённое на месте', async () => {
    const opened = await open('deals.label_add')
    await opened.dialog.findByRole('option', { name: 'Гаряча' })
    enter(opened.dialog.getByLabelText('Мітка'), LABEL)
    opened.api.failNext = new ListsApiError(400, 'INVALID_PARAMS', { code: 'LABEL_NOT_FOUND' })
    await run(opened)
    expect((await opened.dialog.findByRole('alert')).textContent).toBe(
      'Дію не запущено: мітки вже немає.',
    )
    expect((opened.dialog.getByLabelText('Мітка') as HTMLSelectElement).value).toBe(LABEL)
  })

  it('ответ потерялся: второе нажатие показывает ту же операцию, второй нет', async () => {
    const opened = await open('deals.reopen')
    opened.api.idempotency.loseNext = true
    await run(opened)
    await opened.dialog.findByRole('alert')
    await run(opened)
    expect(await opened.dialog.findByRole('progressbar')).toBeTruthy()
    expect(sent(opened)).toHaveLength(1)
    expect(new Set(opened.api.idempotency.keys).size).toBe(1)
  })

  it('ответ потерялся, данные поменяли: показана первая операция, вторая не запущена', async () => {
    const opened = await open('deals.reopen')
    opened.api.idempotency.loseNext = true
    await run(opened)
    await opened.dialog.findByRole('alert')
    const [action] = opened.dialog.getAllByRole('combobox')
    enter(action as HTMLElement, 'deals.unarchive')
    await run(opened)
    expect(
      await opened.dialog.findByText(/^Цю дію вже запустило попереднє натискання/),
    ).toBeTruthy()
    await expectSent(opened, 'deals.reopen')
  })

  it.each([
    [500, 'сбой сервера — ход спрашивают дальше', true],
    [404, 'операцию больше не видно — перестают', false],
  ])('чтение хода ответило %i: %s', async (status, _, goesOn) => {
    const api = fakeListsApi({ deals: [fakeDealRow()] })
    const { bulkJob } = api
    let reads = 0
    api.bulkJob = async (...args) => {
      reads += 1
      if (reads === 1) throw new ListsApiError(status, '')
      return bulkJob(...args)
    }
    const opened = await open('deals.reopen', { api })
    await run(opened)
    await waitFor(() => expect(reads).toBe(1))
    // Следующий вопрос был бы через секунду.
    await new Promise((resolve) => setTimeout(resolve, 2500))
    expect(reads).toBe(goesOn ? 2 : 1)
    expect(opened.dialog.queryByText('Готово: оброблено 1, з помилкою 0.') !== null).toBe(goesOn)
  })

  it('итог с ошибками: у каждой записи — название и причина; чужая и незнакомый код — без кодов', async () => {
    const api = fakeListsApi({ deals: [fakeDealRow(), fakeDealRow(), fakeDealRow()] })
    const poll = api.bulkJob
    api.bulkJob = async (...args) => ({
      ...(await poll(...args)),
      failed: 3,
      errors: (
        [
          ['Альфа', 'STAGE_REQUIREMENTS_MISSING'],
          [null, 'OUT_OF_SCOPE'],
          ['Гама', 'SOMETHING_NEW'],
        ] as const
      ).map(([title, code], position) => ({
        ...{ position, title, code, message: null },
        recordId: api.rows.deals[position]?.id ?? '',
      })),
    })
    const opened = await open('deals.reopen', { api })
    await run(opened)
    expect(await opened.dialog.findByText('Готово: оброблено 3, з помилкою 3.')).toBeTruthy()
    const errors = within(opened.dialog.getByRole('region', { name: /Записи з помилкою/ }))
    expect(errors.getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      'Альфа — не заповнені обов’язкові поля етапу',
      'запис, недоступний вам — поза вашим охопленням',
      'Гама — збій',
    ])
    expect(errors.getByRole('link', { name: 'Альфа' }).getAttribute('href')).toBe(
      `/p/alpi/deals/${opened.ids[0]}`,
    )
  })

  it.each(['uk', 'ru'] as const)('подписи всех действий есть (%s)', async (language) => {
    const { dialog } = await open('deals.archive', { language })
    const [select] = dialog.getAllByRole('combobox')
    const names = within(select as HTMLElement)
      .getAllByRole('option')
      .map((option) => option.textContent ?? '')
    expect(names).toHaveLength(BULK_ACTIONS.length)
    expect(names.filter((name) => name === '' || name.includes('deals.'))).toEqual([])
  })
})

describe('какие действия предлагаются роли', () => {
  const lacking = (resource: 'tasks' | 'deals', action: 'create' | 'edit') => {
    const all = fullPermissions()
    const actions = all.actions[resource].filter((item) => item !== action)
    return allowedBulkActions({ ...all, actions: { ...all.actions, [resource]: actions } })
  }

  it('без права создавать задачи нет «Створити задачу», остальные есть', () => {
    expect(lacking('tasks', 'create')).toEqual(
      BULK_ACTIONS.filter((action) => action !== 'deals.task'),
    )
  })

  it('без права менять сделки остаются задача и корзина', () => {
    expect(lacking('deals', 'edit')).toEqual(['deals.task', 'deals.trash'])
  })

  it('без «массовых операций» нет ничего', () => {
    expect(allowedBulkActions({ ...fullPermissions(), standalone: [] })).toEqual([])
  })
})
