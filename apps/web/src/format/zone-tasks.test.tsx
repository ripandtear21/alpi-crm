import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextTaskBadge } from '../components/next-task/next-task-badge.tsx'
import {
  type FakeTasksApi,
  fakeTask,
  fakeTasksApi,
  FAKE_TASK_IDS as ids,
} from '../components/task-form/fake-tasks-api.ts'
import { NextTaskPromptProvider } from '../components/task-form/next-task-prompt.tsx'
import { TasksApiProvider } from '../components/task-form/tasks-api-context.tsx'
import { fakeTimelineApi } from '../components/timeline/fake-timeline-api.ts'
import { Focus } from '../components/timeline/focus.tsx'
import {
  createNotificationsApi,
  NotificationsApiProvider,
  NotificationsBell,
} from '../layout/notifications-bell.tsx'
import { accessOf } from '../routes/deals/$dealId/fake-deal-card-api.ts'
import { NextTaskCell } from '../routes/deals/list/next-task-cell.tsx'
import { fakeHistoryApi } from '../routes/settings/history/fake-history-api.ts'
import { HistoryApiProvider } from '../routes/settings/history/history-api.tsx'
import { fakeTasksScreenApi } from '../routes/tasks/fake-tasks-screen-api.ts'
import { TasksPage } from '../routes/tasks/tasks-page.tsx'
import { InZones } from '../test/in-zones.tsx'

// Одна задача со временем во всех местах, где она видна (тикет crm-build/35): 11 декабря 01:30 в Киеве —
// 10 декабря 18:30 у человека в Нью-Йорке, с подписью его пояса; у человека без настройки — как было.
// «Сейчас» — 10 декабря 2026, 23:30 UTC: в Киеве пятница 11-е, в Нью-Йорке четверг 10-е. Компьютер
// всех — в Токио.

const PROJECT = 'project-1'
const NEW_YORK = 'America/New_York'
const SUBJECT = 'Пізній дзвінок'
const START = { startDate: '2026-12-11', startTime: '01:30' }
const DEAL = { id: ids.deal, title: 'Курс англійської' }
const label = { state: 'today' as const, taskId: 'task-late', typeId: ids.call, ...START }

/** Колокольчик с одним напоминанием об этой задаче. */
const notifications = createNotificationsApi((async (input: RequestInfo | URL) => {
  const path = String(input)
  if (path.endsWith('/unread-count')) return Response.json({ count: 1 })
  if (path.endsWith('/settings')) return Response.json({ reminderMinutes: 15, morningHour: 9 })
  const item = {
    id: 'n-1',
    kind: 'task_reminder',
    count: 1,
    task: { id: 'task-late', subject: SUBJECT, ...START },
    deal: null,
    form: null,
    taskStartAt: '2026-12-10T23:30:00.000Z',
    taskDay: null,
    actor: null,
    createdAt: '2026-12-10T23:15:00.000Z',
    readAt: null,
  }
  return Response.json({ data: [item], next_cursor: null })
}) as typeof fetch)

interface Place {
  render: (tasks: FakeTasksApi) => ReactNode
  open?: () => void
  /** Время без настройки и в Нью-Йорке. */
  shown: [string, string]
}

const FULL: Place['shown'] = ['11.12.2026 01:30', '10.12.2026 18:30 GMT-5']

const PLACES: Record<string, Place> = {
  'список «Задачі»': {
    render: (tasks) => (
      <HistoryApiProvider api={fakeHistoryApi()}>
        <TasksPage
          api={fakeTasksScreenApi(tasks, '2026-12-10', { me: ids.me })}
          projectId={PROJECT}
          projectCode="ALPI"
          userId={ids.me}
        />
      </HistoryApiProvider>
    ),
    shown: FULL,
  },
  '«Фокус» карточки': {
    render: (tasks) => (
      <Focus
        api={fakeTimelineApi([], { tasks })}
        projectId={PROJECT}
        entity="deals"
        id={ids.deal}
        currentUserId={ids.me}
        permissions={accessOf('admin', ids.me).permissions}
      />
    ),
    shown: FULL,
  },
  'колонка «Наступна задача» списка сделок': {
    render: () => (
      <NextTaskCell nextTask={label} projectId={PROJECT} currentUserId={ids.me} deal={DEAL} />
    ),
    shown: ['11 груд., 01:30', '10 груд., 18:30 GMT-5'],
  },
  'окно метки следующей задачи': {
    render: () => (
      <NextTaskBadge nextTask={label} projectId={PROJECT} currentUserId={ids.me} deal={DEAL} />
    ),
    open: () => fireEvent.click(screen.getByRole('button', { name: /^Наступна задача: / })),
    shown: ['11.12.2026, 01:30', '10.12.2026, 18:30 GMT-5'],
  },
  колокольчик: {
    render: () => (
      <NotificationsApiProvider api={notifications}>
        <NotificationsBell projectId={PROJECT} currentUserId={ids.me} />
      </NotificationsApiProvider>
    ),
    open: () => fireEvent.click(screen.getByRole('button', { name: 'Сповіщення' })),
    shown: FULL,
  },
}

function open(personal: string | null, place: Place) {
  const tasks = fakeTasksApi()
  tasks.tasks.push(
    fakeTask({
      id: 'task-late',
      subject: SUBJECT,
      dealId: ids.deal,
      ...START,
      endDate: '2026-12-11',
      endTime: '02:30',
    }),
  )
  render(
    <InZones personal={personal}>
      <TasksApiProvider api={tasks}>
        <NextTaskPromptProvider>{place.render(tasks)}</NextTaskPromptProvider>
      </TasksApiProvider>
    </InZones>,
  )
  place.open?.()
}

beforeEach(() => {
  vi.stubEnv('TZ', 'Asia/Tokyo')
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-10T23:30:00Z'))
})

afterEach(() => {
  cleanup()
  window.localStorage.clear()
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

describe('время одной задачи', () => {
  it.each(Object.entries(PLACES))('%s', async (_name, place) => {
    const [plain, own] = place.shown
    open(null, place)
    await waitFor(() => expect(document.body.textContent).toContain(plain))
    expect(document.body.textContent).not.toContain('GMT')
    expect(document.querySelector('.zone-mark')).toBeNull()

    cleanup()
    open(NEW_YORK, place)
    await waitFor(() => expect(document.body.textContent).toContain(own))
    expect(document.querySelector('.zone-mark')?.getAttribute('title')).toBe(
      'Ваш часовий пояс: America/New York',
    )
  })
})

describe('срок следующей задачи', () => {
  it.each([
    ['без настройки: сегодня пятница, срок — понедельник', null, '2026-12-14'],
    ['в Нью-Йорке ещё четверг, срок — пятница', NEW_YORK, '2026-12-11'],
  ])('%s', async (_name, personal, date) => {
    open(personal, PLACES['«Фокус» карточки'] as Place)
    fireEvent.click(
      await screen.findByRole('checkbox', { name: `Позначити виконаною: ${SUBJECT}` }),
    )
    const dialog = await screen.findByRole('dialog', { name: 'Запланувати наступну задачу' })
    const start = await within(dialog).findByLabelText<HTMLInputElement>('Дата початку')
    expect(start.value).toBe(date)
  })
})
