import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { I18nextProvider } from 'react-i18next'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fakePreferencesApi } from '../../format/fake-preferences-api.ts'
import { FormatProvider } from '../../format/format-provider.tsx'
import { createI18n } from '../../i18n/index.ts'
import { accessOf } from '../../routes/deals/$dealId/fake-deal-card-api.ts'
import { fakeHistoryApi } from '../../routes/settings/history/fake-history-api.ts'
import { HistoryApiProvider } from '../../routes/settings/history/history-api.tsx'
import { fakeTaskCalendarApi } from '../../routes/tasks/calendar/fake-calendar-api.ts'
import { TasksCalendarPage } from '../../routes/tasks/calendar/tasks-calendar-page.tsx'
import { fakeTasksScreenApi } from '../../routes/tasks/fake-tasks-screen-api.ts'
import { TasksPage } from '../../routes/tasks/tasks-page.tsx'
import { NextTaskBadge } from '../next-task/next-task-badge.tsx'
import { fakeTimelineApi } from '../timeline/fake-timeline-api.ts'
import { Focus } from '../timeline/focus.tsx'
import {
  type FakeTasksApi,
  fakeTask,
  fakeTasksApi,
  FAKE_TASK_IDS as ids,
} from './fake-tasks-api.ts'
import { NextTaskPromptProvider } from './next-task-prompt.tsx'
import { TaskForm } from './task-form.tsx'
import type { Task } from './tasks-api.ts'
import { TasksApiProvider } from './tasks-api-context.tsx'

// Личная настройка окна «Запланувати наступну задачу» (тикет crm-tasks/20) во всех местах, где
// отмечают «виконано»: включено — окно со своим сроком, выключено — окна нет нигде. Форма — и окно
// задачи календаря, колокольчика, «Додати» и вкладка карточки: это один TaskForm.

const PROJECT = 'project-1'
/** Пятница. */
const TODAY = '2026-12-04'
const SUBJECT = 'Задача угоди'

vi.setConfig({ testTimeout: 15_000 })

interface Place {
  render: (tasks: FakeTasksApi, task: Task) => ReactNode
  complete: () => Promise<void>
}

/** Отметка «виконано» в открытой форме задачи. */
async function completeInForm() {
  const form = await screen.findByRole('form', { name: 'Змінити задачу' })
  await userEvent.click(within(form).getByRole('checkbox', { name: 'Позначити як виконане' }))
  await userEvent.click(screen.getByRole('button', { name: 'Зберегти' }))
}

const PLACES: Record<string, Place> = {
  'форма задачи': {
    render: (_tasks, task) => (
      <TaskForm projectId={PROJECT} currentUserId={ids.me} task={structuredClone(task)} />
    ),
    complete: completeInForm,
  },
  'метка следующей задачи (канбан и список сделок)': {
    render: (_tasks, task) => (
      <NextTaskBadge
        nextTask={{
          state: 'today',
          taskId: task.id,
          startDate: TODAY,
          startTime: null,
          typeId: ids.meeting,
        }}
        projectId={PROJECT}
        currentUserId={ids.me}
        deal={{ id: ids.deal, title: 'Курс англійської' }}
      />
    ),
    complete: async () => {
      await userEvent.click(screen.getByRole('button', { name: /^Наступна задача: / }))
      const popup = await screen.findByRole('dialog', { name: 'Наступна задача' })
      await userEvent.click(await within(popup).findByRole('checkbox', { name: 'Виконано' }))
    },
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
    complete: async () => {
      await userEvent.click(
        await screen.findByRole('checkbox', { name: `Позначити виконаною: ${SUBJECT}` }),
      )
    },
  },
  'список «Задачі»': {
    render: (tasks) => (
      <HistoryApiProvider api={fakeHistoryApi()}>
        <TasksPage
          api={fakeTasksScreenApi(tasks, TODAY, { me: ids.me })}
          projectId={PROJECT}
          projectCode="ALPI"
          userId={ids.me}
        />
      </HistoryApiProvider>
    ),
    complete: async () => {
      await userEvent.click(
        await screen.findByRole('checkbox', { name: `Позначити «${SUBJECT}» виконаною` }),
      )
    },
  },
  'календарь задач': {
    render: (tasks) => (
      <TasksCalendarPage
        api={fakeTaskCalendarApi(tasks, TODAY, ids.me)}
        projectId={PROJECT}
        projectCode="ALPI"
        userId={ids.me}
        today={TODAY}
      />
    ),
    complete: async () => {
      await userEvent.click(await screen.findByRole('button', { name: new RegExp(SUBJECT) }))
      await completeInForm()
    },
  },
}

async function completeAt(place: Place, nextTaskPrompt: boolean) {
  const tasks = fakeTasksApi()
  const task = fakeTask({
    subject: SUBJECT,
    typeId: ids.meeting,
    dealId: ids.deal,
    startDate: TODAY,
    endDate: TODAY,
  })
  tasks.tasks.push(task)
  const preferences = fakePreferencesApi({ nextTaskPrompt, nextTaskDays: 5 })
  render(
    <I18nextProvider i18n={createI18n('uk')}>
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <FormatProvider api={preferences} userId={ids.me} projectId={PROJECT}>
          <TasksApiProvider api={tasks}>
            <NextTaskPromptProvider>{place.render(tasks, task)}</NextTaskPromptProvider>
          </TasksApiProvider>
        </FormatProvider>
      </QueryClientProvider>
    </I18nextProvider>,
  )
  await place.complete()
  await waitFor(() => expect(tasks.calls.complete).toEqual([{ taskId: task.id, result: null }]))
  // Первый запрос настроек — каркас, второй — вопрос «показывать ли окно».
  await waitFor(() => expect(preferences.reads).toHaveLength(2))
}

const PROMPT = { name: 'Запланувати наступну задачу' }

beforeEach(() => {
  window.localStorage.clear()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(`${TODAY}T10:00:00Z`))
})

afterEach(() => {
  vi.useRealTimers()
})

describe.each(Object.entries(PLACES))('окно следующей задачи: %s', (_name, place) => {
  it('включено — окно открывается со сроком из настройки', async () => {
    await completeAt(place, true)
    const dialog = await screen.findByRole('dialog', PROMPT)
    const start = await within(dialog).findByLabelText('Дата початку')
    expect((start as HTMLInputElement).value).toBe('2026-12-11')
  })

  it('выключено — задача выполнена, окна нет', async () => {
    await completeAt(place, false)
    // Окно открылось бы сразу после ответа: дать ему шанс появиться.
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(screen.queryByRole('dialog', PROMPT)).toBeNull()
  })
})
