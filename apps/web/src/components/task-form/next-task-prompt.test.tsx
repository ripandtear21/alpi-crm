import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { I18nextProvider } from 'react-i18next'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createI18n } from '../../i18n/index.ts'
import { NextTaskBadge } from '../next-task/next-task-badge.tsx'
import { projectQueryKey } from '../project-switcher/current-project.tsx'
import {
  type FakeTasksApi,
  fakeTask,
  fakeTasksApi,
  FAKE_TASK_IDS as ids,
} from './fake-tasks-api.ts'
import { NextTaskPromptProvider } from './next-task-prompt.tsx'
import { addMonths, nextWorkingDay } from './task-draft.ts'
import { TaskForm } from './task-form.tsx'
import type { Task } from './tasks-api.ts'
import { TasksApiProvider } from './tasks-api-context.tsx'
import { useCompleteTask } from './use-complete-task.ts'

// Окно «Запланувати наступну задачу» (тикет crm-tasks/08): после «виконано» через хук
// useCompleteTask у задачи с привязкой — форма с той же привязкой, типом, ответственным и
// датой следующего рабочего дня; «Пропустити» ничего не создаёт.

const PROJECT = 'project-1'
/** Пятница: следующий рабочий день — понедельник 2026-12-07. */
const FRIDAY = new Date('2026-12-04T10:00:00')

function renderWithPrompt(api: FakeTasksApi, children: ReactNode) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const invalidate = vi.spyOn(queryClient, 'invalidateQueries')
  render(
    <I18nextProvider i18n={createI18n('uk')}>
      <QueryClientProvider client={queryClient}>
        <TasksApiProvider api={api}>
          <NextTaskPromptProvider>{children}</NextTaskPromptProvider>
        </TasksApiProvider>
      </QueryClientProvider>
    </I18nextProvider>,
  )
  return { invalidate }
}

/** Задача сделки: «Зустріч», ответственная Олена, сделка с контактом и организацией. */
function dealTask(api: FakeTasksApi, fields: Partial<Task> = {}): Task {
  const task = fakeTask({
    subject: 'Пробне заняття',
    typeId: ids.meeting,
    ownerId: ids.olena,
    dealId: ids.deal,
    contactIds: [ids.contact],
    organizationId: ids.organization,
    ...fields,
  })
  api.tasks.push(task)
  return task
}

/** Отметить «виконано» в форме изменения задачи и сохранить. */
async function completeInForm(api: FakeTasksApi, task: Task) {
  const { invalidate } = renderWithPrompt(
    api,
    <TaskForm projectId={PROJECT} currentUserId={ids.me} task={structuredClone(task)} />,
  )
  const form = await screen.findByRole('form', { name: 'Змінити задачу' })
  if (task.doneAt === null) {
    await userEvent.click(within(form).getByRole('checkbox', { name: 'Позначити як виконане' }))
  }
  return { form, invalidate }
}

/** «Виконано» через хук мимо формы — как строка списка или массовое действие экрана «Задачі». */
function CompleteButton({
  taskId,
  label,
  offerNext,
}: {
  taskId: string
  label: string
  offerNext?: boolean
}) {
  const complete = useCompleteTask(PROJECT)
  return (
    <button
      type="button"
      onClick={() =>
        complete.mutate({ taskId, result: null, ...(offerNext === undefined ? {} : { offerNext }) })
      }
    >
      {label}
    </button>
  )
}

const promptDialog = () => screen.findByRole('dialog', { name: 'Запланувати наступну задачу' })

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(FRIDAY)
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('даты подсказок', () => {
  it('следующий рабочий день: после пятницы, субботы и воскресенья — понедельник', () => {
    expect(nextWorkingDay('2026-12-07')).toBe('2026-12-08')
    expect(nextWorkingDay('2026-12-04')).toBe('2026-12-07')
    expect(nextWorkingDay('2026-12-05')).toBe('2026-12-07')
    expect(nextWorkingDay('2026-12-06')).toBe('2026-12-07')
    expect(nextWorkingDay('2026-12-31')).toBe('2027-01-01')
  })

  it('+3 месяца: конец короткого месяца — последний день', () => {
    expect(addMonths('2026-12-03', 3)).toBe('2027-03-03')
    expect(addMonths('2026-11-30', 3)).toBe('2027-02-28')
    expect(addMonths('2027-11-30', 3)).toBe('2028-02-29')
  })
})

describe('окно «Запланувати наступну задачу»', () => {
  it('«виконано» в форме: окно со сделкой, людьми, организацией, типом, ответственным и следующим рабочим днём; «Пропустити» ничего не создаёт', async () => {
    const api = fakeTasksApi()
    const task = dealTask(api)
    const { form } = await completeInForm(api, task)
    await userEvent.click(within(form).getByRole('button', { name: 'Зберегти' }))

    const dialog = await promptDialog()
    const next = await within(dialog).findByRole('form', { name: 'Нова задача' })
    expect(api.calls.complete).toEqual([{ taskId: task.id, result: null }])
    expect(within(next).getByText('Курс англійської')).toBeTruthy()
    expect(within(next).getByText('Олена Тестова')).toBeTruthy()
    expect(within(next).getByText('ТОВ Тестова школа')).toBeTruthy()
    expect(within(next).getByRole('button', { name: 'Зустріч' }).getAttribute('aria-pressed')).toBe(
      'true',
    )
    expect(
      (within(next).getByRole('combobox', { name: 'Відповідальний' }) as HTMLSelectElement).value,
    ).toBe(ids.olena)
    expect((within(next).getByLabelText('Дата початку') as HTMLInputElement).value).toBe(
      '2026-12-07',
    )

    await userEvent.click(within(dialog).getByRole('button', { name: 'Пропустити' }))
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Запланувати наступну задачу' })).toBeNull(),
    )
    expect(api.calls.create).toEqual([])
  })

  it('«Зберегти» в окне создаёт задачу с той же привязкой и перечитывает метки сделок', async () => {
    const api = fakeTasksApi()
    const task = dealTask(api, { contactIds: [ids.otherContact], organizationId: null })
    const { form, invalidate } = await completeInForm(api, task)
    await userEvent.click(within(form).getByRole('button', { name: 'Зберегти' }))

    const dialog = await promptDialog()
    await within(dialog).findByRole('form', { name: 'Нова задача' })
    // Кнопки формы — в подвале окна, вне <form> (тикет crm-pipedrive-look/49).
    await userEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }))
    await waitFor(() => expect(api.calls.create).toHaveLength(1))
    expect(api.calls.create[0]).toMatchObject({
      typeId: ids.meeting,
      ownerId: ids.olena,
      startDate: '2026-12-07',
      startTime: null,
      dealId: ids.deal,
      contactIds: [ids.otherContact],
      organizationId: null,
    })
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Запланувати наступну задачу' })).toBeNull(),
    )
    const keys = invalidate.mock.calls.map((call) => JSON.stringify(call[0]?.queryKey))
    expect(keys).toContain(JSON.stringify(projectQueryKey(PROJECT, 'deals')))
    expect(keys).toContain(JSON.stringify(projectQueryKey(PROJECT, 'lists', 'deals')))
  })

  it('новая задача, сохранённая в окне сразу выполненной, открывает окно для неё', async () => {
    const api = fakeTasksApi()
    const task = dealTask(api)
    const { form } = await completeInForm(api, task)
    await userEvent.click(within(form).getByRole('button', { name: 'Зберегти' }))

    const dialog = await promptDialog()
    const next = await within(dialog).findByRole('form', { name: 'Нова задача' })
    await userEvent.click(within(next).getByRole('checkbox', { name: 'Позначити як виконане' }))
    await userEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }))
    await waitFor(() => expect(api.calls.complete).toHaveLength(2))
    const created = api.tasks.at(-1)
    expect(api.calls.complete[1]?.taskId).toBe(created?.id)
    // Окно первой задачи закрылось, окно второй — осталось.
    await new Promise((resolve) => setTimeout(resolve, 50))
    const again = await within(await promptDialog()).findByRole('form', { name: 'Нова задача' })
    expect(within(again).getByText('Курс англійської')).toBeTruthy()
    expect(api.calls.create).toHaveLength(1)
  })

  it('«виконано» из всплывающего окна метки следующей задачи тоже открывает окно', async () => {
    const api = fakeTasksApi()
    const task = dealTask(api, { startDate: '2026-12-01' })
    renderWithPrompt(
      api,
      <NextTaskBadge
        nextTask={{
          state: 'overdue',
          taskId: task.id,
          startDate: '2026-12-01',
          startTime: null,
          typeId: ids.meeting,
        }}
        projectId={PROJECT}
        currentUserId={ids.me}
        deal={{ id: ids.deal, title: 'Курс англійської' }}
      />,
    )
    await userEvent.click(screen.getByRole('button', { name: 'Наступна задача: прострочена' }))
    const popup = await screen.findByRole('dialog', { name: 'Наступна задача' })
    await userEvent.click(await within(popup).findByRole('checkbox', { name: 'Виконано' }))

    const dialog = await promptDialog()
    const next = await within(dialog).findByRole('form', { name: 'Нова задача' })
    expect(within(next).getByText('Курс англійської')).toBeTruthy()
    expect((within(next).getByLabelText('Дата початку') as HTMLInputElement).value).toBe(
      '2026-12-07',
    )
  })

  it('без привязки, при смене «Результату» выполненной задачи и с offerNext: false окна нет', async () => {
    const api = fakeTasksApi()
    const loose = fakeTask({ subject: 'Без привʼязки' })
    const done = dealTask(api, { doneAt: '2026-12-03T09:00:00.000Z' })
    const quiet = dealTask(api, { subject: 'Масово' })
    api.tasks.push(loose)

    renderWithPrompt(
      api,
      <>
        <CompleteButton taskId={loose.id} label="loose" />
        <CompleteButton taskId={quiet.id} label="quiet" offerNext={false} />
        <TaskForm projectId={PROJECT} currentUserId={ids.me} task={structuredClone(done)} />
      </>,
    )
    await userEvent.click(screen.getByRole('button', { name: 'loose' }))
    await userEvent.click(screen.getByRole('button', { name: 'quiet' }))
    await waitFor(() => expect(api.calls.complete).toHaveLength(2))

    const form = await screen.findByRole('form', { name: 'Змінити задачу' })
    await userEvent.selectOptions(
      within(form).getByRole('combobox', { name: 'Результат' }),
      'completed',
    )
    await userEvent.click(within(form).getByRole('button', { name: 'Зберегти' }))
    await waitFor(() => expect(api.calls.complete).toHaveLength(3))
    // Окно открылось бы сразу после ответа «виконано»: дать ему шанс появиться.
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(screen.queryByRole('dialog', { name: 'Запланувати наступну задачу' })).toBeNull()
  })
})
