import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { I18nextProvider } from 'react-i18next'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  type FakeTasksApi,
  fakeTasksApi,
  FAKE_TASK_IDS as ids,
} from '../../components/task-form/fake-tasks-api.ts'
import { TasksApiProvider } from '../../components/task-form/tasks-api-context.tsx'
import { FormatProvider } from '../../format/format-provider.tsx'
import { createI18n } from '../../i18n/index.ts'
import { type FakeTaskCalendarApi, fakeTaskCalendarApi } from './calendar/fake-calendar-api.ts'
import { TasksCalendarPage } from './calendar/tasks-calendar-page.tsx'
import { type FakeTasksScreenApi, fakeTasksScreenApi } from './fake-tasks-screen-api.ts'
import { TasksPage } from './tasks-page.tsx'

// Чипы типов задач — один выбор на список задач и календарь (тикет crm-pipedrive-look/67;
// спецификация эпика, пункт 12 приёмки: «в календаре — те же чипы»). Каждый экран рисуется заново
// с новым кэшем запросов — как переход между экранами и перезагрузка страницы.

// Список задач рисует 13 колонок: под нагрузкой 5 с по умолчанию не хватает (tasks-page.test.tsx).
vi.setConfig({ testTimeout: 15_000 })

const PROJECT = 'project-1'
const TODAY = '2026-12-10'

let tasks: FakeTasksApi
let screenApi: FakeTasksScreenApi
let calendarApi: FakeTaskCalendarApi

beforeEach(() => {
  tasks = fakeTasksApi()
  screenApi = fakeTasksScreenApi(tasks, TODAY, { me: ids.me })
  calendarApi = fakeTaskCalendarApi(tasks, TODAY, ids.me)
})

/** Экран с новым кэшем запросов: как после перехода или перезагрузки. */
function renderScreen(page: ReactNode) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <I18nextProvider i18n={createI18n('uk')}>
      <QueryClientProvider client={queryClient}>
        <FormatProvider api={undefined} userId={ids.me} projectId={PROJECT}>
          <TasksApiProvider api={tasks}>{page}</TasksApiProvider>
        </FormatProvider>
      </QueryClientProvider>
    </I18nextProvider>,
  )
}

const openList = () =>
  renderScreen(<TasksPage api={screenApi} projectId={PROJECT} projectCode="ALPI" userId={ids.me} />)

const openCalendar = () =>
  renderScreen(
    <TasksCalendarPage
      api={calendarApi}
      projectId={PROJECT}
      projectCode="ALPI"
      userId={ids.me}
      today={TODAY}
    />,
  )

/** Чип ряда «Типи задач», когда типы загружены. */
async function chip(name: string): Promise<HTMLElement> {
  const chips = screen.getByRole('group', { name: 'Типи задач' })
  return within(chips).findByRole('button', { name })
}

async function pressed(name: string): Promise<boolean> {
  return (await chip(name)).getAttribute('aria-pressed') === 'true'
}

describe('чипы типов задач — один выбор на список и календарь', () => {
  it('выбор в списке виден в календаре, выбор в календаре — в списке', async () => {
    const list = openList()
    await userEvent.click(await chip('Дзвінок'))
    await userEvent.click(await chip('Зустріч'))
    await waitFor(() =>
      expect(screenApi.calls.list.at(-1)).toMatchObject({ types: [ids.call, ids.meeting] }),
    )
    list.unmount()

    const calendar = openCalendar()
    await waitFor(async () => expect(await pressed('Дзвінок')).toBe(true))
    expect(await pressed('Зустріч')).toBe(true)
    expect(await pressed('Усі')).toBe(false)
    await waitFor(() =>
      expect(calendarApi.calls.list.at(-1)).toMatchObject({ types: [ids.call, ids.meeting] }),
    )

    // Обратно: в календаре снят «Дзвінок» — в списке выбрана одна «Зустріч».
    await userEvent.click(await chip('Дзвінок'))
    await waitFor(() =>
      expect(calendarApi.calls.list.at(-1)).toMatchObject({ types: [ids.meeting] }),
    )
    calendar.unmount()

    openList()
    await waitFor(async () => expect(await pressed('Зустріч')).toBe(true))
    expect(await pressed('Дзвінок')).toBe(false)
    await waitFor(() => expect(screenApi.calls.list.at(-1)).toMatchObject({ types: [ids.meeting] }))
  })

  it('«Усі» в календаре — «Усі» и в списке', async () => {
    const list = openList()
    await userEvent.click(await chip('Зустріч'))
    list.unmount()

    const calendar = openCalendar()
    await waitFor(async () => expect(await pressed('Зустріч')).toBe(true))
    await userEvent.click(await chip('Усі'))
    await waitFor(() => expect(calendarApi.calls.list.at(-1)).toMatchObject({ types: [] }))
    calendar.unmount()

    openList()
    await waitFor(async () => expect(await pressed('Усі')).toBe(true))
    expect(await pressed('Зустріч')).toBe(false)
  })

  it('архивный тип показан чипом на обоих экранах: его выбор виден, а не скрыт', async () => {
    const list = openList()
    await userEvent.click(await chip('Дожим'))
    await waitFor(() =>
      expect(screenApi.calls.list.at(-1)).toMatchObject({ types: [ids.archived] }),
    )
    expect(await pressed('Дожим')).toBe(true)
    list.unmount()

    openCalendar()
    await waitFor(async () => expect(await pressed('Дожим')).toBe(true))
    expect(await pressed('Усі')).toBe(false)
    await waitFor(() =>
      expect(calendarApi.calls.list.at(-1)).toMatchObject({ types: [ids.archived] }),
    )
  })
})
