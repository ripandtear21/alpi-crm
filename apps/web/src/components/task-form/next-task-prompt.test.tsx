import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { type ReactNode, useState } from 'react'
import { I18nextProvider } from 'react-i18next'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type FakePreferencesApi, fakePreferencesApi } from '../../format/fake-preferences-api.ts'
import { FormatProvider } from '../../format/format-provider.tsx'
import type { PreferencesApi } from '../../format/preferences-api.ts'
import { createI18n } from '../../i18n/index.ts'
import { Dialog } from '../../ui/dialog.tsx'
import { NextTaskBadge } from '../next-task/next-task-badge.tsx'
import { projectQueryKey } from '../project-switcher/current-project.tsx'
import {
  type FakeTasksApi,
  fakeTask,
  fakeTasksApi,
  FAKE_TASK_IDS as ids,
} from './fake-tasks-api.ts'
import { NextTaskPromptProvider } from './next-task-prompt.tsx'
import { addMonths, addWorkingDays, nextWorkingDay } from './task-draft.ts'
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

/** `preferences` — личные настройки; без них — умолчания, сервер о них не спрашивают. */
function renderWithPrompt(api: FakeTasksApi, children: ReactNode, preferences?: PreferencesApi) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const invalidate = vi.spyOn(queryClient, 'invalidateQueries')
  render(
    <I18nextProvider i18n={createI18n('uk')}>
      <QueryClientProvider client={queryClient}>
        <FormatProvider api={preferences} userId={ids.me} projectId={PROJECT}>
          <TasksApiProvider api={api}>
            <NextTaskPromptProvider>{children}</NextTaskPromptProvider>
          </TasksApiProvider>
        </FormatProvider>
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

/** Окно экрана: `open` — уже открыто; кнопка «other» открывает его. */
function OtherWindow({ open = false, children }: { open?: boolean; children?: ReactNode }) {
  const [shown, setShown] = useState(open)
  return (
    <>
      <button type="button" onClick={() => setShown(true)}>
        other
      </button>
      <Dialog open={shown} onClose={() => setShown(false)} title="Інше вікно">
        {children}
      </Dialog>
    </>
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

  it('0, 1 и 5 рабочих дней — через выходные', () => {
    expect(addWorkingDays('2026-12-04', 0)).toBe('2026-12-04')
    // «Сегодня» — сегодня и в выходной.
    expect(addWorkingDays('2026-12-05', 0)).toBe('2026-12-05')
    expect(addWorkingDays('2026-12-04', 1)).toBe('2026-12-07')
    expect(addWorkingDays('2026-12-04', 5)).toBe('2026-12-11')
    expect(addWorkingDays('2026-12-05', 5)).toBe('2026-12-11')
    expect(addWorkingDays('2026-12-02', 5)).toBe('2026-12-09')
    expect(addWorkingDays('2026-12-04', 30)).toBe('2027-01-15')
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

describe('личная настройка окна (тикет crm-tasks/20)', () => {
  const OFF = 'Більше не показувати'
  const noPrompt = () =>
    expect(screen.queryByRole('dialog', { name: 'Запланувати наступну задачу' })).toBeNull()
  const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 50)))

  /** Две задачи сделки с кнопками «виконано» A и B. */
  function renderTwo(preferences: PreferencesApi) {
    const api = fakeTasksApi()
    const first = dealTask(api, { typeId: ids.call })
    const second = dealTask(api)
    renderWithPrompt(
      api,
      <>
        <CompleteButton taskId={first.id} label="A" />
        <CompleteButton taskId={second.id} label="B" />
      </>,
      preferences,
    )
    return api
  }

  /** «Виконано» задачи `label`; ответ — окно с загруженной формой. */
  async function openPrompt(label = 'A') {
    fireEvent.click(screen.getByText(label))
    const dialog = await promptDialog()
    const form = await within(dialog).findByRole('form', { name: 'Нова задача' })
    return { dialog, form }
  }

  const startDate = (form: HTMLElement) =>
    (within(form).getByLabelText('Дата початку') as HTMLInputElement).value

  it.each([
    [0, '2026-12-04'],
    [1, '2026-12-07'],
    [5, '2026-12-11'],
  ])('срок %i рабочих дней в пятницу — %s, и его можно изменить', async (nextTaskDays, date) => {
    const api = renderTwo(fakePreferencesApi({ nextTaskDays }))
    const { dialog, form } = await openPrompt()
    expect(startDate(form)).toBe(date)
    fireEvent.change(within(form).getByLabelText('Дата початку'), {
      target: { value: '2026-12-20' },
    })
    await userEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }))
    await waitFor(() => expect(api.calls.create).toHaveLength(1))
    expect(api.calls.create[0]?.startDate).toBe('2026-12-20')
  })

  it('изменили на другом устройстве — действует на следующем же «виконано»', async () => {
    const preferences = fakePreferencesApi()
    const api = renderTwo(preferences)
    const { dialog, form } = await openPrompt()
    expect(startDate(form)).toBe('2026-12-07')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Пропустити' }))

    preferences.saved = { ...preferences.saved, nextTaskDays: 0 }
    const next = await openPrompt('B')
    expect(startDate(next.form)).toBe('2026-12-04')
    await userEvent.click(within(next.dialog).getByRole('button', { name: 'Пропустити' }))

    preferences.saved = { ...preferences.saved, nextTaskPrompt: false }
    fireEvent.click(screen.getByText('A'))
    await waitFor(() => expect(api.calls.complete).toHaveLength(3))
    await settle()
    noPrompt()
  })

  it('сервер настроек отказал — прежние значения, окно есть', async () => {
    const preferences = fakePreferencesApi({ nextTaskDays: 5 })
    renderTwo(preferences)
    await waitFor(() => expect(preferences.reads).toHaveLength(1))
    await settle()
    preferences.get = () => Promise.reject(new Error('503'))
    const { form } = await openPrompt()
    expect(startDate(form)).toBe('2026-12-11')
  })

  it.each([
    ['по порядку', 0, 1],
    ['в обратном порядке', 1, 0],
  ])('два «виконано» подряд, ответы %s — окно последнего', async (_order, first, second) => {
    const preferences = fakePreferencesApi()
    const answers: (() => void)[] = []
    const held: PreferencesApi = {
      ...preferences,
      get: async (projectId) => {
        const answer = await preferences.get(projectId)
        if (preferences.reads.length > 1) {
          await new Promise<void>((resolve) => answers.push(resolve))
        }
        return answer
      },
    }
    renderTwo(held)
    await settle()
    fireEvent.click(screen.getByText('A'))
    await waitFor(() => expect(answers).toHaveLength(1))
    fireEvent.click(screen.getByText('B'))
    await waitFor(() => expect(answers).toHaveLength(2))
    await act(async () => answers[first]?.())
    await settle()
    await act(async () => answers[second]?.())
    await settle()
    const form = await within(await promptDialog()).findByRole('form', { name: 'Нова задача' })
    await settle()
    expect(within(form).getByRole('button', { name: 'Зустріч' }).getAttribute('aria-pressed')).toBe(
      'true',
    )
  })

  it('«Більше не показувати»: ничего не введено — окно закрывается и больше не открывается', async () => {
    const preferences = fakePreferencesApi({ nextTaskDays: 5 })
    const api = renderTwo(preferences)
    const { dialog } = await openPrompt()
    const button = within(dialog).getByRole('button', { name: OFF })
    // Где включить обратно — видно до нажатия.
    expect(
      document.getElementById(button.getAttribute('aria-describedby') ?? '')?.textContent,
    ).toBe('Увімкнути знову: «Профіль» → «Особисті налаштування».')
    await userEvent.click(button)
    await waitFor(noPrompt)
    expect(preferences.updates).toEqual([{ nextTaskPrompt: false }])
    expect(preferences.saved).toMatchObject({ nextTaskPrompt: false, nextTaskDays: 5 })

    fireEvent.click(screen.getByText('B'))
    await waitFor(() => expect(api.calls.complete).toHaveLength(2))
    await settle()
    noPrompt()
    expect(api.calls.create).toEqual([])
  })

  const EDITS: [string, (form: HTMLElement) => void][] = [
    [
      'тему',
      (form) =>
        fireEvent.change(within(form).getByLabelText('Тема'), { target: { value: 'Дзвінок' } }),
    ],
    ['тип', (form) => fireEvent.click(within(form).getByRole('button', { name: 'Дзвінок' }))],
    [
      'поиск контакта',
      (form) =>
        fireEvent.input(within(form).getByRole('combobox', { name: 'Знайти людину' }), {
          target: { value: 'Оле' },
        }),
    ],
  ]
  it.each(EDITS)(
    'уже ввели %s — после выключения окно с введённым остаётся',
    async (_what, edit) => {
      const preferences = fakePreferencesApi()
      const api = renderTwo(preferences)
      const { dialog, form } = await openPrompt('B')
      edit(form)
      await userEvent.click(within(dialog).getByRole('button', { name: OFF }))
      expect(
        await within(dialog).findByText(
          'Вікно більше не з’являтиметься. Увімкнути знову: «Профіль» → «Особисті налаштування».',
        ),
      ).toBe(document.activeElement)
      await settle()
      expect(form.isConnected).toBe(true)
      expect(within(dialog).queryByRole('button', { name: OFF })).toBeNull()
      expect(preferences.saved.nextTaskPrompt).toBe(false)
      await userEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }))
      await waitFor(() => expect(api.calls.create).toHaveLength(1))
      await waitFor(noPrompt)
    },
  )

  it('начали заполнять, пока настройка сохранялась, — окно остаётся', async () => {
    const preferences = fakePreferencesApi()
    let answer = () => {}
    const slow: PreferencesApi = {
      get: preferences.get,
      update: async (change, projectId) => {
        await new Promise<void>((resolve) => {
          answer = resolve
        })
        return preferences.update(change, projectId)
      },
    }
    renderTwo(slow)
    const { dialog, form } = await openPrompt()
    await userEvent.click(within(dialog).getByRole('button', { name: OFF }))
    const subject = within(form).getByLabelText('Тема') as HTMLInputElement
    await userEvent.type(subject, 'Нагадати')
    await act(async () => answer())
    await settle()
    expect(subject.isConnected && subject.value).toBe('Нагадати')
    expect(document.activeElement).toBe(subject)
  })

  it('сразу отправили форму, а сервер отказал — окно с ошибкой остаётся', async () => {
    const preferences = fakePreferencesApi()
    let answer = () => {}
    const api = renderTwo({
      get: preferences.get,
      update: async (change, projectId) => {
        await new Promise<void>((resolve) => {
          answer = resolve
        })
        return preferences.update(change, projectId)
      },
    })
    const { dialog, form } = await openPrompt()
    await userEvent.click(within(dialog).getByRole('button', { name: OFF }))
    api.failNextWith = { status: 503, code: 'UNAVAILABLE' }
    await userEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }))
    expect(await within(form).findByRole('alert')).toBeTruthy()
    await act(async () => answer())
    await settle()
    expect(form.isConnected).toBe(true)
    expect(within(form).getByRole('alert')).toBeTruthy()

    await userEvent.click(within(dialog).getByRole('button', { name: 'Зберегти' }))
    await waitFor(noPrompt)
    expect(preferences.saved.nextTaskPrompt).toBe(false)
  })

  /** Ответ на вопрос «показывать ли окно» ждёт `release()`. */
  function renderWaiting(children: (complete: ReactNode) => ReactNode) {
    const preferences = fakePreferencesApi()
    const api = fakeTasksApi()
    const task = dealTask(api)
    renderWithPrompt(api, children(<CompleteButton taskId={task.id} label="A" />), preferences)
    return {
      complete: async () => {
        await settle()
        preferences.hold()
        fireEvent.click(screen.getByText('A'))
        await waitFor(() => expect(preferences.reads).toHaveLength(2))
      },
      release: async () => {
        await act(async () => preferences.release())
        await settle()
      },
    }
  }

  it('пока ждали сервер, открыли другое окно — своё поверх не ставим', async () => {
    const { complete, release } = renderWaiting((button) => (
      <>
        {button}
        <OtherWindow />
      </>
    ))
    await complete()
    fireEvent.click(screen.getByText('other'))
    await screen.findByRole('dialog', { name: 'Інше вікно' })
    await release()
    noPrompt()
  })

  it('«виконано» нажали в уже открытом окне — своё открывается', async () => {
    const { complete, release } = renderWaiting((button) => (
      <OtherWindow open>{button}</OtherWindow>
    ))
    await complete()
    await release()
    expect(await promptDialog()).toBeTruthy()
  })

  it('сервер не сохранил — окно остаётся с сообщением, в этой вкладке выключено', async () => {
    const preferences: FakePreferencesApi = fakePreferencesApi()
    const api = renderTwo({
      get: preferences.get,
      update: () => Promise.reject(new Error('503')),
    })
    const { dialog } = await openPrompt()
    await userEvent.click(within(dialog).getByRole('button', { name: OFF }))
    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      'Не вдалося зберегти. Вікно вимкнено лише до перезавантаження сторінки.',
    )
    expect(within(dialog).getByRole('button', { name: OFF })).toBeTruthy()
    await userEvent.click(within(dialog).getByRole('button', { name: 'Пропустити' }))
    fireEvent.click(screen.getByText('B'))
    await waitFor(() => expect(api.calls.complete).toHaveLength(2))
    await settle()
    noPrompt()
  })
})
