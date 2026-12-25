import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { I18nextProvider } from 'react-i18next'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { axeViolations } from '../../../components/filter-menu/axe.ts'
import { TASK_DRAG_TYPE } from '../../../components/task-calendar/day-column.tsx'
import {
  type FakeTasksApi,
  fakeTask,
  fakeTasksApi,
  FAKE_TASK_IDS as ids,
} from '../../../components/task-form/fake-tasks-api.ts'
import type { Task } from '../../../components/task-form/tasks-api.ts'
import { TasksApiProvider } from '../../../components/task-form/tasks-api-context.tsx'
import { fakePreferencesApi } from '../../../format/fake-preferences-api.ts'
import { FormatProvider } from '../../../format/format-provider.tsx'
import type { PreferencesApi } from '../../../format/preferences-api.ts'
import { createI18n } from '../../../i18n/index.ts'
import { setViewportWidth } from '../../../test/viewport.ts'
import { expectedToolbarRows, toolbarShape } from '../tasks-toolbar-shape.ts'
import { type FakeTaskCalendarApi, fakeTaskCalendarApi } from './fake-calendar-api.ts'
import { TasksCalendarPage } from './tasks-calendar-page.tsx'

// Календарь «Задачі» (тикет crm-tasks/10): виды «День», «Тиждень», «Місяць», «Сьогодні» и
// стрелки, фильтр ответственного, перетаскивание с `PATCH /v1/tasks/:id` и право записи.
// «Сегодня» — четверг 2026-12-10; неделя — с понедельника 2026-12-07 по воскресенье 2026-12-13.
// Имена и темы — выдуманные.

const PROJECT = 'project-1'
const TODAY = '2026-12-10'

let tasks: FakeTasksApi
let calendarApi: FakeTaskCalendarApi

function add(subject: string, fields: Partial<Task> = {}): Task {
  const task = fakeTask({ subject, ...fields })
  tasks.tasks.push(task)
  return task
}

/** `preferences` — личные настройки формата; без них — dmy и 24h. */
function renderPage(preferences?: PreferencesApi) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <I18nextProvider i18n={createI18n('uk')}>
      <QueryClientProvider client={queryClient}>
        <FormatProvider api={preferences} userId={ids.me} projectId={PROJECT}>
          <TasksApiProvider api={tasks}>
            <TasksCalendarPage
              api={calendarApi}
              projectId={PROJECT}
              projectCode="ALPI"
              userId={ids.me}
              today={TODAY}
            />
          </TasksApiProvider>
        </FormatProvider>
      </QueryClientProvider>
    </I18nextProvider>,
  )
}

/**
 * День (шапка и строка «Без часу») или клетка месяца по доступному имени («вівторок, 8 грудня 2026»),
 * когда задачи загружены.
 */
async function day(name: string): Promise<HTMLElement> {
  const region = await screen.findByRole('region', { name })
  await waitFor(() => expect(region.getAttribute('aria-busy')).not.toBe('true'))
  return region
}

/** Часы дня — отдельная часть под шапкой, в прокрутке: «вівторок, 8 грудня 2026 — за годинами». */
const hoursOf = (region: HTMLElement) =>
  screen.getByRole('region', { name: `${region.getAttribute('aria-label')} — за годинами` })

const allDayOf = (region: HTMLElement) => within(region).getByRole('list', { name: 'Без часу' })
const timedOf = (region: HTMLElement) =>
  within(hoursOf(region)).getByRole('list', { name: 'За часом' })
const subjectsIn = (list: HTMLElement) =>
  within(list)
    .queryAllByRole('listitem')
    .map((item) => item.textContent ?? '')

/** Задача календаря — элемент списка с её темой. */
function taskItem(region: HTMLElement, subject: string): HTMLElement {
  const item = within(region).getByText(subject, { exact: false }).closest('li')
  if (!item) throw new Error(`нет задачи «${subject}»`)
  return item
}

/** Ячейка сетки часов дня: начало HH:MM. */
function slot(region: HTMLElement, time: string): HTMLElement {
  const found = hoursOf(region).querySelector<HTMLElement>(`[data-time="${time}"]`)
  if (!found) throw new Error(`нет ячейки ${time}`)
  return found
}

/**
 * Перетаскивание мышью: jsdom не знает DataTransfer — подставной, общий для всех событий.
 * `carried` — данные, которые уже несёт перетаскивание (начатое не в этой колонке).
 */
function drag(item: HTMLElement, target: HTMLElement, carried: Record<string, string> = {}) {
  const data = new Map<string, string>(Object.entries(carried))
  const dataTransfer = {
    dropEffect: 'none',
    effectAllowed: 'all',
    get types() {
      return [...data.keys()]
    },
    setData: (type: string, value: string) => {
      data.set(type, value)
    },
    getData: (type: string) => data.get(type) ?? '',
  }
  fireEvent.dragStart(item, { dataTransfer })
  fireEvent.dragEnter(target, { dataTransfer })
  fireEvent.dragOver(target, { dataTransfer })
  fireEvent.drop(target, { dataTransfer })
  fireEvent.dragEnd(item, { dataTransfer })
}

/** Последний запрос задач периода (список «Без дати» — отдельный запрос). */
const lastPeriod = () => calendarApi.calls.list.filter((query) => query.period !== 'undated').at(-1)

const viewButton = (name: string) =>
  within(screen.getByRole('group', { name: 'Вигляд календаря' })).getByRole('button', { name })

beforeEach(() => {
  tasks = fakeTasksApi()
  calendarApi = fakeTaskCalendarApi(tasks, TODAY, ids.me)
  add('Дзвінок клієнту', {
    startDate: '2026-12-08',
    startTime: '10:00',
    endDate: '2026-12-08',
    endTime: '11:30',
  })
  add('Підготувати договір', { startDate: '2026-12-09', endDate: '2026-12-09' })
  add('Виставка', {
    startDate: '2026-12-10',
    startTime: '10:00',
    endDate: '2026-12-12',
    endTime: '18:00',
  })
  add('Виконаний дзвінок', {
    startDate: '2026-12-10',
    startTime: '14:00',
    endDate: '2026-12-10',
    endTime: '14:30',
    doneAt: '2026-12-10T12:40:00.000Z',
  })
  add('Задача Олени', {
    startDate: '2026-12-09',
    startTime: '12:00',
    endDate: '2026-12-09',
    endTime: '13:00',
    ownerId: ids.olena,
  })
})

describe('календарь «Задачі»: виды', () => {
  it('неделя: задачи со временем — в своих часах; без времени и на несколько дней — строкой сверху каждого своего дня', async () => {
    renderPage()
    expect(await screen.findByRole('heading', { name: 'Задачі' })).toBeTruthy()
    const screenView = screen.getByRole('navigation', { name: 'Вигляд' })
    expect(
      within(screenView).getByRole('link', { name: 'Календар' }).getAttribute('aria-current'),
    ).toBe('page')
    expect(within(screenView).getByRole('link', { name: 'Список' }).getAttribute('href')).toBe(
      '/p/ALPI/tasks',
    )
    expect(viewButton('Тиждень').getAttribute('aria-pressed')).toBe('true')

    const tuesday = await day('вівторок, 8 грудня 2026')
    await waitFor(() =>
      expect(lastPeriod()).toEqual({
        from: '2026-12-07',
        to: '2026-12-13',
        owners: [ids.me],
        types: [],
        withDone: true,
      }),
    )
    // Дзвінок 10:00–11:30: блок с 10/24 суток высотой 90 минут.
    const call = taskItem(timedOf(tuesday), 'Дзвінок клієнту')
    expect(Number.parseFloat(call.style.top)).toBeCloseTo((10 / 24) * 100, 3)
    expect(Number.parseFloat(call.style.height)).toBeCloseTo((90 / 1440) * 100, 3)
    expect(call.textContent).toContain('10:00–11:30')

    const wednesday = await day('середа, 9 грудня 2026')
    expect(subjectsIn(allDayOf(wednesday))).toEqual([
      expect.stringContaining('Підготувати договір'),
    ])
    expect(subjectsIn(timedOf(wednesday))).toEqual([])

    // Виставка 10–12 грудня — строкой сверху каждого своего дня и только их.
    // В названии пятницы — апостроф U+02BC, как его пишет Intl.
    for (const name of [
      'четвер, 10 грудня 2026',
      'пʼятниця, 11 грудня 2026',
      'субота, 12 грудня 2026',
    ]) {
      expect(subjectsIn(allDayOf(await day(name)))).toContainEqual(
        expect.stringContaining('Виставка'),
      )
    }
    for (const name of ['середа, 9 грудня 2026', 'неділя, 13 грудня 2026']) {
      expect(subjectsIn(allDayOf(await day(name))).join()).not.toContain('Виставка')
    }

    // Выполненная — приглушённая; чужая задача не попала: фильтр — «мои».
    const thursday = await day('четвер, 10 грудня 2026')
    expect(taskItem(timedOf(thursday), 'Виконаний дзвінок').className).toContain(
      'day-column__task--done',
    )
    expect(screen.queryByText('Задача Олени')).toBeNull()
  })

  it('прокручиваются только часы: шапка дней и строки «Без часу» стоят над прокруткой', async () => {
    renderPage()
    const names = [
      'понеділок, 7 грудня 2026',
      'вівторок, 8 грудня 2026',
      'середа, 9 грудня 2026',
      'четвер, 10 грудня 2026',
      'пʼятниця, 11 грудня 2026',
      'субота, 12 грудня 2026',
      'неділя, 13 грудня 2026',
    ]
    const days = await Promise.all(names.map((name) => day(name)))
    const scroller = hoursOf(days[0] as HTMLElement).parentElement as HTMLElement
    // Прокрутка открыта на 8:00 (час — 40 px) и держит часы всех дней — и только их.
    expect(scroller.scrollTop).toBe(8 * 40)
    for (const region of days) {
      expect(scroller.contains(hoursOf(region))).toBe(true)
      expect(scroller.contains(region)).toBe(false)
      expect(scroller.contains(allDayOf(region))).toBe(false)
    }
    expect(scroller.contains(screen.getByText('Підготувати договір'))).toBe(false)

    await userEvent.click(viewButton('День'))
    const today = await day('четвер, 10 грудня 2026')
    const dayScroller = hoursOf(today).parentElement as HTMLElement
    expect(dayScroller.contains(allDayOf(today))).toBe(false)
    expect(dayScroller.scrollTop).toBe(8 * 40)
  })

  // Тикет crm-pipedrive-look/74: на 390 px неделя была нечитаема.
  it('телефон: календарь открывается днём; неделя — по кнопке, дни листаются вбок', async () => {
    setViewportWidth(390)
    renderPage()
    await day('четвер, 10 грудня 2026')
    expect(viewButton('День').getAttribute('aria-pressed')).toBe('true')
    expect(screen.queryByRole('region', { name: 'вівторок, 8 грудня 2026' })).toBeNull()
    expect(document.querySelector('.tasks-calendar__week--sideways')).toBeNull()

    await userEvent.click(viewButton('Тиждень'))
    await day('понеділок, 7 грудня 2026')
    await day('неділя, 13 грудня 2026')
    const week = document.querySelector('.tasks-calendar__week--sideways') as HTMLElement
    expect(week.scrollTop).toBe(8 * 40)
    // «Сьогодні» в той же неделе возвращает прокрутку к сегодня.
    week.scrollTop = 0
    await userEvent.click(screen.getByRole('button', { name: 'Сьогодні' }))
    expect(week.scrollTop).toBe(8 * 40)
  })

  // Тикет crm-pipedrive-look/86: соседняя неделя открывалась с того же дня недели, что сегодня.
  it('телефон: стрелки открывают соседнюю неделю с понедельника, текущую — с сегодня', async () => {
    // happy-dom страницу не раскладывает: колонка часов — 44 px, дни — по 140 px, как в стилях.
    const sizes = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: Element,
    ) {
      const index = [...document.querySelectorAll('.tasks-calendar__day')].indexOf(this)
      const scrolled = this.closest('.tasks-calendar__week--sideways')?.scrollLeft ?? 0
      if (index >= 0) return new DOMRect(44 + 140 * index - scrolled, 0, 140, 24)
      return new DOMRect(0, 0, this.matches('.tasks-calendar__all-day-label') ? 44 : 390, 24)
    })
    /** Первый день в видимой части недели. */
    const first = () => {
      const week = document.querySelector('.tasks-calendar__week--sideways') as HTMLElement
      return document
        .querySelectorAll('.tasks-calendar__day')
        [Math.round(week.scrollLeft / 140)]?.getAttribute('data-date')
    }
    try {
      setViewportWidth(390)
      renderPage()
      await day('четвер, 10 грудня 2026')
      await userEvent.click(viewButton('Тиждень'))
      await day('понеділок, 7 грудня 2026')
      expect(first()).toBe(TODAY)

      await userEvent.click(screen.getByRole('button', { name: 'Вперед' }))
      await day('понеділок, 14 грудня 2026')
      expect(first()).toBe('2026-12-14')
      await userEvent.click(screen.getByRole('button', { name: 'Вперед' }))
      await day('понеділок, 21 грудня 2026')
      expect(first()).toBe('2026-12-21')
      await userEvent.click(screen.getByRole('button', { name: 'Назад' }))
      await userEvent.click(screen.getByRole('button', { name: 'Назад' }))
      await day('понеділок, 7 грудня 2026')
      expect(first()).toBe(TODAY)
      await userEvent.click(screen.getByRole('button', { name: 'Назад' }))
      await day('понеділок, 30 листопада 2026')
      expect(first()).toBe('2026-11-30')
    } finally {
      sizes.mockRestore()
    }
  })

  it('телефон повернули: неделя листается вбок только на узком экране, часы снова с 8:00', async () => {
    // Начинаем с широкого окна: happy-dom не шлёт первое событие change, если запрос уже совпадал
    // при подписке (так же — в layout/app-layout.test.tsx).
    renderPage()
    await day('понеділок, 7 грудня 2026')
    const sideways = () => document.querySelector('.tasks-calendar__week--sideways')
    const hours = () => document.querySelector('.tasks-calendar__scroll') as HTMLElement
    act(() => setViewportWidth(390))
    expect(sideways()?.scrollTop).toBe(8 * 40)
    expect(viewButton('Тиждень').getAttribute('aria-pressed')).toBe('true')
    // В узкой неделе часы сами не прокручиваются: браузер держит их scrollTop на нуле.
    hours().scrollTop = 0
    act(() => setViewportWidth(844))
    expect(sideways()).toBeNull()
    expect(hours().scrollTop).toBe(8 * 40)
  })

  it('стрелки листают неделю, «Сьогодні» возвращает; «День» — один день', async () => {
    renderPage()
    await day('вівторок, 8 грудня 2026')
    await userEvent.click(screen.getByRole('button', { name: 'Вперед' }))
    await day('понеділок, 14 грудня 2026')
    expect(lastPeriod()).toMatchObject({ from: '2026-12-14', to: '2026-12-20' })
    await userEvent.click(screen.getByRole('button', { name: 'Сьогодні' }))
    await day('вівторок, 8 грудня 2026')
    expect(lastPeriod()).toMatchObject({ from: '2026-12-07', to: '2026-12-13' })

    await userEvent.click(viewButton('День'))
    expect(viewButton('День').getAttribute('aria-pressed')).toBe('true')
    await day('четвер, 10 грудня 2026')
    expect(screen.queryByRole('region', { name: 'вівторок, 8 грудня 2026' })).toBeNull()
    expect(lastPeriod()).toMatchObject({ from: TODAY, to: TODAY })
    await userEvent.click(screen.getByRole('button', { name: 'Назад' }))
    await day('середа, 9 грудня 2026')
    expect(lastPeriod()).toMatchObject({ from: '2026-12-09', to: '2026-12-09' })
  })

  it('месяц: задачи списком в клетке дня, при переполнении — «ще N»; «ще N» открывает день', async () => {
    for (const subject of ['Перша', 'Друга', 'Третя', 'Четверта', 'Пʼята']) {
      add(subject, { startDate: '2026-12-15', endDate: '2026-12-15' })
    }
    renderPage()
    await day('вівторок, 8 грудня 2026')
    await userEvent.click(viewButton('Місяць'))
    // Сетка месяца — полные недели: с понедельника 30 листопада по неділю 3 січня.
    const cell = await day('вівторок, 15 грудня 2026')
    expect(lastPeriod()).toMatchObject({ from: '2026-11-30', to: '2027-01-03' })
    expect(within(cell).getAllByRole('listitem')).toHaveLength(3)
    const more = within(cell).getByRole('button', { name: /ще 2/i })
    expect(more.textContent).toBe('ще 2')
    expect(subjectsIn(await day('вівторок, 8 грудня 2026'))).toEqual([
      expect.stringContaining('Дзвінок клієнту'),
    ])

    await userEvent.click(more)
    expect(viewButton('День').getAttribute('aria-pressed')).toBe('true')
    const opened = await day('вівторок, 15 грудня 2026')
    expect(subjectsIn(allDayOf(opened))).toHaveLength(5)
  })
})

describe('календарь «Задачі»: плашки, строки месяца и «Весь день» (тикет crm-pipedrive-look/62)', () => {
  const longSubject = 'Повторна зустріч 🔄 — Володимир Бойко, обговорити договір поставки'

  it('месяц: при 6 задачах в дне — помещающиеся три и «ще 3»; полное название плашки — в title', async () => {
    const subjects = [longSubject, 'Друга', 'Третя', 'Четверта', 'Пʼята', 'Шоста']
    for (const subject of subjects) {
      add(subject, { startDate: '2026-12-15', endDate: '2026-12-15' })
    }
    renderPage()
    await day('вівторок, 8 грудня 2026')
    await userEvent.click(viewButton('Місяць'))
    const cell = await day('вівторок, 15 грудня 2026')
    const items = within(cell).getAllByRole('listitem')
    expect(items).toHaveLength(3)
    expect(within(cell).getByRole('button', { name: /ще 3/i }).textContent).toBe('ще 3')
    const titles = items.map((item) => within(item).getByRole('button').getAttribute('title'))
    expect(titles).toEqual(subjects.slice(0, 3))
  })

  it('неделя: полоса без времени подписана «Весь день»; больше трёх задач — две и «ще N ▾», она разворачивает полосу', async () => {
    for (const subject of [longSubject, 'Друга', 'Третя', 'Четверта']) {
      add(subject, { startDate: '2026-12-08', endDate: '2026-12-08' })
    }
    for (const subject of ['Ранок', 'Обід']) {
      add(subject, { startDate: '2026-12-09', endDate: '2026-12-09' })
    }
    const { container } = renderPage()
    const tuesday = await day('вівторок, 8 грудня 2026')
    const head = container.querySelector('.tasks-calendar__head')
    if (!head) throw new Error('нет шапки недели')
    expect(within(head as HTMLElement).getByText('Весь день')).toBeTruthy()

    // Вторник: четыре задачи без времени — видны две и «ще 2 ▾».
    expect(subjectsIn(allDayOf(tuesday))).toEqual([longSubject, 'Друга'])
    const more = within(tuesday).getByRole('button', { name: /^Ще 2 без часу/ })
    expect(more.textContent).toBe('ще 2 ▾')
    expect(more.getAttribute('aria-expanded')).toBe('false')
    // Полное название — в title кнопки плашки.
    expect(within(taskItem(allDayOf(tuesday), 'Повторна зустріч')).getByRole('button').title).toBe(
      longSubject,
    )
    // Среда: три задачи — помещаются все, без «ще».
    const wednesday = await day('середа, 9 грудня 2026')
    expect(subjectsIn(allDayOf(wednesday))).toHaveLength(3)
    expect(within(wednesday).queryByRole('button', { name: /^Ще / })).toBeNull()

    await userEvent.click(more)
    expect(subjectsIn(allDayOf(tuesday))).toHaveLength(4)
    expect(within(tuesday).queryByRole('button', { name: /^Ще / })).toBeNull()
    const collapse = screen.getByRole('button', { name: 'Згорнути задачі без часу' })
    expect(collapse.getAttribute('aria-expanded')).toBe('true')
    await userEvent.click(collapse)
    expect(subjectsIn(allDayOf(tuesday))).toHaveLength(2)
    const expand = screen.getByRole('button', { name: 'Показати всі задачі без часу' })
    expect(expand.getAttribute('aria-expanded')).toBe('false')

    // «День» — день целиком: полоса не сворачивается.
    await userEvent.click(viewButton('День'))
    await userEvent.click(screen.getByRole('button', { name: 'Назад' }))
    await userEvent.click(screen.getByRole('button', { name: 'Назад' }))
    expect(subjectsIn(allDayOf(await day('вівторок, 8 грудня 2026')))).toHaveLength(4)
  })

  it('неделя: у блока со временем полное название — в title', async () => {
    renderPage()
    const tuesday = await day('вівторок, 8 грудня 2026')
    const call = taskItem(timedOf(tuesday), 'Дзвінок клієнту')
    expect(within(call).getByRole('button').title).toBe('Дзвінок клієнту')
  })

  it('axe: шапка недели с полосой «Весь день» и месяц — без нарушений', async () => {
    for (const subject of ['Перша', 'Друга', 'Третя', 'Четверта']) {
      add(subject, { startDate: '2026-12-08', endDate: '2026-12-08' })
    }
    const { container } = renderPage()
    await day('вівторок, 8 грудня 2026')
    const head = container.querySelector('.tasks-calendar__head')
    if (!head) throw new Error('нет шапки недели')
    expect(await axeViolations(head)).toEqual([])

    await userEvent.click(viewButton('Місяць'))
    await day('вівторок, 15 грудня 2026')
    const month = container.querySelector('.month-grid')
    if (!month) throw new Error('нет сетки месяца')
    expect(await axeViolations(month)).toEqual([])
  }, 30_000)
})

describe('календарь «Задачі»: панель (тикет crm-pipedrive-look/52)', () => {
  it('та же панель, что над списком: «Список | Календар», «+ Задача» | счётчик и фильтр; типы | период', async () => {
    const { container } = renderPage()
    await day('вівторок, 8 грудня 2026')
    const create = await screen.findByRole('button', { name: 'Нова задача' })
    // Мои задачи недели, с выполненной; задача Олени — не в фильтре «Відповідальний».
    await screen.findByText('4 задачі')
    expect(toolbarShape(container)).toEqual(expectedToolbarRows('calendar'))
    // «+ Задача» — та же зелёная кнопка создания, что на списке, а не серая «Нова задача».
    expect(create.textContent).toBe('+ Задача')
    expect(create.classList.contains('page-toolbar__create')).toBe(true)
    const [first, second] = [...container.querySelectorAll('.tasks-toolbar .page-toolbar__row')]
    if (!first || !second) throw new Error('нет строк панели')
    expect(
      within(first as HTMLElement).getByRole('button', { name: /^Відповідальний:/ }),
    ).toBeTruthy()
    const period = within(second as HTMLElement)
    expect(period.getByRole('group', { name: 'Вигляд календаря' })).toBeTruthy()
    expect(period.getByRole('button', { name: 'Сьогодні' })).toBeTruthy()
    expect(period.getByRole('heading', { level: 2 }).textContent).toBe('7 – 13 груд. 2026')
  })

  it('«+ Задача» открывает окно новой задачи на выбранный день', async () => {
    renderPage()
    await day('вівторок, 8 грудня 2026')
    await userEvent.click(await screen.findByRole('button', { name: 'Нова задача' }))
    expect(await screen.findByRole('dialog', { name: 'Нова задача' })).toBeTruthy()
  })

  it('axe: панель календаря — без нарушений', async () => {
    const { container } = renderPage()
    await day('вівторок, 8 грудня 2026')
    await screen.findByRole('button', { name: 'Нова задача' })
    const toolbar = container.querySelector('.tasks-toolbar')
    if (!toolbar) throw new Error('нет панели календаря')
    expect(await axeViolations(toolbar)).toEqual([])
  }, 15_000)
})

describe('календарь «Задачі»: список «Без дати» (тикет crm-tasks/16)', () => {
  const NO_DATE = { startDate: null, startTime: null, endDate: null, endTime: null }
  const aside = () => screen.findByRole('complementary', { name: 'Без дати' })

  it('невыполненные задачи без даты — сбоку, а не в днях; фильтры — те же; перетащили на час или день — дата поставлена', async () => {
    const first = add('Колись подзвонити', NO_DATE)
    const second = add('Переглянути шаблони', NO_DATE)
    add('Зроблено без дати', { ...NO_DATE, doneAt: '2026-12-09T10:00:00.000Z' })
    add('Чужа без дати', { ...NO_DATE, ownerId: ids.olena })
    renderPage()
    const wednesday = await day('середа, 9 грудня 2026')
    expect(subjectsIn(await aside())).toEqual(['Колись подзвонити', 'Переглянути шаблони'])
    expect(document.querySelector('.tasks-calendar__week')?.textContent).not.toContain('Колись')
    expect(calendarApi.calls.list).toContainEqual({
      period: 'undated',
      owners: [ids.me],
      types: [],
      withDone: false,
    })

    drag(taskItem(await aside(), 'Колись подзвонити'), slot(wednesday, '15:00'))
    await waitFor(() => expect(tasks.calls.update).toHaveLength(1))
    expect(tasks.calls.update[0]).toEqual({
      taskId: first.id,
      change: {
        startDate: '2026-12-09',
        startTime: '15:00',
        endDate: '2026-12-09',
        endTime: '15:30',
      },
    })
    // Из списка задача ушла в день.
    await waitFor(async () => expect(subjectsIn(await aside())).toEqual(['Переглянути шаблони']))
    await waitFor(() =>
      expect(subjectsIn(timedOf(wednesday)).join()).toContain('Колись подзвонити'),
    )

    await userEvent.click(viewButton('Місяць'))
    drag(taskItem(await aside(), 'Переглянути шаблони'), await day('вівторок, 15 грудня 2026'))
    await waitFor(() => expect(tasks.calls.update).toHaveLength(2))
    expect(tasks.calls.update[1]).toEqual({
      taskId: second.id,
      change: { startDate: '2026-12-15', startTime: null, endDate: '2026-12-15', endTime: null },
    })
    await waitFor(() =>
      expect(screen.queryByRole('complementary', { name: 'Без дати' })).toBeNull(),
    )
  })

  it('клик открывает задачу; без права «змінювати» её не перетащить', async () => {
    add('Колись подзвонити', NO_DATE)
    calendarApi.permissions.actions.tasks = ['view']
    renderPage()
    const wednesday = await day('середа, 9 грудня 2026')
    const item = taskItem(await aside(), 'Колись подзвонити')
    expect(item.getAttribute('draggable')).toBe('false')
    drag(item, slot(wednesday, '15:00'))
    expect(tasks.calls.update).toEqual([])
    await userEvent.click(within(item).getByRole('button'))
    expect(await screen.findByRole('dialog', { name: 'Змінити задачу' })).toBeTruthy()
  })

  it('телефон: список открывает кнопка с числом задач', async () => {
    setViewportWidth(390)
    add('Колись подзвонити', NO_DATE)
    renderPage()
    await day('четвер, 10 грудня 2026')
    const toggle = await screen.findByRole('button', { name: /Без дати: 1/ })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(within(await aside()).queryByRole('listitem')).toBeNull()
    await userEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(subjectsIn(await aside())).toEqual(['Колись подзвонити'])
  })
})

describe('календарь «Задачі»: перетаскивание', () => {
  it('перенос на 15:00 другого дня — PATCH с новым началом и тем же концом через длительность', async () => {
    renderPage()
    const tuesday = await day('вівторок, 8 грудня 2026')
    const wednesday = await day('середа, 9 грудня 2026')
    const call = taskItem(timedOf(tuesday), 'Дзвінок клієнту')
    expect(call.getAttribute('draggable')).toBe('true')
    drag(call, slot(wednesday, '15:00'))
    await waitFor(() => expect(tasks.calls.update).toHaveLength(1))
    expect(tasks.calls.update[0]).toEqual({
      taskId: tasks.tasks.find((task) => task.subject === 'Дзвінок клієнту')?.id,
      change: {
        startDate: '2026-12-09',
        startTime: '15:00',
        endDate: '2026-12-09',
        endTime: '16:30',
      },
    })
    // Период перечитан: задача стоит на новом месте.
    await waitFor(() =>
      expect(subjectsIn(timedOf(wednesday))).toContainEqual(expect.stringContaining('15:00–16:30')),
    )
    expect(subjectsIn(timedOf(tuesday))).toEqual([])
  })

  // Тикет crm-build/35: время в этой строке видно, и перенос внутри неё меняет только дни.
  it('задача через полночь: перенос строки «без часу» на другой день время не снимает', async () => {
    add('Нічне чергування', {
      startDate: '2026-12-08',
      startTime: '23:00',
      endDate: '2026-12-09',
      endTime: '01:00',
    })
    renderPage()
    const strip = allDayOf(await day('вівторок, 8 грудня 2026'))
    const night = taskItem(strip, 'Нічне чергування')
    expect(night.textContent).toBe('23:00–01:00 Нічне чергування')
    drag(night, allDayOf(await day('четвер, 10 грудня 2026')))
    await waitFor(() => expect(tasks.calls.update).toHaveLength(1))
    expect(tasks.calls.update[0]?.change).toEqual({
      startDate: '2026-12-10',
      startTime: '23:00',
      endDate: '2026-12-11',
      endTime: '01:00',
    })
  })

  it('перенос в строку «без часу» снимает время', async () => {
    renderPage()
    const tuesday = await day('вівторок, 8 грудня 2026')
    const thursday = await day('четвер, 10 грудня 2026')
    drag(taskItem(timedOf(tuesday), 'Дзвінок клієнту'), allDayOf(thursday))
    await waitFor(() => expect(tasks.calls.update).toHaveLength(1))
    expect(tasks.calls.update[0]?.change).toEqual({
      startDate: '2026-12-10',
      startTime: null,
      endDate: '2026-12-10',
      endTime: null,
    })
  })

  it('без права «задачі: змінювати» перетаскивания нет', async () => {
    calendarApi.permissions.actions.tasks = ['view', 'create']
    renderPage()
    const tuesday = await day('вівторок, 8 грудня 2026')
    const wednesday = await day('середа, 9 грудня 2026')
    // Права загружены: клик по пустому месту уже создаёт задачу.
    await waitFor(() => expect(slot(wednesday, '15:00').tagName).toBe('BUTTON'))
    const call = taskItem(timedOf(tuesday), 'Дзвінок клієнту')
    expect(call.getAttribute('draggable')).not.toBe('true')
    drag(call, slot(wednesday, '15:00'))
    drag(call, allDayOf(wednesday))
    // Перетаскивание, которое уже несёт id задачи (начато до загрузки прав, из другой
    // вкладки), экран тоже не отправляет: право проверяет и бросок.
    const callId = tasks.tasks.find((task) => task.subject === 'Дзвінок клієнту')?.id ?? ''
    drag(wednesday, slot(wednesday, '15:00'), { [TASK_DRAG_TYPE]: callId })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(tasks.calls.update).toEqual([])
  })

  it('задачу ответственного вне охвата записи перетащить нельзя, свою — можно', async () => {
    // Кого роль может менять (`for=write`) — только себя; видит — и Олену.
    tasks.taskOwners = [{ id: ids.me, name: 'Я Менеджер' }]
    calendarApi.filterOwners = async () => [
      { id: ids.me, name: 'Я Менеджер' },
      { id: ids.olena, name: 'Олена Колега' },
    ]
    renderPage()
    await day('вівторок, 8 грудня 2026')
    await userEvent.click(screen.getByRole('button', { name: /^Відповідальний:/ }))
    await userEvent.click(await screen.findByRole('checkbox', { name: 'Олена Колега' }))
    const wednesday = await day('середа, 9 грудня 2026')
    const foreign = await waitFor(() => taskItem(timedOf(wednesday), 'Задача Олени'))
    const own = taskItem(timedOf(await day('вівторок, 8 грудня 2026')), 'Дзвінок клієнту')
    await waitFor(() => expect(own.getAttribute('draggable')).toBe('true'))
    expect(foreign.getAttribute('draggable')).not.toBe('true')
    drag(foreign, slot(wednesday, '15:00'))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(tasks.calls.update).toEqual([])
  })

  it('клик по пустому месту — окно новой задачи с этим временем', async () => {
    renderPage()
    const wednesday = await day('середа, 9 грудня 2026')
    await waitFor(() => expect(slot(wednesday, '15:00').tagName).toBe('BUTTON'))
    await userEvent.click(slot(wednesday, '15:00'))
    const dialog = await screen.findByRole('dialog', { name: 'Нова задача' })
    await waitFor(() =>
      expect((within(dialog).getByLabelText('Час початку') as HTMLInputElement).value).toBe(
        '15:00',
      ),
    )
    expect((within(dialog).getByLabelText('Дата початку') as HTMLInputElement).value).toBe(
      '2026-12-09',
    )
  })
})

describe('календарь «Задачі»: фильтры', () => {
  it('чипы типов, как в списке: два типа — задачи обоих, «Усі» снимает выбор (тикет crm-pipedrive-look/35)', async () => {
    add('Зустріч з батьками', {
      startDate: '2026-12-09',
      endDate: '2026-12-09',
      typeId: ids.meeting,
    })
    add('Дожати оплату', { startDate: '2026-12-09', endDate: '2026-12-09', typeId: ids.archived })
    renderPage()
    const wednesday = await day('середа, 9 грудня 2026')
    /** Темы строки «Без часу» среды: текст задачи начинается с темы, дальше могут быть значки. */
    const shown = () =>
      ['Підготувати договір', 'Зустріч з батьками', 'Дожати оплату'].filter((subject) =>
        subjectsIn(allDayOf(wednesday)).some((text) => text.includes(subject)),
      )
    await waitFor(() =>
      expect(shown()).toEqual(['Підготувати договір', 'Зустріч з батьками', 'Дожати оплату']),
    )
    const chips = screen.getByRole('group', { name: 'Типи задач' })
    const chip = (name: string) => within(chips).getByRole('button', { name })
    expect(chip('Усі').getAttribute('aria-pressed')).toBe('true')
    expect(chip('Дзвінок').getAttribute('title')).toBe('Дзвінок')

    await userEvent.click(chip('Зустріч'))
    await userEvent.click(chip('Дзвінок'))
    await waitFor(() => expect(lastPeriod()).toMatchObject({ types: [ids.meeting, ids.call] }))
    // Задачи обоих типов на месте, «Дожим» третьего типа — нет.
    await waitFor(() => expect(shown()).toEqual(['Підготувати договір', 'Зустріч з батьками']))
    expect(chip('Зустріч').getAttribute('aria-pressed')).toBe('true')

    await userEvent.click(chip('Усі'))
    await waitFor(() => expect(lastPeriod()).toMatchObject({ types: [] }))
    await waitFor(() =>
      expect(shown()).toEqual(['Підготувати договір', 'Зустріч з батьками', 'Дожати оплату']),
    )
    expect(chip('Зустріч').getAttribute('aria-pressed')).toBe('false')
  }, 15_000)

  it('смена фильтра ответственного перечитывает период', async () => {
    renderPage()
    await day('вівторок, 8 грудня 2026')
    const before = calendarApi.calls.list.length
    await userEvent.click(screen.getByRole('button', { name: /^Відповідальний:/ }))
    await userEvent.click(await screen.findByRole('checkbox', { name: 'Олена Колега' }))
    await waitFor(() => expect(calendarApi.calls.list.length).toBeGreaterThan(before))
    expect(lastPeriod()).toEqual({
      from: '2026-12-07',
      to: '2026-12-13',
      owners: [ids.me, ids.olena],
      types: [],
      withDone: true,
    })
    expect(await screen.findByText('Задача Олени', { exact: false })).toBeTruthy()
  })
})

describe('календарь «Задачі»: формат дат и времени (тикет crm-pipedrive-look/39)', () => {
  const title = () => screen.getByRole('heading', { level: 2 })

  it('dmy и 24h: дни, «тиждень», «місяць» и время — как пишет модуль формата', async () => {
    add('Зустріч', { startDate: TODAY, startTime: '15:13', endDate: TODAY, endTime: '16:00' })
    renderPage()
    const thursday = await day('четвер, 10 грудня 2026')
    expect(title().textContent).toBe('7 – 13 груд. 2026')
    expect(thursday.querySelector('.tasks-calendar__day-name')?.textContent).toBe('Чт 10')
    expect(taskItem(timedOf(thursday), 'Зустріч').textContent).toContain('15:13–16:00')
    expect(screen.getAllByText('15:00').length).toBeGreaterThan(0)
    expect(document.querySelector('.tasks-calendar__week--12h')).toBeNull()

    await userEvent.click(viewButton('Місяць'))
    const cell = await day('четвер, 10 грудня 2026')
    expect(title().textContent).toBe('Грудень 2026')
    expect(screen.getAllByText('чт').length).toBe(1)
    expect(taskItem(cell, 'Зустріч').textContent).toBe('15:13 Зустріч')

    await userEvent.click(viewButton('День'))
    await day('четвер, 10 грудня 2026')
    expect(title().textContent).toBe('Четвер, 10 грудня 2026')
  })

  it('us и 12h: «Thu», «December 2026», «3:13 PM»', async () => {
    add('Зустріч', { startDate: TODAY, startTime: '15:13', endDate: TODAY, endTime: '16:00' })
    renderPage(fakePreferencesApi({ language: 'uk', dateFormat: 'us', timeFormat: '12h' }))
    const thursday = await day('Thursday, December 10, 2026')
    expect(title().textContent).toBe('Dec 7 – 13, 2026')
    expect(thursday.querySelector('.tasks-calendar__day-name')?.textContent).toBe('Thu 10')
    expect(taskItem(timedOf(thursday), 'Зустріч').textContent).toContain(
      '3:13\u00a0PM–4:00\u00a0PM',
    )
    // Подписи часов — по 12h; запрос по тексту сводит неразрывный пробел к обычному.
    expect(screen.getAllByText('3:00 PM').length).toBeGreaterThan(0)
    // «12:00 PM» шире «00:00»: колонка подписей часов — шире (day-column.css, 12h).
    expect(document.querySelector('.tasks-calendar__week--12h')).not.toBeNull()
    expect(hoursOf(thursday).querySelector('.day-column__grid--12h')).not.toBeNull()

    await userEvent.click(viewButton('Місяць'))
    const cell = await day('Thursday, December 10, 2026')
    expect(title().textContent).toBe('December 2026')
    expect(screen.getAllByText('Thu').length).toBe(1)
    expect(taskItem(cell, 'Зустріч').textContent).toBe('3:13\u00a0PM Зустріч')

    await userEvent.click(viewButton('День'))
    await day('Thursday, December 10, 2026')
    expect(title().textContent).toBe('Thursday, December 10, 2026')
  })
})
