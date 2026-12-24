import { parseFilter } from '@alpi/shared'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { I18nextProvider } from 'react-i18next'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { axeViolations } from '../../components/filter-menu/axe.ts'
import { objectOf } from '../../components/filter-menu/condition-row.tsx'
import {
  type FakeFilterMenuApi,
  fakeFilter,
  fakeFilterMenuApi,
} from '../../components/filter-menu/fake-filter-menu-api.ts'
import {
  type FakeTasksApi,
  fakeTask,
  fakeTasksApi,
  FAKE_TASK_IDS as ids,
} from '../../components/task-form/fake-tasks-api.ts'
import { type Task, TasksApiError } from '../../components/task-form/tasks-api.ts'
import { TasksApiProvider } from '../../components/task-form/tasks-api-context.tsx'
import { fakePreferencesApi } from '../../format/fake-preferences-api.ts'
import { FormatProvider } from '../../format/format-provider.tsx'
import type { PreferencesApi } from '../../format/preferences-api.ts'
import { createI18n, type Language } from '../../i18n/index.ts'
import { type FakeHistoryApi, fakeHistoryApi } from '../settings/history/fake-history-api.ts'
import { HistoryApiProvider } from '../settings/history/history-api.tsx'
import { type FakeTasksScreenApi, fakeTasksScreenApi } from './fake-tasks-screen-api.ts'
import { TASK_BULK_ACTIONS, type TaskBulkAction } from './tasks-bulk.tsx'
import { TasksPage } from './tasks-page.tsx'
import { screenQueryParams, type TasksScreenQuery } from './tasks-screen-api.ts'
import type { TasksSearch } from './tasks-selection.ts'
import { expectedToolbarRows, toolbarShape } from './tasks-toolbar-shape.ts'

// Экран «Задачі» (тикет crm-tasks/09): быстрые фильтры, фильтр по типу, меню «Фільтр» в режиме
// задач (тикет crm-filters/18: «Власники», команды, сохранённые фильтры задач, редактор),
// колонки (скрытая остаётся скрытой после перезагрузки), сортировка, «виконано» одной задачи,
// окно задачи, массовые действия (тикет crm-tasks/17). «Сегодня» подставного клиента — пятница
// 2026-12-04; неделя — с понедельника 2026-11-30. Имена и темы — выдуманные.

// 13 колонок по умолчанию (тикет crm-pipedrive-look/36) — почти вдвое больше ячеек: под нагрузкой
// (несколько прогонов на машине) сценарии меню «Фільтр» выходили за 5 с по умолчанию.
vi.setConfig({ testTimeout: 15_000 })

const PROJECT = 'project-1'
const TODAY = '2026-12-04'

/** Команда «Північ»: в ней — Олена. */
const TEAM = { id: '00000000-0000-4000-9700-0000000000c1', name: 'Північ' }
const CALLBACK = '00000000-0000-4000-9400-000000000004'
const PIPELINE = '00000000-0000-4000-9400-000000000101'
const STAGE_NEW = '00000000-0000-4000-9400-000000000111'
const STAGE_TRIAL = '00000000-0000-4000-9400-000000000112'

/** Колонки по умолчанию — 13, в порядке Pipedrive (тикет crm-pipedrive-look/36). */
const PIPEDRIVE_HEADERS = [
  'Виконано',
  'Тема',
  'Тип',
  'Угода',
  'Результат',
  'Контакт',
  'Email контакту',
  'Телефон контакту',
  'Організація',
  'Дата',
  'Тривалість',
  'Відповідальний',
  'Час виконання',
]

let tasks: FakeTasksApi
let menuApi: FakeFilterMenuApi
let screenApi: FakeTasksScreenApi

function add(subject: string, fields: Partial<Task> = {}): Task {
  const task = fakeTask({ subject, ...fields })
  tasks.tasks.push(task)
  return task
}

/** `preferences` — личные настройки формата; без них — dmy и 24h. */
function renderPage({
  preferences,
  language = 'uk',
  history = fakeHistoryApi(),
  ...props
}: {
  search?: TasksSearch
  onSearchChange?: (search: TasksSearch) => void
  preferences?: PreferencesApi
  language?: Language
  history?: FakeHistoryApi
} = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <I18nextProvider i18n={createI18n(language)}>
      <QueryClientProvider client={queryClient}>
        <FormatProvider api={preferences} userId={ids.me} projectId={PROJECT}>
          <TasksApiProvider api={tasks}>
            <HistoryApiProvider api={history}>
              <TasksPage
                api={screenApi}
                projectId={PROJECT}
                projectCode="ALPI"
                userId={ids.me}
                {...props}
              />
            </HistoryApiProvider>
          </TasksApiProvider>
        </FormatProvider>
      </QueryClientProvider>
    </I18nextProvider>,
  )
}

/** Темы строк таблицы задач по порядку. */
async function shownSubjects(): Promise<string[]> {
  const table = await screen.findByRole('table', { name: 'Задачі' })
  await waitFor(() => expect(within(table).queryByText('Завантаження…')).toBeNull())
  return within(table)
    .getAllByRole('row')
    .slice(1)
    .map((row) => row.getAttribute('data-subject') ?? '')
    .filter(Boolean)
}

async function expectSubjects(expected: string[]) {
  await waitFor(async () => expect((await shownSubjects()).sort()).toEqual([...expected].sort()))
}

const quick = (name: string) =>
  within(screen.getByRole('group', { name: 'Швидкі фільтри' })).getByRole('button', { name })

/** Чип ряда «Типи задач» (тикет crm-pipedrive-look/35): «Усі» или тип по названию. */
const typeChip = (name: string) =>
  within(screen.getByRole('group', { name: 'Типи задач' })).getByRole('button', { name })

/** Выбрать пункт меню «Фільтр» на вкладке `tab`. */
async function choose(tab: 'Обране' | 'Власники' | 'Фільтри', name: string) {
  await userEvent.click(await screen.findByRole('button', { name: /^Фільтр: / }))
  const popup = await screen.findByRole('dialog', { name: 'Фільтр' })
  await userEvent.click(within(popup).getByRole('tab', { name: tab }))
  await userEvent.click(await within(popup).findByRole('menuitemradio', { name }))
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Фільтр' })).toBeNull())
}

beforeEach(() => {
  window.localStorage.clear()
  tasks = fakeTasksApi()
  tasks.taskTypes.push({
    id: CALLBACK,
    name: 'Передзвонити',
    icon: 'call',
    position: 4,
    archivedAt: null,
  })
  menuApi = fakeFilterMenuApi([], { users: tasks.taskOwners, teams: [TEAM] })
  screenApi = fakeTasksScreenApi(tasks, TODAY, {
    me: ids.me,
    teams: { [TEAM.id]: [ids.olena] },
    menu: menuApi,
    dealStages: { [ids.deal]: STAGE_TRIAL },
    contacts: { [ids.contact]: { phone: '+380670000001', email: 'olha@example.com' } },
    pipelines: [
      {
        id: PIPELINE,
        code: 'alpi',
        name: 'ALPI',
        position: 1,
        isUpsell: false,
        archivedAt: null,
        stages: [
          { id: STAGE_NEW, pipelineId: PIPELINE, name: 'Новий лід', position: 1 },
          { id: STAGE_TRIAL, pipelineId: PIPELINE, name: 'Пробний урок', position: 2 },
        ],
      },
    ],
  })
  add('Вчорашній дзвінок', { startDate: '2026-12-03', endDate: '2026-12-03' })
  add('Сьогоднішній дзвінок', { startDate: TODAY, endDate: TODAY, startTime: '10:00' })
  add('Завтрашня зустріч', { startDate: '2026-12-05', endDate: '2026-12-05', typeId: ids.meeting })
  add('Недільна задача', { startDate: '2026-12-06', endDate: '2026-12-06' })
  add('Наступний понеділок', { startDate: '2026-12-07', endDate: '2026-12-07' })
  add('Кілька днів', { startDate: '2026-12-03', endDate: '2026-12-08' })
  add('Виконана сьогодні', { startDate: TODAY, endDate: TODAY, doneAt: '2026-12-04T08:00:00Z' })
  add('Задача Олени', { startDate: TODAY, endDate: TODAY, ownerId: ids.olena })
})

describe('экран «Задачі»: фильтры', () => {
  it('по умолчанию — «Список справ»: мои невыполненные задачи', async () => {
    renderPage()
    expect(await screen.findByRole('heading', { name: 'Задачі' })).toBeTruthy()
    expect(quick('Список справ').getAttribute('aria-pressed')).toBe('true')
    await expectSubjects([
      'Вчорашній дзвінок',
      'Сьогоднішній дзвінок',
      'Завтрашня зустріч',
      'Недільна задача',
      'Наступний понеділок',
      'Кілька днів',
    ])
    // «Власники → Я» по умолчанию (тикет crm-filters/18): владелец — условием `filter=`.
    expect(screen.getByRole('button', { name: 'Фільтр: Я' })).toBeTruthy()
    expect(screenApi.calls.list.at(-1)).toEqual({
      types: [],
      withDone: false,
      filter: { and: [{ field: 'owner', op: 'eq', value: 'me' }] },
    })
    expect(screen.getByText('6 задач')).toBeTruthy()
    // Календарь — отдельный экран (тикет 10): ссылка на него; список выбран.
    const view = screen.getByRole('navigation', { name: 'Вигляд' })
    const list = within(view).getByRole('link', { name: 'Список' })
    expect(list.getAttribute('aria-current')).toBe('page')
    expect(list.getAttribute('href')).toBe('/p/ALPI/tasks')
    expect(within(view).getByRole('link', { name: 'Календар' }).getAttribute('href')).toBe(
      '/p/ALPI/tasks/calendar',
    )
  })

  it('каждый быстрый фильтр отдаёт ровно свои задачи; задача на несколько дней — в каждом дне', async () => {
    renderPage()
    await shownSubjects()
    await userEvent.click(quick('Сьогодні'))
    await expectSubjects(['Сьогоднішній дзвінок', 'Кілька днів'])
    expect(screenApi.calls.list.at(-1)).toMatchObject({ period: 'today' })

    await userEvent.click(quick('Завтра'))
    await expectSubjects(['Завтрашня зустріч', 'Кілька днів'])
    expect(screenApi.calls.list.at(-1)).toMatchObject({ period: 'tomorrow' })

    await userEvent.click(quick('Цей тиждень'))
    await expectSubjects([
      'Вчорашній дзвінок',
      'Сьогоднішній дзвінок',
      'Завтрашня зустріч',
      'Недільна задача',
      'Кілька днів',
    ])
    expect(screenApi.calls.list.at(-1)).toMatchObject({ period: 'this_week' })

    await userEvent.click(quick('Наступний тиждень'))
    await expectSubjects(['Наступний понеділок', 'Кілька днів'])
    expect(screenApi.calls.list.at(-1)).toMatchObject({ period: 'next_week' })

    await userEvent.click(quick('Прострочено'))
    await expectSubjects(['Вчорашній дзвінок'])
    expect(screenApi.calls.list.at(-1)).toMatchObject({ overdue: true })
    expect(quick('Прострочено').getAttribute('aria-pressed')).toBe('true')

    await userEvent.click(quick('Період'))
    const from = screen.getByLabelText('З')
    const to = screen.getByLabelText('По')
    await userEvent.clear(from)
    await userEvent.type(from, '2026-12-08')
    await userEvent.clear(to)
    await userEvent.type(to, '2026-12-08')
    await expectSubjects(['Кілька днів'])
    expect(screenApi.calls.list.at(-1)).toMatchObject({ from: '2026-12-08', to: '2026-12-08' })
  })

  it('«Власники → Усі» и фильтр по типу — несколько значений; «показати виконані»', async () => {
    renderPage()
    await shownSubjects()
    await choose('Власники', 'Усі')
    await userEvent.click(quick('Сьогодні'))
    await expectSubjects(['Сьогоднішній дзвінок', 'Кілька днів', 'Задача Олени'])
    expect(screenApi.calls.list.at(-1)).toEqual({ types: [], withDone: false, period: 'today' })

    await userEvent.click(screen.getByRole('checkbox', { name: 'Показати виконані' }))
    await expectSubjects([
      'Сьогоднішній дзвінок',
      'Кілька днів',
      'Задача Олени',
      'Виконана сьогодні',
    ])

    // Чипы типов (тикет crm-pipedrive-look/35) складываются с периодом и меню «Фільтр».
    add('Передзвонити в четвер', {
      startDate: '2026-12-03',
      endDate: '2026-12-03',
      typeId: CALLBACK,
    })
    await userEvent.click(quick('Цей тиждень'))
    await userEvent.click(typeChip('Зустріч'))
    await expectSubjects(['Завтрашня зустріч'])
    expect(screenApi.calls.list.at(-1)).toMatchObject({ types: [ids.meeting] })
    await userEvent.click(typeChip('Дзвінок'))
    // Два типа — задачи обоих; «Передзвонити» третьего типа нет.
    await expectSubjects([
      'Вчорашній дзвінок',
      'Сьогоднішній дзвінок',
      'Завтрашня зустріч',
      'Недільна задача',
      'Кілька днів',
      'Задача Олени',
      'Виконана сьогодні',
    ])
    expect(screenApi.calls.list.at(-1)).toMatchObject({
      types: [ids.meeting, ids.call],
      period: 'this_week',
      withDone: true,
    })
    expect(typeChip('Усі').getAttribute('aria-pressed')).toBe('false')

    // «Усі» снимает выбор: снова все типы, включая «Передзвонити».
    await userEvent.click(typeChip('Усі'))
    await waitFor(() => expect(screenApi.calls.list.at(-1)).toMatchObject({ types: [] }))
    expect(await shownSubjects()).toContain('Передзвонити в четвер')
  }, 15_000)
})

describe('экран «Задачі»: «+ Задача» (тикет crm-pipedrive-look/35)', () => {
  it('«+ Задача» рядом с «Список / Календар» создаёт задачу, она в списке', async () => {
    renderPage()
    await shownSubjects()
    const create = await screen.findByRole('button', { name: 'Нова задача' })
    expect(create.textContent).toBe('+ Задача')
    // Зелёная кнопка создания панели (тикет crm-pipedrive-look/50), как «+ Угода» на канбане.
    expect(create.classList.contains('page-toolbar__create')).toBe(true)

    await userEvent.click(create)
    const dialog = await screen.findByRole('dialog', { name: 'Нова задача' })
    const subject = await within(dialog).findByLabelText('Тема')
    await userEvent.clear(subject)
    await userEvent.type(subject, 'Нова задача з панелі')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }))

    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Нова задача' })).toBeNull())
    // Окно без связей: ни сделки, ни людей, ни организации.
    expect(tasks.calls.create).toHaveLength(1)
    expect(tasks.calls.create[0]).toMatchObject({
      subject: 'Нова задача з панелі',
      dealId: null,
      organizationId: null,
      contactIds: [],
    })
    await waitFor(async () => expect(await shownSubjects()).toContain('Нова задача з панелі'))
  }, 15_000)

  it('без права «задачі: створювати» кнопки нет', async () => {
    screenApi.permissions.actions.tasks = ['view', 'edit']
    renderPage()
    await shownSubjects()
    // Права уже пришли (тот же подставной ответ даёт кнопку в соседнем тесте).
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(screen.queryByRole('button', { name: 'Нова задача' })).toBeNull()
  })

  it('axe: панель с чипами типов и «+ Задача» — без нарушений', async () => {
    const { container } = renderPage()
    await shownSubjects()
    await screen.findByRole('button', { name: 'Нова задача' })
    await userEvent.click(typeChip('Зустріч'))
    const toolbar = container.querySelector('.tasks-toolbar')
    if (!toolbar) throw new Error('нет панели экрана')
    expect(await axeViolations(toolbar)).toEqual([])
  }, 15_000)
})

describe('экран «Задачі»: панель (тикет crm-pipedrive-look/52)', () => {
  it('та же панель, что в календаре: «Список | Календар», «+ Задача» | счётчик и фильтр; типы | период', async () => {
    const { container } = renderPage()
    await shownSubjects()
    await screen.findByRole('button', { name: 'Нова задача' })
    const rows = toolbarShape(container)
    expect(rows.slice(0, 2)).toEqual(expectedToolbarRows('list'))
    // Счётчик и «Я ▾» — справа в первой строке; период — справа во второй.
    const [first, second] = [...container.querySelectorAll('.tasks-toolbar .page-toolbar__row')]
    if (!first || !second) throw new Error('нет строк панели')
    expect(within(first as HTMLElement).getByText('6 задач')).toBeTruthy()
    expect(within(first as HTMLElement).getByRole('button', { name: 'Фільтр: Я' })).toBeTruthy()
    expect(
      within(second as HTMLElement).getByRole('group', { name: 'Швидкі фільтри' }),
    ).toBeTruthy()
    // Третья строка — «Додати умову» и справа «Показати виконані»; больше строк нет.
    expect(rows).toHaveLength(3)
    expect(rows[2]?.start).toEqual(['quick-conditions'])
    expect(
      within(
        container.querySelector('.tasks-toolbar .page-toolbar__row:last-child') as HTMLElement,
      ).getByRole('checkbox', { name: 'Показати виконані' }),
    ).toBeTruthy()
  })

  it('«Період» — поля «З» и «По» во второй строке, за чипами периода', async () => {
    const { container } = renderPage()
    await shownSubjects()
    await userEvent.click(quick('Період'))
    const period = container.querySelector('.tasks-toolbar .tasks-period')
    if (!period) throw new Error('нет периода на панели')
    expect(within(period as HTMLElement).getByLabelText('З')).toBeTruthy()
    expect(within(period as HTMLElement).getByLabelText('По')).toBeTruthy()
  })
})

describe('экран «Задачі»: вид (тикет crm-tasks/15)', () => {
  // Разметка: «Вибрано» — в слоте «справа» строки «Додати умову», над таблицей своего места нет.
  // Что таблица не сдвигается и на узком экране (там строка — плашка поверх страницы), проверяют
  // правила tasks-page-css.test.ts: happy-dom страницу не раскладывает.
  it('строка «Вибрано» — в строке «Додати умову» панели, у страницы те же элементы', async () => {
    const { container } = renderPage()
    await shownSubjects()
    const table = screen.getByRole('table', { name: 'Задачі' })
    const page = table.closest('section') as HTMLElement
    const layout = () => [...page.children].map((child) => child.className)
    const before = layout()
    const rows = () => toolbarShape(container).length
    expect(rows()).toBe(3)
    await userEvent.click(screen.getByRole('checkbox', { name: 'Вибрати «Вчорашній дзвінок»' }))
    const bar = screen.getByRole('region', { name: 'Дії з вибраними' })
    // Тикет crm-pipedrive-look/52: не отдельное место над таблицей (зазор 60 px), а слот «справа»
    // строки «Додати умову», перед «Показати виконані».
    expect(bar.parentElement?.classList.contains('page-toolbar__end')).toBe(true)
    expect(bar.closest('.page-toolbar__row')?.querySelector('.quick-conditions')).not.toBeNull()
    expect(rows()).toBe(3)
    expect(layout()).toEqual(before)
  })

  it('«Налаштування стовпців» — боковая панель со своим непрозрачным классом (тикет crm-pipedrive-look/15)', async () => {
    renderPage()
    await shownSubjects()
    // Старой кнопки «Колонки» в строке панели больше нет — шестерёнка в шапке таблицы.
    expect(screen.queryByRole('button', { name: 'Колонки' })).toBeNull()
    await userEvent.click(screen.getByRole('button', { name: 'Налаштування стовпців' }))
    const dialog = await screen.findByRole('dialog', { name: 'Налаштування стовпців' })
    expect(dialog.classList.contains('ui-dialog--side')).toBe(true)
    expect(dialog.classList.contains('column-panel')).toBe(true)
  })
})

describe('экран «Задачі»: задачи без даты (тикет crm-tasks/16)', () => {
  const NO_DATE = { startDate: null, startTime: null, endDate: null, endTime: null }
  /** Строки таблицы по порядку: темы задач и заголовок группы. */
  async function rowsShown(): Promise<string[]> {
    const table = await screen.findByRole('table', { name: 'Задачі' })
    await waitFor(() => expect(within(table).queryByText('Завантаження…')).toBeNull())
    return within(table)
      .getAllByRole('row')
      .slice(1)
      .map((row) => row.getAttribute('data-subject') ?? `== ${row.textContent}`)
  }

  it('группа «Без дати» — последней при сортировке по дате в обе стороны; по теме — без группы', async () => {
    add('Колись подзвонити', NO_DATE)
    renderPage()
    await screen.findByText('Колись подзвонити')
    const ascending = await rowsShown()
    expect(ascending.slice(-2)).toEqual(['== Без дати', 'Колись подзвонити'])
    const dated = ascending.slice(0, -2)
    expect(dated[0]).toBe('Вчорашній дзвінок')

    const sortBy = (name: RegExp) =>
      userEvent.click(within(screen.getByRole('table')).getByRole('button', { name }))
    await sortBy(/^Дата/)
    expect(await rowsShown()).toEqual([...[...dated].reverse(), '== Без дати', 'Колись подзвонити'])
    await sortBy(/^Тема/)
    expect((await rowsShown()).filter((row) => row.startsWith('=='))).toEqual([])

    // В самой строке: «Без дати» вместо даты, длительности нет, просрочки нет.
    const row = document.querySelector('[data-subject="Колись подзвонити"]') as HTMLElement
    expect(within(row).getByText('Без дати')).toBeTruthy()
    expect(row.className).not.toContain('overdue')
  })

  it('быстрый фильтр «Без дати» — только они; «Сьогодні» и «Прострочено» их не показывают', async () => {
    add('Колись подзвонити', NO_DATE)
    renderPage()
    await userEvent.click(quick('Без дати'))
    await expectSubjects(['Колись подзвонити'])
    expect(screenApi.calls.list.at(-1)).toMatchObject({ period: 'undated' })
    for (const name of ['Сьогодні', 'Прострочено']) {
      await userEvent.click(quick(name))
      await waitFor(async () => expect(await shownSubjects()).not.toEqual([]))
      expect(await shownSubjects()).not.toContain('Колись подзвонити')
    }
  })
})

describe('экран «Задачі»: колонки и сортировка', () => {
  it('скрытая колонка остаётся скрытой после перезагрузки страницы', async () => {
    const first = renderPage()
    const table = await screen.findByRole('table', { name: 'Задачі' })
    expect(within(table).getByRole('columnheader', { name: 'Тип' })).toBeTruthy()
    await userEvent.click(screen.getByRole('button', { name: 'Налаштування стовпців' }))
    const dialog = await screen.findByRole('dialog', { name: 'Налаштування стовпців' })
    await userEvent.click(within(dialog).getByRole('checkbox', { name: 'Тип' }))
    await userEvent.click(within(dialog).getByRole('checkbox', { name: 'Важливість' }))
    await userEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }))
    await waitFor(() =>
      expect(within(table).queryByRole('columnheader', { name: 'Тип' })).toBeNull(),
    )
    expect(within(table).getByRole('columnheader', { name: 'Важливість' })).toBeTruthy()

    // Выбор — на сервере (тикет crm-pipedrive-look/14), браузер его не хранит.
    await waitFor(() => expect(screenApi.savedColumns).toContain('priority'))
    expect(screenApi.savedColumns).not.toContain('type')
    expect(window.localStorage.getItem(`alpi.tasks.columns.${ids.me}`)).toBeNull()

    // «Перезагрузка» в новом браузерном контексте: экран заново, хранилище браузера пусто,
    // сервер — тот же.
    first.unmount()
    window.localStorage.clear()
    renderPage()
    const again = await screen.findByRole('table', { name: 'Задачі' })
    await waitFor(() =>
      expect(within(again).getByRole('columnheader', { name: 'Важливість' })).toBeTruthy(),
    )
    expect(within(again).queryByRole('columnheader', { name: 'Тип' })).toBeNull()
    expect(within(again).getByRole('columnheader', { name: /Тема/ })).toBeTruthy()
    // 13 колонок по умолчанию (тикет crm-pipedrive-look/36): под нагрузкой — дольше 5 с.
  }, 15_000)

  it('колонки с сервера — в сохранённом порядке, а не в порядке TASK_COLUMNS (тикет crm-pipedrive-look/14)', async () => {
    screenApi.savedColumns = ['owner', 'subject', 'done']
    renderPage()
    const table = await screen.findByRole('table', { name: 'Задачі' })
    await waitFor(() =>
      expect(
        within(table)
          .getAllByRole('columnheader')
          .filter((th) => !th.classList.contains('list-table__check'))
          .map((th) => (th.textContent ?? '').replace(/[↑↓↕]/g, '').trim()),
      ).toEqual(['Відповідальний', 'Тема', 'Виконано']),
    )
    expect(screenApi.calls.saveColumns).toEqual([])
  })

  it('старый выбор из браузера переносится на сервер один раз и удаляется из браузера (тикет crm-pipedrive-look/14)', async () => {
    window.localStorage.setItem(`alpi.tasks.columns.${ids.me}`, JSON.stringify(['subject', 'done']))
    const first = renderPage()
    await waitFor(() => expect(screenApi.calls.saveColumns).toEqual([['subject', 'done']]))
    expect(window.localStorage.getItem(`alpi.tasks.columns.${ids.me}`)).toBeNull()
    const table = await screen.findByRole('table', { name: 'Задачі' })
    expect(within(table).queryByRole('columnheader', { name: 'Тип' })).toBeNull()

    first.unmount()
    renderPage()
    const again = await screen.findByRole('table', { name: 'Задачі' })
    await waitFor(() =>
      expect(within(again).getByRole('columnheader', { name: /Тема/ })).toBeTruthy(),
    )
    expect(within(again).queryByRole('columnheader', { name: 'Тип' })).toBeNull()
    expect(screenApi.calls.saveColumns).toHaveLength(1)
  })

  it('старый выбор с повторами и незнакомыми колонками переносится без них: сервер такой набор отклонил бы', async () => {
    const legacy = `alpi.tasks.columns.${ids.me}`
    window.localStorage.setItem(legacy, JSON.stringify(['subject', 'gone', 'done', 'subject']))
    renderPage()
    await waitFor(() => expect(screenApi.savedColumns).toEqual(['subject', 'done']))
    expect(screenApi.calls.saveColumns).toEqual([['subject', 'done']])
    expect(window.localStorage.getItem(legacy)).toBeNull()
  })

  it('сервер отказал в переносе (400) — старый выбор удаляется; не ответил (5xx) — остаётся до следующего открытия', async () => {
    const legacy = `alpi.tasks.columns.${ids.me}`
    window.localStorage.setItem(legacy, JSON.stringify(['subject', 'done']))
    screenApi.failColumnSaves = new TasksApiError(503, 'UNAVAILABLE', null)
    const first = renderPage()
    await waitFor(() => expect(screenApi.calls.saveColumns).toHaveLength(1))
    await act(async () => {})
    expect(window.localStorage.getItem(legacy)).not.toBeNull()

    first.unmount()
    screenApi.failColumnSaves = new TasksApiError(400, 'INVALID_VIEW_SETTING', 'columns.0')
    const second = renderPage()
    await waitFor(() => expect(screenApi.calls.saveColumns).toHaveLength(2))
    await waitFor(() => expect(window.localStorage.getItem(legacy)).toBeNull())
    expect(screenApi.savedColumns).toBeNull()

    // Старого выбора больше нет — новое открытие ничего не пишет.
    second.unmount()
    renderPage()
    await screen.findByRole('table', { name: 'Задачі' })
    await act(async () => {})
    expect(screenApi.calls.saveColumns).toHaveLength(2)
  })

  it('сортировка по теме: по возрастанию, повторный клик — по убыванию', async () => {
    renderPage()
    await waitFor(async () => expect(await shownSubjects()).toHaveLength(6))
    expect((await shownSubjects())[0]).toBe('Вчорашній дзвінок')
    await userEvent.click(screen.getByRole('button', { name: 'Тема' }))
    expect(await shownSubjects()).toEqual([
      'Вчорашній дзвінок',
      'Завтрашня зустріч',
      'Кілька днів',
      'Наступний понеділок',
      'Недільна задача',
      'Сьогоднішній дзвінок',
    ])
    await userEvent.click(screen.getByRole('button', { name: 'Тема' }))
    expect((await shownSubjects())[0]).toBe('Сьогоднішній дзвінок')
  })

  it('сортировка по ответственному (по имени) и обратно по дате', async () => {
    renderPage()
    await shownSubjects()
    await choose('Власники', 'Усі')
    await userEvent.click(quick('Сьогодні'))
    await expectSubjects(['Сьогоднішній дзвінок', 'Кілька днів', 'Задача Олени'])
    const table = screen.getByRole('table', { name: 'Задачі' })
    // По имени: «Олена Колега» раньше «Я Менеджер»; у равных — по началу.
    await userEvent.click(within(table).getByRole('button', { name: 'Відповідальний' }))
    expect(await shownSubjects()).toEqual(['Задача Олени', 'Кілька днів', 'Сьогоднішній дзвінок'])
    await userEvent.click(within(table).getByRole('button', { name: 'Відповідальний' }))
    expect((await shownSubjects())[2]).toBe('Задача Олени')
    // Снова по дате: «Кілька днів» начинается вчера, раньше задач сегодняшнего дня.
    await userEvent.click(within(table).getByRole('button', { name: 'Дата' }))
    expect((await shownSubjects())[0]).toBe('Кілька днів')
  })
})

describe('экран «Задачі»: действия', () => {
  it('галочка «виконано» в строке — через useCompleteTask', async () => {
    renderPage()
    await shownSubjects()
    const task = tasks.tasks.find((t) => t.subject === 'Недільна задача')
    await userEvent.click(
      screen.getByRole('checkbox', { name: 'Позначити «Недільна задача» виконаною' }),
    )
    await waitFor(() => expect(tasks.calls.complete).toEqual([{ taskId: task?.id, result: null }]))
    await waitFor(async () => expect(await shownSubjects()).not.toContain('Недільна задача'))
  })

  it('галочка «виконано»: отказ виден сообщением, задача остаётся; повтор сообщение убирает (тикет crm-pipedrive-look/77)', async () => {
    renderPage()
    await shownSubjects()
    const complete = tasks.complete
    // Без сети fetch браузера отклоняется сразу.
    tasks.complete = async () => {
      throw new TypeError('Failed to fetch')
    }
    const check = () =>
      screen.getByRole('checkbox', { name: 'Позначити «Недільна задача» виконаною' })
    await userEvent.click(check())
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Не вдалося зберегти задачу. Спробуйте ще раз.',
    )
    expect(await shownSubjects()).toContain('Недільна задача')
    expect((check() as HTMLInputElement).checked).toBe(false)

    tasks.complete = complete
    await userEvent.click(check())
    await waitFor(async () => expect(await shownSubjects()).not.toContain('Недільна задача'))
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('клик по теме открывает окно задачи', async () => {
    renderPage()
    await shownSubjects()
    await userEvent.click(screen.getByRole('button', { name: 'Недільна задача' }))
    expect(await screen.findByRole('dialog', { name: 'Змінити задачу' })).toBeTruthy()
  })

  /** Отметить строки `subjects`. */
  async function pick(...subjects: string[]) {
    await shownSubjects()
    for (const subject of subjects) {
      await userEvent.click(screen.getByRole('checkbox', { name: `Вибрати «${subject}»` }))
    }
  }

  /** Окно «Масова дія» с выбранным действием. */
  async function openBulk(action: TaskBulkAction) {
    const bar = screen.getByRole('region', { name: 'Дії з вибраними' })
    await userEvent.click(within(bar).getByRole('button', { name: 'Масова дія' }))
    const dialog = within(await screen.findByRole('dialog', { name: 'Масова дія' }))
    await userEvent.selectOptions(dialog.getByRole('combobox', { name: 'Дія' }), action)
    return dialog
  }
  type Opened = Awaited<ReturnType<typeof openBulk>>

  const launch = (dialog: Opened) =>
    userEvent.click(dialog.getByRole('button', { name: 'Запустити' }))
  /** Закрыть окно кнопкой подвала (крестик в шапке называется так же). */
  const close = (dialog: Opened) =>
    userEvent.click(dialog.getAllByRole('button', { name: 'Закрити' }).at(-1) as HTMLElement)
  const taskOf = (subject: string) => tasks.tasks.find((t) => t.subject === subject) as Task
  const idsOf = (...subjects: string[]) => subjects.map((subject) => taskOf(subject).id)

  it('выбрать три задачи — «Позначити виконаними»: число до запуска, одна операция, задачи уходят из списка', async () => {
    renderPage()
    const chosen = ['Вчорашній дзвінок', 'Недільна задача', 'Кілька днів']
    await pick(...chosen)
    const bar = screen.getByRole('region', { name: 'Дії з вибраними' })
    expect(within(bar).getByText('Вибрано: 3')).toBeTruthy()

    const dialog = await openBulk('tasks.complete')
    expect(dialog.getByText('Записів: 3')).toBeTruthy()
    await launch(dialog)

    expect(await dialog.findByText('Готово: оброблено 3, з помилкою 0.')).toBeTruthy()
    expect(screenApi.calls.bulk).toEqual([
      { action: 'tasks.complete', selection: { ids: idsOf(...chosen) } },
    ])
    await close(dialog)
    await expectSubjects(['Сьогоднішній дзвінок', 'Завтрашня зустріч', 'Наступний понеділок'])
    expect(screen.queryByRole('region', { name: 'Дії з вибраними' })).toBeNull()
  })

  it('«Передати» другому менеджеру: задачи уходят из «моих»', async () => {
    renderPage()
    const chosen = ['Завтрашня зустріч', 'Наступний понеділок']
    await pick(...chosen)
    const dialog = await openBulk('tasks.assign')
    const owner = await dialog.findByRole('combobox', { name: 'Новий відповідальний' })
    expect(dialog.getByRole('button', { name: 'Запустити' })).toHaveProperty('disabled', true)
    await userEvent.selectOptions(owner, 'Олена Колега')
    await launch(dialog)
    expect(await dialog.findByText('Готово: оброблено 2, з помилкою 0.')).toBeTruthy()
    expect(screenApi.calls.bulk).toEqual([
      {
        action: 'tasks.assign',
        selection: { ids: idsOf(...chosen) },
        params: { ownerId: ids.olena },
      },
    ])
    await close(dialog)
    await waitFor(async () => expect(await shownSubjects()).not.toContain('Завтрашня зустріч'))
  })

  it('кому передать, не прочиталось — ошибка и «повторить»', async () => {
    const { owners } = tasks
    tasks.owners = async () => {
      throw new TasksApiError(500, '', null)
    }
    renderPage()
    await pick('Кілька днів')
    const dialog = await openBulk('tasks.assign')
    expect((await dialog.findByRole('alert')).textContent).toBe(
      'Не вдалося завантажити дані для цієї дії.',
    )
    tasks.owners = owners
    await userEvent.click(dialog.getByRole('button', { name: 'Спробувати ще раз' }))
    expect(await dialog.findByRole('combobox', { name: 'Новий відповідальний' })).toBeTruthy()
  })

  it('перенести на дату и снять дату', async () => {
    renderPage()
    await pick('Сьогоднішній дзвінок')
    const dated = await openBulk('tasks.date')
    expect(dated.getByRole('button', { name: 'Запустити' })).toHaveProperty('disabled', true)
    fireEvent.change(dated.getByLabelText('Нова дата'), { target: { value: '2027-01-15' } })
    await launch(dated)
    await dated.findByText('Готово: оброблено 1, з помилкою 0.')
    expect(taskOf('Сьогоднішній дзвінок')).toMatchObject({
      ...{ startDate: '2027-01-15', startTime: '10:00', endDate: '2027-01-15' },
    })
    await close(dated)

    await pick('Сьогоднішній дзвінок')
    const cleared = await openBulk('tasks.date')
    await userEvent.click(cleared.getByRole('checkbox', { name: 'Прибрати дату' }))
    expect(cleared.getByText('Час початку й закінчення теж зникне.')).toBeTruthy()
    await launch(cleared)
    await cleared.findByText('Готово: оброблено 1, з помилкою 0.')
    expect(screenApi.calls.bulk.map((call) => call.params)).toEqual([
      { startDate: '2027-01-15' },
      { startDate: null },
    ])
  })

  it.each([
    ['Пізніше', 3],
    ['Раніше', -3],
  ] as const)('сдвиг «%s» на 3 дня уходит числом %i', async (direction, days) => {
    renderPage()
    await pick('Завтрашня зустріч')
    const dialog = await openBulk('tasks.shift')
    await userEvent.selectOptions(dialog.getByRole('combobox', { name: 'Напрям' }), direction)
    await userEvent.type(dialog.getByLabelText('На скільки днів'), '3')
    await launch(dialog)
    await dialog.findByText('Готово: оброблено 1, з помилкою 0.')
    expect(screenApi.calls.bulk[0]).toMatchObject({ action: 'tasks.shift', params: { days } })
  })

  it.each(['0', '1.5', '-2', '3651', 'багато'])('сдвиг на «%s» дней не уходит', async (value) => {
    renderPage()
    await pick('Завтрашня зустріч')
    const dialog = await openBulk('tasks.shift')
    await userEvent.type(dialog.getByLabelText('На скільки днів'), value)
    await launch(dialog)
    expect(dialog.getByRole('alert').textContent).toBe('Введіть ціле число від 1 до 3650.')
    expect(screenApi.calls.bulk).toEqual([])
  })

  it('в итоге видно, какие задачи не изменились и почему: без даты и вне охвата', async () => {
    add('Колись потім', { startDate: null, endDate: null, startTime: null, endTime: null })
    renderPage()
    screenApi.denied.add(taskOf('Кілька днів').id)
    await pick('Вчорашній дзвінок', 'Кілька днів', 'Колись потім')
    const dialog = await openBulk('tasks.shift')
    await userEvent.type(dialog.getByLabelText('На скільки днів'), '1')
    await launch(dialog)
    await dialog.findByText('Готово: оброблено 3, з помилкою 2.')
    const errors = within(dialog.getByRole('region', { name: /Записи з помилкою/ }))
    expect(errors.getAllByRole('listitem').map((item) => item.textContent)).toEqual([
      'Кілька днів — поза вашим охопленням',
      'Колись потім — у задачі немає дати, зсувати нічого',
    ])
    expect(taskOf('Вчорашній дзвінок').startDate).toBe('2026-12-04')
  })

  it('ответ потерялся: второе нажатие показывает ту же операцию', async () => {
    renderPage()
    await pick('Кілька днів')
    const dialog = await openBulk('tasks.complete')
    screenApi.idempotency.loseNext = true
    await launch(dialog)
    expect((await dialog.findByRole('alert')).textContent).toBe('Не вдалося запустити дію.')
    await launch(dialog)
    expect(await dialog.findByText('Готово: оброблено 1, з помилкою 0.')).toBeTruthy()
    expect(screenApi.calls.bulk).toHaveLength(1)
  })

  it('окно закрыли, не запустив, — выбор остаётся', async () => {
    renderPage()
    await pick('Кілька днів')
    const dialog = await openBulk('tasks.complete')
    await userEvent.click(dialog.getByRole('button', { name: 'Скасувати' }))
    expect(screen.getByText('Вибрано: 1')).toBeTruthy()
    expect(screenApi.calls.bulk).toEqual([])
  })

  it('окно закрыли до конца операции: выбор снят, а список обновляется, когда она закончилась', async () => {
    renderPage()
    await pick('Завтрашня зустріч')
    const { bulkJob } = screenApi.bulk
    let finished = false
    screenApi.bulk.bulkJob = async (...args) => {
      const job = await bulkJob(...args)
      return finished ? job : { ...job, status: 'running', processed: 0 }
    }
    const dialog = await openBulk('tasks.shift')
    await userEvent.type(dialog.getByLabelText('На скільки днів'), '3')
    await launch(dialog)
    expect(await dialog.findByText('Виконано 0 з 1')).toBeTruthy()
    await close(dialog)
    expect(screen.queryByRole('dialog', { name: 'Масова дія' })).toBeNull()
    expect(screen.queryByRole('region', { name: 'Дії з вибраними' })).toBeNull()

    const reads = screenApi.calls.list.length
    finished = true
    await waitFor(() => expect(screenApi.calls.list.length).toBeGreaterThan(reads), {
      timeout: 5000,
    })
  })

  it('окно закрыли, пока ответа на запуск нет: выбор снят, список обновляется после операции', async () => {
    renderPage()
    await pick('Завтрашня зустріч')
    const { startBulk } = screenApi.bulk
    let answer = () => {}
    const answered = new Promise<void>((resolve) => {
      answer = resolve
    })
    screenApi.bulk.startBulk = async (...args) => {
      await answered
      return startBulk(...args)
    }
    const dialog = await openBulk('tasks.complete')
    await launch(dialog)
    await userEvent.click(dialog.getByRole('button', { name: 'Скасувати' }))
    expect(screen.queryByRole('region', { name: 'Дії з вибраними' })).toBeNull()

    answer()
    await waitFor(async () => expect(await shownSubjects()).not.toContain('Завтрашня зустріч'))
  })

  it('«Скасувати дію» в итоге открывает отмену этой операции', async () => {
    const history = fakeHistoryApi()
    renderPage({ history })
    await pick('Кілька днів')
    const dialog = await openBulk('tasks.complete')
    await launch(dialog)
    await dialog.findByText('Готово: оброблено 1, з помилкою 0.')
    await userEvent.click(dialog.getByRole('button', { name: 'Скасувати дію' }))
    expect(
      await screen.findByRole('dialog', { name: 'Скасувати: Позначення задач виконаними' }),
    ).toBeTruthy()
    await waitFor(() =>
      expect(history.calls.find((c) => c.method === 'operationOfJob')?.args).toEqual([
        PROJECT,
        'bulk-1',
      ]),
    )
  })

  it('без права «задачі: змінювати» действия нет; без «массовых операций» — есть', async () => {
    screenApi.permissions.standalone = []
    const allowed = renderPage()
    await pick('Кілька днів')
    const dialog = await openBulk('tasks.date')
    const actions = within(dialog.getByRole('combobox', { name: 'Дія' })).getAllByRole('option')
    expect(actions).toHaveLength(TASK_BULK_ACTIONS.length)
    allowed.unmount()

    screenApi.permissions.actions.tasks = ['view']
    renderPage()
    await pick('Кілька днів')
    expect(screen.getByText('Вибрано: 1')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Масова дія' })).toBeNull()
  })

  it('больше 500 выбранных — одной операцией', async () => {
    for (let i = 0; i < 495; i += 1) {
      add(`Масова ${String(i).padStart(3, '0')}`, {
        startDate: '2026-12-09',
        endDate: '2026-12-09',
      })
    }
    // Тест — о выборе строк, не о колонках: одна колонка «Тема» вместо 13 по умолчанию (тикет
    // crm-pipedrive-look/36), иначе 501 строка × 13 ячеек под нагрузкой не укладывается в 30 с.
    window.localStorage.setItem(`alpi.tasks.columns.${ids.me}`, JSON.stringify(['subject']))
    renderPage()
    // 501 строка рисуется дольше секунды умолчания waitFor, когда тесты идут параллельно.
    await waitFor(async () => expect(await shownSubjects()).toHaveLength(501), {
      timeout: 10_000,
    })
    await userEvent.click(screen.getByRole('checkbox', { name: 'Вибрати всі' }))
    const dialog = await openBulk('tasks.complete')
    expect(dialog.getByText('Записів: 501')).toBeTruthy()
    await launch(dialog)
    expect(await dialog.findByText('Готово: оброблено 501, з помилкою 0.')).toBeTruthy()
    expect(screenApi.calls.bulk).toHaveLength(1)
  }, 30_000)
})

describe('экран «Задачі»: меню «Фільтр» (тикет crm-filters/18)', () => {
  it('«Власники → команда» — задачи её участников; выбор человека — его задачи', async () => {
    renderPage()
    await shownSubjects()
    await choose('Власники', 'Північ')
    await expectSubjects(['Задача Олени'])
    expect(screen.getByRole('button', { name: 'Фільтр: Північ' })).toBeTruthy()
    expect(screenApi.calls.list.at(-1)).toEqual({
      types: [],
      withDone: false,
      filter: { and: [{ field: 'owner', op: 'in_team', value: TEAM.id }] },
    })

    await choose('Власники', 'Я Менеджер')
    await waitFor(async () => expect(await shownSubjects()).toHaveLength(6))
    expect(screenApi.calls.list.at(-1)?.filter).toEqual({
      and: [{ field: 'owner', op: 'eq', value: ids.me }],
    })
  })

  it('сохранённый фильтр «Тип = Передзвонити» и «Сьогодні» — только сегодняшние «Передзвонити»', async () => {
    const callback = fakeFilter({
      type: 'tasks',
      name: 'Передзвонити',
      visibility: 'project',
      conditions: { and: [{ field: 'type', op: 'eq', value: CALLBACK }] },
    })
    menuApi.saved.push(callback)
    add('Передзвонити сьогодні', { startDate: TODAY, endDate: TODAY, typeId: CALLBACK })
    add('Передзвонити Олені', {
      startDate: TODAY,
      endDate: TODAY,
      typeId: CALLBACK,
      ownerId: ids.olena,
    })
    add('Передзвонити завтра', { startDate: '2026-12-05', endDate: '2026-12-05', typeId: CALLBACK })
    renderPage()
    await shownSubjects()
    await choose('Фільтри', 'Передзвонити')
    await userEvent.click(quick('Сьогодні'))
    // Фильтр без условия по владельцу — все, кого видит роль; период — через «І».
    await expectSubjects(['Передзвонити сьогодні', 'Передзвонити Олені'])
    expect(screenApi.calls.list.at(-1)).toEqual({
      types: [],
      withDone: false,
      period: 'today',
      filterId: callback.id,
    })
    expect(screen.getByRole('button', { name: 'Фільтр: Передзвонити' })).toBeTruthy()
    expect(screen.getByText('2 задачі')).toBeTruthy()
  })

  it('сохранённый фильтр с выполненными задачами: без «Показати виконані» — только открытые, с галочкой — и выполненные (тикет crm-filters/35)', async () => {
    const callback = fakeFilter({
      type: 'tasks',
      name: 'Передзвонити',
      conditions: { and: [{ field: 'type', op: 'eq', value: CALLBACK }] },
    })
    menuApi.saved.push(callback)
    add('Передзвонити відкрита', { startDate: TODAY, endDate: TODAY, typeId: CALLBACK })
    add('Передзвонити виконана', {
      startDate: '2026-11-20',
      endDate: '2026-11-20',
      typeId: CALLBACK,
      doneAt: '2026-11-20T09:00:00Z',
    })
    renderPage()
    await shownSubjects()
    await choose('Фільтри', 'Передзвонити')
    // Галочка снята — `done=false` и с filter_id: без `done` API отдаёт все задачи (тикет 39).
    await expectSubjects(['Передзвонити відкрита'])
    const last = screenApi.calls.list.at(-1) as TasksScreenQuery
    expect(last).toEqual({ types: [], withDone: false, filterId: callback.id })
    expect(screenQueryParams(last).get('done')).toBe('false')
    const toggle = screen.getByRole('checkbox', { name: 'Показати виконані' })
    expect((toggle as HTMLInputElement).disabled).toBe(false)

    await userEvent.click(toggle)
    await expectSubjects(['Передзвонити відкрита', 'Передзвонити виконана'])
    expect(screenQueryParams(screenApi.calls.list.at(-1) as TasksScreenQuery).get('done')).toBe(
      'all',
    )
  })

  it('сохранённый фильтр «Задача виконана = так» — выполненные задачи, `done=all`, галочка недоступна с подсказкой', async () => {
    const done = fakeFilter({
      type: 'tasks',
      name: 'Виконані',
      conditions: { and: [{ field: 'done', op: 'eq', value: true }] },
    })
    menuApi.saved.push(done)
    renderPage()
    await shownSubjects()
    expect(screen.queryByText('Виконання задає фільтр')).toBeNull()
    await choose('Фільтри', 'Виконані')
    // Выполнение задаёт фильтр: экран шлёт `done=all`, выдачу решает фильтр.
    await expectSubjects(['Виконана сьогодні'])
    const last = screenApi.calls.list.at(-1)
    expect(last).toEqual({ types: [], withDone: false, filterId: done.id, doneByFilter: true })
    expect(screenQueryParams(last as TasksScreenQuery).get('done')).toBe('all')
    const toggle = screen.getByRole('checkbox', {
      name: 'Показати виконані',
      description: 'Виконання задає фільтр',
    }) as HTMLInputElement
    expect(toggle.disabled).toBe(true)
    // Подсказка — видимым текстом рядом с галочкой, не только описанием.
    expect(screen.getByText('Виконання задає фільтр').className).not.toContain('visually-hidden')

    // «Сьогодні» складывается с фильтром, `done` по-прежнему `all`.
    await userEvent.click(quick('Сьогодні'))
    await expectSubjects(['Виконана сьогодні'])
    expect(screenQueryParams(screenApi.calls.list.at(-1) as TasksScreenQuery).get('done')).toBe(
      'all',
    )

    // Без сохранённого фильтра галочка снова доступна, без неё — только открытые.
    await choose('Власники', 'Я')
    await expectSubjects(['Сьогоднішній дзвінок', 'Кілька днів'])
    expect(screenQueryParams(screenApi.calls.list.at(-1) as TasksScreenQuery).get('done')).toBe(
      'false',
    )
    expect(
      (screen.getByRole('checkbox', { name: 'Показати виконані' }) as HTMLInputElement).disabled,
    ).toBe(false)
    expect(screen.queryByText('Виконання задає фільтр')).toBeNull()
  })

  it('несохранённый фильтр «Задача виконана = так» из адреса — выполненные задачи, `done=all`, галочка недоступна', async () => {
    const tree = { and: [{ field: 'done', op: 'eq' as const, value: true }] }
    renderPage({ search: { filter: JSON.stringify(tree) } })
    // Условие по `done` в фильтре — экран шлёт `done=all`: выдачу решает фильтр.
    await expectSubjects(['Виконана сьогодні'])
    const last = screenApi.calls.list.at(-1) as TasksScreenQuery
    expect(last.doneByFilter).toBe(true)
    expect(screenQueryParams(last).get('done')).toBe('all')
    expect(
      (screen.getByRole('checkbox', { name: 'Показати виконані' }) as HTMLInputElement).disabled,
    ).toBe(true)
    expect(screen.getByText('Виконання задає фільтр')).toBeTruthy()
  })

  it('«Обране» задач: звёздочка человека — с `type=tasks`', async () => {
    renderPage()
    await shownSubjects()
    await userEvent.click(await screen.findByRole('button', { name: /^Фільтр: / }))
    const popup = await screen.findByRole('dialog', { name: 'Фільтр' })
    await userEvent.click(within(popup).getByRole('tab', { name: 'Власники' }))
    await userEvent.click(
      await within(popup).findByRole('menuitemcheckbox', {
        name: 'Додати «Олена Колега» до обраного',
      }),
    )
    await waitFor(() =>
      expect(menuApi.calls).toContainEqual({
        method: 'PUT',
        path: `/filter-favorites/users/${ids.olena}?type=tasks`,
      }),
    )
  })

  it('редактор в режиме задач: «Угода: Етап = …» — фильтр задач, его принимает parseFilter', async () => {
    add('Урок з угодою', { dealId: ids.deal, startDate: TODAY, endDate: TODAY })
    renderPage()
    await shownSubjects()
    await userEvent.click(await screen.findByRole('button', { name: /^Фільтр: / }))
    const popup = await screen.findByRole('dialog', { name: 'Фільтр' })
    await userEvent.click(within(popup).getByRole('button', { name: '+ Новий фільтр' }))
    const editor = await screen.findByRole('dialog', { name: 'Новий фільтр' })
    await userEvent.click(
      within(editor).getAllByRole('button', { name: 'Додати умову' })[0] as HTMLElement,
    )
    const object = within(editor).getByRole('combobox', { name: "Об'єкт" })
    // Объекты условия задачи: сама задача, сделка, контакт, организация.
    expect(
      within(object)
        .getAllByRole('option')
        .map((option) => option.textContent),
    ).toEqual(['Задача', 'Угода', 'Контакт', 'Організація'])
    // «Угода: Етап» — сначала объект «Угода», затем его поле «Етап».
    await userEvent.selectOptions(object, objectOf('tasks', 'deal.stage'))
    await userEvent.selectOptions(
      within(editor).getByRole('combobox', { name: 'Поле' }),
      'deal.stage',
    )
    await userEvent.selectOptions(
      within(editor).getByRole('combobox', { name: 'Значення' }),
      'ALPI — Пробний урок',
    )
    // Название — прямо в окне; «Зберегти» окна сохраняет новый фильтр.
    await userEvent.type(
      within(editor).getByRole('textbox', { name: 'Назва фільтра' }),
      'Пробні уроки',
    )
    await userEvent.click(within(editor).getByRole('button', { name: 'Зберегти' }))

    await waitFor(() => expect(menuApi.saved.map((f) => f.name)).toContain('Пробні уроки'))
    const created = menuApi.calls.find((call) => call.method === 'POST')
    const body = created?.body as { type: string; conditions: unknown }
    expect(body.type).toBe('tasks')
    expect(body.conditions).toEqual({
      and: [{ field: 'deal.stage', op: 'eq', value: STAGE_TRIAL }],
    })
    expect(parseFilter('tasks', body.conditions).ok).toBe(true)
    // Сохранённый фильтр стал выбором меню: список — по нему.
    await expectSubjects(['Урок з угодою'])
    expect(screen.getByRole('button', { name: 'Фільтр: Пробні уроки' })).toBeTruthy()
  })

  it('выбор — в адресе и в памяти браузера; после окна задачи выбор на месте', async () => {
    const callback = fakeFilter({
      type: 'tasks',
      name: 'Передзвонити',
      conditions: { and: [{ field: 'type', op: 'eq', value: CALLBACK }] },
    })
    menuApi.saved.push(callback)
    add('Передзвонити сьогодні', { startDate: TODAY, endDate: TODAY, typeId: CALLBACK })
    const written: TasksSearch[] = []
    const first = renderPage({ onSearchChange: (next) => written.push(next) })
    await shownSubjects()
    // Выбор по умолчанию сразу в адресе: «назад» и закладка вернут его же.
    expect(written.at(-1)).toEqual({ owner: 'me' })
    await choose('Фільтри', 'Передзвонити')
    await expectSubjects(['Передзвонити сьогодні'])
    expect(written.at(-1)).toEqual({ filter_id: callback.id })

    await userEvent.click(screen.getByRole('button', { name: 'Передзвонити сьогодні' }))
    const dialog = await screen.findByRole('dialog', { name: 'Змінити задачу' })
    await userEvent.keyboard('{Escape}')
    await waitFor(() => expect(dialog.isConnected).toBe(false))
    expect(screen.getByRole('button', { name: 'Фільтр: Передзвонити' })).toBeTruthy()
    await expectSubjects(['Передзвонити сьогодні'])

    // Новый экран с адресом выбора — тот же выбор; без адреса — из памяти браузера.
    first.unmount()
    const second = renderPage({ search: { filter_id: callback.id } })
    expect(await screen.findByRole('button', { name: 'Фільтр: Передзвонити' })).toBeTruthy()
    second.unmount()
    renderPage()
    expect(await screen.findByRole('button', { name: 'Фільтр: Передзвонити' })).toBeTruthy()
    await expectSubjects(['Передзвонити сьогодні'])
  })

  it('удалённый фильтр из адреса — «Усі задачі» с сообщением', async () => {
    renderPage({ search: { filter_id: '00000000-0000-4000-9700-00000000dead' } })
    expect(await screen.findByRole('button', { name: 'Фільтр: Усі задачі' })).toBeTruthy()
    expect(await screen.findByText(/Фільтр більше недоступний/)).toBeTruthy()
    await waitFor(async () => expect(await shownSubjects()).toHaveLength(7))
  })
})

describe('экран «Задачі»: столбцы фильтра и «Попередній перегляд» (тикет crm-filters/23)', () => {
  /** Подписи столбцов таблицы задач по порядку (без столбца выбора строк). */
  async function headers(): Promise<string[]> {
    const table = await screen.findByRole('table', { name: 'Задачі' })
    return within(table)
      .getAllByRole('columnheader')
      .filter((th) => !th.classList.contains('list-table__check'))
      .map((th) => (th.textContent ?? '').replace(/[↑↓↕]/g, '').trim())
  }

  function filters() {
    const withColumns = fakeFilter({
      type: 'tasks',
      name: 'Мої стовпці',
      visibility: 'project',
      conditions: { and: [] },
      columns: ['owner', 'subject', 'priority'],
    })
    const without = fakeFilter({
      type: 'tasks',
      name: 'Без стовпців',
      visibility: 'project',
      conditions: { and: [] },
    })
    menuApi.saved.push(withColumns, without)
  }

  it('выбор фильтра со столбцами ставит их по порядку и запоминает; фильтр без столбцов их не меняет', async () => {
    filters()
    renderPage()
    await shownSubjects()
    expect(await headers()).toEqual(PIPEDRIVE_HEADERS)
    await choose('Фільтри', 'Мої стовпці')
    await waitFor(async () =>
      expect(await headers()).toEqual(['Відповідальний', 'Тема', 'Важливість']),
    )
    // Запоминаются на сервере (тикет crm-pipedrive-look/14), браузер их не хранит.
    await waitFor(() => expect(screenApi.savedColumns).toEqual(['owner', 'subject', 'priority']))
    expect(window.localStorage.getItem(`alpi.tasks.columns.${ids.me}`)).toBeNull()

    await userEvent.click(screen.getByRole('button', { name: 'Налаштування стовпців' }))
    const dialog = await screen.findByRole('dialog', { name: 'Налаштування стовпців' })
    await userEvent.click(within(dialog).getByRole('checkbox', { name: 'Важливість' }))
    await userEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }))
    await waitFor(async () => expect(await headers()).not.toContain('Важливість'))
    const changed = await headers()

    await choose('Фільтри', 'Без стовпців')
    await shownSubjects()
    expect(await headers()).toEqual(changed)

    await choose('Фільтри', 'Мої стовпці')
    await waitFor(async () =>
      expect(await headers()).toEqual(['Відповідальний', 'Тема', 'Важливість']),
    )
  })

  it('«Зберегти» с галочкой — текущие столбцы; «Попередній перегляд» — задачи и число без смены списка', async () => {
    renderPage()
    const before = await shownSubjects()
    await userEvent.click(await screen.findByRole('button', { name: /^Фільтр: / }))
    await userEvent.click(await screen.findByRole('button', { name: '+ Новий фільтр' }))
    const panel = await screen.findByRole('dialog', { name: 'Новий фільтр' })
    await userEvent.click(within(panel).getByRole('button', { name: 'Попередній перегляд' }))
    const region = await within(panel).findByRole('region', { name: 'Попередній перегляд' })
    // Без условий и без «Показати виконані» — все открытые задачи, которые видит роль (тикет 39).
    const open = tasks.tasks.filter((task) => task.doneAt === null).length
    expect(await within(region).findByText(`${open} задач`)).toBeTruthy()
    expect(within(region).queryByText('Виконана сьогодні')).toBeNull()
    expect(await shownSubjects()).toEqual(before)
    expect(screen.getByRole('button', { name: 'Фільтр: Я' })).toBeTruthy()

    // Название и галочка столбцов — прямо в окне; «Зберегти» окна сохраняет.
    await userEvent.type(within(panel).getByLabelText('Назва фільтра'), 'Задачі зі стовпцями')
    await userEvent.click(
      within(panel).getByRole('checkbox', { name: 'Зберегти вибрані стовпці з фільтром' }),
    )
    await userEvent.click(within(panel).getByRole('button', { name: 'Зберегти' }))
    await waitFor(() =>
      expect(menuApi.calls.find((call) => call.method === 'POST')?.body).toMatchObject({
        type: 'tasks',
        name: 'Задачі зі стовпцями',
        columns: [
          'done',
          'subject',
          'type',
          'deal',
          'result',
          'contact',
          'contactEmail',
          'contactPhone',
          'organization',
          'start',
          'duration',
          'owner',
          'doneAt',
        ],
      }),
    )
  })
})

describe('экран «Задачі»: «Попередній перегляд» и «Показати виконані» (тикет crm-filters/39)', () => {
  /** Открыть «+ Новий фільтр», при условии по `done` добавить «Задача виконана = Так». */
  async function openEditor(withDoneCondition = false) {
    await userEvent.click(await screen.findByRole('button', { name: /^Фільтр: / }))
    const popup = await screen.findByRole('dialog', { name: 'Фільтр' })
    await userEvent.click(within(popup).getByRole('button', { name: '+ Новий фільтр' }))
    const editor = await screen.findByRole('dialog', { name: 'Новий фільтр' })
    if (withDoneCondition) {
      await userEvent.click(
        within(editor).getAllByRole('button', { name: 'Додати умову' })[0] as HTMLElement,
      )
      // Поле `done` — у объекта самой задачи.
      await userEvent.selectOptions(
        within(editor).getByRole('combobox', { name: "Об'єкт" }),
        objectOf('tasks', 'done'),
      )
      await userEvent.selectOptions(within(editor).getByRole('combobox', { name: 'Поле' }), 'done')
      await userEvent.selectOptions(
        within(editor).getByRole('combobox', { name: 'Значення' }),
        'Так',
      )
    }
    return editor
  }

  async function preview(editor: HTMLElement) {
    await userEvent.click(within(editor).getByRole('button', { name: 'Попередній перегляд' }))
    return within(editor).findByRole('region', { name: 'Попередній перегляд' })
  }

  const lastDone = () =>
    screenQueryParams(screenApi.calls.list.at(-1) as TasksScreenQuery).get('done')

  it('галочка «Показати виконані» снята — предпросмотр без выполненных, то же число, что список', async () => {
    renderPage()
    await shownSubjects()
    await choose('Власники', 'Усі')
    // «Список справ» и «Усі» без условий: в списке все открытые задачи.
    const open = tasks.tasks.filter((task) => task.doneAt === null).length
    expect(open).toBeLessThan(tasks.tasks.length)
    await waitFor(() => expect(screen.getByText(`${open} задач`)).toBeTruthy())

    const region = await preview(await openEditor())
    expect(await within(region).findByText(`${open} задач`)).toBeTruthy()
    expect(within(region).queryByText('Виконана сьогодні')).toBeNull()
    expect(lastDone()).toBe('false')
  })

  it('галочка «Показати виконані» отмечена — предпросмотр с выполненными, то же число, что список', async () => {
    renderPage()
    await shownSubjects()
    await choose('Власники', 'Усі')
    await userEvent.click(screen.getByRole('checkbox', { name: 'Показати виконані' }))
    await waitFor(() => expect(screen.getByText(`${tasks.tasks.length} задач`)).toBeTruthy())

    const region = await preview(await openEditor())
    expect(await within(region).findByText(`${tasks.tasks.length} задач`)).toBeTruthy()
    expect(within(region).getByText('Виконана сьогодні')).toBeTruthy()
    expect(lastDone()).toBe('all')
  })

  it('условие по `done` в редакторе — выдачу предпросмотра решает фильтр и при снятой галочке', async () => {
    renderPage()
    await shownSubjects()
    const region = await preview(await openEditor(true))
    expect(await within(region).findByText('1 задача')).toBeTruthy()
    expect(within(region).getByText('Виконана сьогодні')).toBeTruthy()
    expect(lastDone()).toBe('all')
  })
})

describe('экран «Задачі»: «Попередній перегляд» и отбор панели (тикет crm-filters/42)', () => {
  /** «+ Новий фільтр» с условием «Тип = `type`». */
  async function openEditor(type: string) {
    await userEvent.click(await screen.findByRole('button', { name: /^Фільтр: / }))
    const popup = await screen.findByRole('dialog', { name: 'Фільтр' })
    await userEvent.click(within(popup).getByRole('button', { name: '+ Новий фільтр' }))
    const editor = await screen.findByRole('dialog', { name: 'Новий фільтр' })
    await userEvent.click(
      within(editor).getAllByRole('button', { name: 'Додати умову' })[0] as HTMLElement,
    )
    await userEvent.selectOptions(
      within(editor).getByRole('combobox', { name: "Об'єкт" }),
      objectOf('tasks', 'type'),
    )
    await userEvent.selectOptions(within(editor).getByRole('combobox', { name: 'Поле' }), 'type')
    await userEvent.selectOptions(within(editor).getByRole('combobox', { name: 'Значення' }), type)
    return editor
  }

  /** Число и темы предпросмотра. */
  async function preview(editor: HTMLElement) {
    await userEvent.click(within(editor).getByRole('button', { name: 'Попередній перегляд' }))
    const region = await within(editor).findByRole('region', { name: 'Попередній перегляд' })
    const count = await within(region).findByText(/^\d+ задач/)
    const subjects = within(region)
      .getAllByRole('row')
      .slice(1)
      .map((row) => within(row).getAllByRole('cell')[0]?.textContent ?? '')
    return { count: count.textContent ?? '', subjects }
  }

  /** Счётчик списка — тот же текст, что число предпросмотра. */
  const listCount = () => document.querySelector('.tasks-count')?.textContent

  it('«Власники: Я» и период: число предпросмотра равно числу списка после «Застосувати» и после «Зберегти»', async () => {
    renderPage()
    await shownSubjects()
    await userEvent.click(quick('Сьогодні'))
    await expectSubjects(['Сьогоднішній дзвінок', 'Кілька днів'])
    expect(screen.getByRole('button', { name: 'Фільтр: Я' })).toBeTruthy()

    // Сегодняшние звонки: фильтр заменит «Я» меню, период останется — с задачей Олени.
    const expected = ['Сьогоднішній дзвінок', 'Кілька днів', 'Задача Олени']
    const editor = await openEditor('Дзвінок')
    const shown = await preview(editor)
    expect(shown.count).toBe('3 задачі')
    expect([...shown.subjects].sort()).toEqual([...expected].sort())
    await userEvent.click(within(editor).getByRole('button', { name: 'Застосувати' }))
    await expectSubjects(expected)
    await waitFor(() => expect(listCount()).toBe(shown.count))

    // Снова «Я» и «Зберегти»: фильтр — пункт меню, число то же.
    await choose('Власники', 'Я')
    await expectSubjects(['Сьогоднішній дзвінок', 'Кілька днів'])
    const again = await openEditor('Дзвінок')
    expect((await preview(again)).count).toBe(shown.count)
    await userEvent.type(within(again).getByLabelText('Назва фільтра'), 'Дзвінки')
    await userEvent.click(within(again).getByRole('button', { name: 'Зберегти' }))
    expect(await screen.findByRole('button', { name: 'Фільтр: Дзвінки' })).toBeTruthy()
    await expectSubjects(expected)
    await waitFor(() => expect(listCount()).toBe(shown.count))
  })

  it('чип типа, «Прострочено» и быстрое условие идут в предпросмотр так же, как в список', async () => {
    const mine = JSON.stringify([{ field: 'owner', op: 'eq', value: 'me' }])
    renderPage({ search: { owner: 'all', q: mine } })
    await shownSubjects()
    await userEvent.click(typeChip('Дзвінок'))
    await userEvent.click(quick('Прострочено'))
    await expectSubjects(['Вчорашній дзвінок'])

    const editor = await openEditor('Дзвінок')
    expect(await preview(editor)).toEqual({ count: '1 задача', subjects: ['Вчорашній дзвінок'] })
    const asked = screenApi.calls.list.at(-1) as TasksScreenQuery
    await userEvent.click(within(editor).getByRole('button', { name: 'Застосувати' }))
    await waitFor(() => expect(screenApi.calls.list.at(-1)).not.toBe(asked))
    await expectSubjects(['Вчорашній дзвінок'])
    // Один и тот же запрос: период, просрочка, типы, `done` и дерево условий.
    expect(screenQueryParams(screenApi.calls.list.at(-1) as TasksScreenQuery).toString()).toBe(
      screenQueryParams(asked).toString(),
    )
  })
})

describe('экран «Задачі»: колонки Pipedrive и выделение строк (тикет crm-pipedrive-look/36)', () => {
  /** Подписи столбцов таблицы задач по порядку (без столбца выбора строк). */
  async function headers(): Promise<string[]> {
    const table = await screen.findByRole('table', { name: 'Задачі' })
    return within(table)
      .getAllByRole('columnheader')
      .filter((th) => !th.classList.contains('list-table__check'))
      .map((th) => (th.textContent ?? '').replace(/[↑↓↕]/g, '').trim())
  }

  /** Строка таблицы задачи `subject`. */
  async function rowOf(subject: string): Promise<HTMLElement> {
    const table = await screen.findByRole('table', { name: 'Задачі' })
    const row = await waitFor(() => {
      const found = table.querySelector<HTMLElement>(`tr[data-subject="${subject}"]`)
      if (!found) throw new Error(`нет строки «${subject}»`)
      return found
    })
    return row
  }

  /** Ячейка строки `subject` под столбцом `header`. */
  async function cellOf(subject: string, header: string): Promise<HTMLElement> {
    const index = (await headers()).indexOf(header)
    if (index < 0) throw new Error(`нет столбца «${header}»`)
    // +1 — столбец выбора строк.
    const cell = (await rowOf(subject)).querySelectorAll('td')[index + 1]
    if (!cell) throw new Error(`нет ячейки «${header}» у «${subject}»`)
    return cell as HTMLElement
  }

  /** Доступное описание кнопки темы строки (aria-describedby). */
  function subjectDescription(row: HTMLElement): string {
    const button = within(row).getByRole('button', { name: row.getAttribute('data-subject') ?? '' })
    const ids = (button.getAttribute('aria-describedby') ?? '').split(' ').filter(Boolean)
    return ids.map((id) => document.getElementById(id)?.textContent ?? '').join(' ')
  }

  it('колонки по умолчанию — 13, в порядке Pipedrive', async () => {
    renderPage()
    await shownSubjects()
    expect(await headers()).toEqual(PIPEDRIVE_HEADERS)
  })

  it('телефон и email контакта — ссылки tel: и mailto:; контакт вне охвата — пусто', async () => {
    add('Дзвінок Ользі', {
      startDate: TODAY,
      endDate: TODAY,
      contactIds: [ids.contact],
    })
    add('Дзвінок без доступу', {
      startDate: TODAY,
      endDate: TODAY,
      contactIds: [ids.otherContact],
    })
    renderPage()
    await shownSubjects()
    const phone = await cellOf('Дзвінок Ользі', 'Телефон контакту')
    expect(within(phone).getByRole('link', { name: '+380 67 000 0001' }).getAttribute('href')).toBe(
      'tel:+380670000001',
    )
    const email = await cellOf('Дзвінок Ользі', 'Email контакту')
    expect(within(email).getByRole('link', { name: 'olha@example.com' }).getAttribute('href')).toBe(
      'mailto:olha@example.com',
    )
    expect((await cellOf('Дзвінок без доступу', 'Телефон контакту')).textContent).toBe('')
    expect((await cellOf('Дзвінок без доступу', 'Email контакту')).textContent).toBe('')
  }, 15_000)

  // Тикет crm-deals/19: номер без «+» показывается, как введён, а набирается с кодом страны.
  it('телефон контакта, введённый без «+», — без искажений', async () => {
    screenApi = fakeTasksScreenApi(tasks, TODAY, {
      me: ids.me,
      menu: menuApi,
      contacts: { [ids.contact]: { phone: '067 000-00-01 доб. 5', email: null } },
    })
    add('Дзвінок Ользі', { startDate: TODAY, endDate: TODAY, contactIds: [ids.contact] })
    renderPage()
    await shownSubjects()
    const phone = await cellOf('Дзвінок Ользі', 'Телефон контакту')
    const link = within(phone).getByRole('link', { name: '067 000-00-01 доб. 5' })
    expect(link.getAttribute('href')).toBe('tel:+380670000001')
  }, 15_000)

  // Тикет crm-build/24: названия приходят вместе с задачами, а не карточкой на запись.
  it('сотня связанных записей — ни одного запроса карточек; закрытая — «Немає доступу»', async () => {
    const cards = vi.spyOn(tasks, 'linkNames')
    for (let i = 0; i < 50; i++) {
      const deal = { id: `deal-${i}`, name: `Угода ${i}` }
      const contact = { id: `contact-${i}`, name: `Клієнт ${i}` }
      tasks.deals.push({ ...deal, primaryContactId: contact.id, organizationId: null })
      tasks.contacts.push({ ...contact, organizationId: null })
      add(`Задача ${i}`, {
        startDate: TODAY,
        endDate: TODAY,
        dealId: deal.id,
        contactIds: [contact.id],
      })
    }
    add('Закрита', {
      startDate: TODAY,
      endDate: TODAY,
      dealId: 'deal-closed',
      organizationId: 'organization-closed',
      contactIds: ['contact-closed', 'contact-7'],
    })
    renderPage()
    expect((await cellOf('Задача 49', 'Угода')).textContent).toBe('Угода 49')
    expect((await cellOf('Задача 0', 'Контакт')).textContent).toBe('Клієнт 0')
    expect((await cellOf('Закрита', 'Угода')).textContent).toBe('Немає доступу')
    expect((await cellOf('Закрита', 'Організація')).textContent).toBe('Немає доступу')
    expect((await cellOf('Закрита', 'Контакт')).textContent).toBe('Немає доступу, Клієнт 7')
    expect(cards).not.toHaveBeenCalled()
    expect(screenApi.calls.list).toHaveLength(1)
  }, 15_000)

  // Тикет crm-pipedrive-look/48: первый человек вне охвата — телефон и email следующего.
  it('несколько людей: первый вне охвата — телефон и email того, кого роль видит', async () => {
    add('Дзвінок двом', {
      startDate: TODAY,
      endDate: TODAY,
      contactIds: [ids.otherContact, ids.contact],
    })
    renderPage()
    await shownSubjects()
    const phone = await cellOf('Дзвінок двом', 'Телефон контакту')
    expect(within(phone).getByRole('link', { name: '+380 67 000 0001' })).toBeTruthy()
    const email = await cellOf('Дзвінок двом', 'Email контакту')
    expect(within(email).getByRole('link', { name: 'olha@example.com' })).toBeTruthy()
  }, 15_000)

  it('просроченная невыполненная — тема, сделка и контакт выделены, описание «Прострочено»; выполненная и сегодняшняя — нет', async () => {
    add('Прострочена з угодою', {
      startDate: '2026-12-02',
      endDate: '2026-12-02',
      dealId: ids.deal,
      contactIds: [ids.contact],
    })
    add('Виконана вчора', {
      startDate: '2026-12-02',
      endDate: '2026-12-02',
      dealId: ids.deal,
      doneAt: '2026-12-02T10:00:00Z',
    })
    renderPage()
    await shownSubjects()
    await userEvent.click(screen.getByRole('checkbox', { name: 'Показати виконані' }))

    const overdue = await rowOf('Прострочена з угодою')
    expect(overdue.classList.contains('tasks-row--overdue')).toBe(true)
    expect(subjectDescription(overdue)).toBe('Прострочено')
    expect(
      (await cellOf('Прострочена з угодою', 'Угода')).querySelector('.tasks-overdue'),
    ).not.toBeNull()
    expect(
      (await cellOf('Прострочена з угодою', 'Контакт')).querySelector('.tasks-overdue'),
    ).not.toBeNull()

    const done = await rowOf('Виконана вчора')
    expect(done.classList.contains('tasks-row--overdue')).toBe(false)
    expect(subjectDescription(done)).toBe('')
    expect((await cellOf('Виконана вчора', 'Угода')).querySelector('.tasks-overdue')).toBeNull()

    const today = await rowOf('Сьогоднішній дзвінок')
    expect(today.classList.contains('tasks-row--overdue')).toBe(false)
  }, 15_000)

  it('метка «Нове» — у задачи, созданной за последние 24 часа', async () => {
    const hour = 60 * 60_000
    add('Щойно створена', {
      startDate: TODAY,
      endDate: TODAY,
      createdAt: new Date(Date.now() - hour).toISOString(),
    })
    add('Створена позавчора', {
      startDate: TODAY,
      endDate: TODAY,
      createdAt: new Date(Date.now() - 25 * hour).toISOString(),
    })
    renderPage()
    await shownSubjects()
    expect(within(await rowOf('Щойно створена')).getByText('Нове')).toBeTruthy()
    expect(within(await rowOf('Створена позавчора')).queryByText('Нове')).toBeNull()
  }, 15_000)

  it('тема — со значком типа; «Час виконання» — у выполненной', async () => {
    renderPage()
    await shownSubjects()
    const subject = await cellOf('Завтрашня зустріч', 'Тема')
    expect(subject.querySelector('svg[data-icon="meeting"]')).not.toBeNull()
    await userEvent.click(screen.getByRole('checkbox', { name: 'Показати виконані' }))
    await waitFor(async () =>
      expect((await cellOf('Виконана сьогодні', 'Час виконання')).textContent).not.toBe(''),
    )
    expect((await cellOf('Сьогоднішній дзвінок', 'Час виконання')).textContent).toBe('')
  }, 15_000)

  it('axe: таблица с новыми колонками, просроченной строкой и меткой «Нове» — без нарушений', async () => {
    add('Прострочена з угодою', {
      startDate: '2026-12-02',
      endDate: '2026-12-02',
      dealId: ids.deal,
      contactIds: [ids.contact],
      createdAt: new Date().toISOString(),
    })
    renderPage()
    await shownSubjects()
    await rowOf('Прострочена з угодою')
    const table = screen.getByRole('table', { name: 'Задачі' })
    expect(await axeViolations(table)).toEqual([])
  }, 15_000)

  // Тикет crm-pipedrive-look/60: ячейки — в одну строку с многоточием (tasks-page-css.test.ts),
  // поэтому полный текст — в подсказке title; «Нове» — сразу за текстом темы.
  describe('ячейки в одну строку (тикет crm-pipedrive-look/60)', () => {
    it('у темы, сделки и контакта полный текст в title', async () => {
      add('Довга тема дзвінка про продовження курсу англійської на наступний семестр', {
        startDate: TODAY,
        endDate: TODAY,
        dealId: ids.deal,
        contactIds: [ids.contact, ids.otherContact],
      })
      renderPage()
      await shownSubjects()
      const subject = 'Довга тема дзвінка про продовження курсу англійської на наступний семестр'
      const subjectCell = await cellOf(subject, 'Тема')
      expect(within(subjectCell).getByRole('button', { name: subject }).title).toBe(subject)
      const deal = await cellOf(subject, 'Угода')
      await waitFor(() =>
        expect(deal.querySelector('.tasks-clip')?.getAttribute('title')).toBe('Курс англійської'),
      )
      const contact = await cellOf(subject, 'Контакт')
      await waitFor(() =>
        expect(contact.querySelector('.tasks-clip')?.getAttribute('title')).toBe(
          'Олена Тестова, Петро Пробний',
        ),
      )
      // Многоточие у каждой текстовой ячейки, а не только у трёх из пункта «Done when».
      for (const header of ['Тип', 'Організація', 'Відповідальний', 'Email контакту']) {
        const cell = await cellOf(subject, header)
        const text = cell.textContent ?? ''
        if (text !== '') expect(cell.querySelector('.tasks-clip')?.getAttribute('title')).toBe(text)
      }
    }, 15_000)

    it('«Угода» — блок не уже 180 px и без сделки; пустая — без пустой подсказки', async () => {
      add('Дзвінок з угодою', { startDate: TODAY, endDate: TODAY, dealId: ids.deal })
      renderPage()
      await shownSubjects()
      // min-width 180 px — у класса .tasks-clip--deal (tasks-page-css.test.ts).
      const withDeal = await cellOf('Дзвінок з угодою', 'Угода')
      expect(withDeal.querySelector('.tasks-clip--deal')).not.toBeNull()
      const deal = await cellOf('Сьогоднішній дзвінок', 'Угода')
      expect(deal.textContent).toBe('')
      expect(deal.querySelector('.tasks-clip--deal')).not.toBeNull()
      expect(deal.querySelector('[title]')).toBeNull()
    }, 15_000)

    it('«Нове» — в ячейке темы сразу за кнопкой темы', async () => {
      add('Щойно створена', {
        startDate: TODAY,
        endDate: TODAY,
        createdAt: new Date().toISOString(),
      })
      renderPage()
      await shownSubjects()
      const cell = await cellOf('Щойно створена', 'Тема')
      const badge = within(cell).getByText('Нове')
      const button = within(cell).getByRole('button', { name: 'Щойно створена' })
      expect(button.nextElementSibling).toBe(badge)
    }, 15_000)

    it('таблица — в прокручиваемой области: в порядке Tab, с именем таблицы; axe без нарушений', async () => {
      renderPage()
      await shownSubjects()
      const table = screen.getByRole('table', { name: 'Задачі' })
      const region = screen.getByRole('region', { name: 'Задачі' })
      expect(region.contains(table)).toBe(true)
      expect(region.classList.contains('tasks-table-wrap')).toBe(true)
      expect(region.tabIndex).toBe(0)
      expect(await axeViolations(region)).toEqual([])
    }, 15_000)
  })
})

describe('экран «Задачі»: панель «Налаштування стовпців» (тикет crm-pipedrive-look/15)', () => {
  async function headers(): Promise<string[]> {
    const table = await screen.findByRole('table', { name: 'Задачі' })
    return within(table)
      .getAllByRole('columnheader')
      .filter((th) => !th.classList.contains('list-table__check'))
      .map((th) => (th.textContent ?? '').replace(/[↑↓↕]/g, '').trim())
  }

  function panelOrder(panel: HTMLElement): string[] {
    return within(within(panel).getByRole('list', { name: /^Видимі/ }))
      .getAllByRole('checkbox')
      .map((box) => (box.closest('label')?.textContent ?? '').trim())
  }

  async function openPanel(): Promise<HTMLElement> {
    await userEvent.click(screen.getByRole('button', { name: 'Налаштування стовпців' }))
    return screen.findByRole('dialog', { name: 'Налаштування стовпців' })
  }

  it('порядок колонок таблицы после «Зберегти» равен порядку в панели и уходит на сервер', async () => {
    renderPage()
    await shownSubjects()
    expect(await headers()).toEqual(PIPEDRIVE_HEADERS)
    const panel = await openPanel()
    expect(panelOrder(panel)).toEqual(PIPEDRIVE_HEADERS)

    await userEvent.click(
      within(panel).getByRole('button', { name: 'Перемістити «Відповідальний» вище' }),
    )
    await userEvent.click(within(panel).getByRole('button', { name: 'Перемістити «Тема» вище' }))
    // «Важливість» — во вкладке «Задача» невидимых, встаёт в конец видимых.
    await userEvent.click(within(panel).getByRole('checkbox', { name: 'Важливість' }))
    const order = panelOrder(panel)
    expect(order.slice(0, 2)).toEqual(['Тема', 'Виконано'])
    expect(order.at(-1)).toBe('Важливість')
    await userEvent.click(within(panel).getByRole('button', { name: 'Зберегти' }))

    await waitFor(async () => expect(await headers()).toEqual(order))
    await waitFor(() => expect(screenApi.savedColumns).toHaveLength(order.length))
    expect(screenApi.savedColumns?.slice(0, 2)).toEqual(['subject', 'done'])
    expect(screenApi.savedColumns?.at(-1)).toBe('priority')
  })

  it('«Скасувати» не меняет таблицу; «Стовпці за замовчуванням» возвращает 13 колонок Pipedrive', async () => {
    screenApi.savedColumns = ['owner', 'subject']
    renderPage()
    await shownSubjects()
    await waitFor(async () => expect(await headers()).toEqual(['Відповідальний', 'Тема']))

    let panel = await openPanel()
    await userEvent.click(within(panel).getByRole('button', { name: 'Перемістити «Тема» вище' }))
    await userEvent.click(within(panel).getByRole('button', { name: 'Скасувати' }))
    expect(await headers()).toEqual(['Відповідальний', 'Тема'])
    expect(screenApi.savedColumns).toEqual(['owner', 'subject'])

    panel = await openPanel()
    expect(panelOrder(panel)).toEqual(['Відповідальний', 'Тема'])
    await userEvent.click(within(panel).getByRole('button', { name: 'Стовпці за замовчуванням' }))
    expect(panelOrder(panel)).toEqual(PIPEDRIVE_HEADERS)
    await userEvent.click(within(panel).getByRole('button', { name: 'Зберегти' }))
    await waitFor(async () => expect(await headers()).toEqual(PIPEDRIVE_HEADERS))
    await waitFor(() => expect(screenApi.savedColumns).toBeNull())
  })

  it('панель на экране задач — без нарушений axe', async () => {
    renderPage()
    await shownSubjects()
    const panel = await openPanel()
    expect(await axeViolations(panel)).toEqual([])
  })
})

describe('экран «Задачі»: место (тикет crm-deals/23)', () => {
  it('колонка «Місце»: текст как есть, адрес https — ссылкой', async () => {
    add('Зустріч онлайн', { location: 'https://meet.example.com/alpi' })
    add('Зустріч в офісі', { location: 'Офіс, другий поверх' })
    screenApi.savedColumns = ['subject', 'location']
    renderPage()
    const table = await screen.findByRole('table', { name: 'Задачі' })
    expect(await within(table).findByRole('columnheader', { name: 'Місце' })).toBeTruthy()
    const link = await within(table).findByRole('link', { name: 'https://meet.example.com/alpi' })
    expect(link.getAttribute('rel')).toBe('noopener noreferrer')
    expect(within(table).getByText('Офіс, другий поверх').closest('a')).toBeNull()
  })
})

describe('экран «Задачі»: формат дат и времени (тикет crm-pipedrive-look/39)', () => {
  /** Текст колонки «Дата» строки задачи (первая колонка — флажок выбора, у неё тоже ячейка). */
  async function startOf(subject: string): Promise<string> {
    await shownSubjects()
    const table = screen.getByRole('table', { name: 'Задачі' })
    const column = within(table)
      .getAllByRole('columnheader')
      .findIndex((th) => (th.textContent ?? '').replace(/[↑↓↕]/g, '').trim() === 'Дата')
    const row = table.querySelector<HTMLElement>(`[data-subject="${subject}"]`)
    if (!row || column < 0) throw new Error(`нет строки «${subject}» или колонки «Дата»`)
    return within(row).getAllByRole('cell')[column]?.textContent ?? ''
  }

  it('dmy и 24h: «04.12.2026 10:00», период — «03.12.2026 – 08.12.2026»', async () => {
    renderPage()
    expect(await startOf('Сьогоднішній дзвінок')).toBe('04.12.2026 10:00')
    expect(await startOf('Кілька днів')).toBe('03.12.2026 – 08.12.2026')
  })

  it('us и 12h: «Dec 4, 2026, 10:00 AM», период — «Dec 3, 2026 – Dec 8, 2026»', async () => {
    renderPage({
      preferences: fakePreferencesApi({ language: 'uk', dateFormat: 'us', timeFormat: '12h' }),
    })
    await waitFor(async () =>
      expect(await startOf('Сьогоднішній дзвінок')).toBe('Dec 4, 2026, 10:00\u00a0AM'),
    )
    expect(await startOf('Кілька днів')).toBe('Dec 3, 2026 – Dec 8, 2026')
  })
})
