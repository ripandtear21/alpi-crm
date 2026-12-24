import type { RolePermissions } from '@alpi/shared'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { I18nextProvider } from 'react-i18next'
import { describe, expect, it } from 'vitest'
import { createI18n, type Language } from '../../i18n/index.ts'
import { accessOf } from '../../routes/deals/$dealId/fake-deal-card-api.ts'
import {
  type FakeTasksApi,
  fakeTask,
  fakeTasksApi,
  FAKE_TASK_IDS as ids,
} from '../task-form/fake-tasks-api.ts'
import { todayIso } from '../task-form/task-draft.ts'
import { TasksApiProvider } from '../task-form/tasks-api-context.tsx'
import { type FakeTimelineApi, fakeTimelineApi } from './fake-timeline-api.ts'
import { Focus } from './focus.tsx'
import { Timeline } from './timeline.tsx'

// Блок «Фокус» над историей ленты сделки и записи `task` в истории (тикет crm-tasks/06):
// подставные клиенты задач и ленты делят одни задачи — «виконано» через клиент задач сразу видно и
// в «Фокусе», и в истории. Даты — от сегодняшнего дня по часам браузера. Имена вымышленные.

/** День через `days` дней от сегодня, YYYY-MM-DD. */
function dayFromToday(days: number): string {
  const date = new Date()
  date.setDate(date.getDate() + days)
  return todayIso(date)
}

function permissionsOf(role: 'admin' | 'manager', change?: (p: RolePermissions) => void) {
  const { permissions } = accessOf(role, ids.me)
  change?.(permissions)
  return permissions
}

function renderDeal({
  tasks = fakeTasksApi(),
  timeline = fakeTimelineApi([], { tasks }),
  permissions = permissionsOf('admin'),
  language = 'uk',
}: {
  tasks?: FakeTasksApi
  timeline?: FakeTimelineApi
  permissions?: RolePermissions
  language?: Language
} = {}) {
  render(
    <I18nextProvider i18n={createI18n(language)}>
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <TasksApiProvider api={tasks}>
          <Timeline
            api={timeline}
            projectId="project-1"
            entity="deals"
            id={ids.deal}
            currentUserId={ids.me}
            canWrite
            canDeleteOthers
            focus={
              <Focus
                api={timeline}
                projectId="project-1"
                entity="deals"
                id={ids.deal}
                currentUserId={ids.me}
                permissions={permissions}
              />
            }
          />
        </TasksApiProvider>
      </QueryClientProvider>
    </I18nextProvider>,
  )
  return { tasks, timeline }
}

/** Задачи сделки: будущая (Олена), просроченная, сегодняшняя на день; выполненная и чужая. */
function dealTasks(): FakeTasksApi {
  const tasks = fakeTasksApi()
  tasks.tasks.push(
    fakeTask({
      subject: 'Відправити договір',
      dealId: ids.deal,
      startDate: dayFromToday(5),
      startTime: '09:00',
      endTime: '09:30',
      ownerId: ids.olena,
    }),
    fakeTask({
      subject: 'Передзвонити',
      dealId: ids.deal,
      startDate: dayFromToday(-1),
      startTime: '15:00',
      endTime: '15:15',
    }),
    fakeTask({
      subject: 'Зустріч у школі',
      typeId: ids.meeting,
      dealId: ids.deal,
      startDate: dayFromToday(0),
    }),
    fakeTask({
      subject: 'Вже зроблено',
      dealId: ids.deal,
      startDate: dayFromToday(-2),
      doneAt: '2026-12-01T10:00:00.000Z',
      doneBy: ids.me,
    }),
    fakeTask({ subject: 'Інша угода', dealId: null, startDate: dayFromToday(0) }),
  )
  return tasks
}

const focusRegion = () => screen.findByRole('region', { name: 'Фокус' })

async function focusItems(): Promise<HTMLElement[]> {
  const region = await focusRegion()
  return within(region).findAllByRole('listitem')
}

describe('«Фокус» на карточке сделки', () => {
  it('невыполненные задачи записи — по времени: значок типа, дата, просроченная и сегодняшняя помечены, ответственный', async () => {
    renderDeal({ tasks: dealTasks() })
    const items = await focusItems()
    const subjects = ['Передзвонити', 'Зустріч у школі', 'Відправити договір']
    expect(items.map((item) => subjects.find((s) => item.textContent?.includes(s)))).toEqual(
      subjects,
    )
    const [overdue, today, future] = items as [HTMLElement, HTMLElement, HTMLElement]
    expect(overdue.querySelector('[data-due]')?.getAttribute('data-due')).toBe('overdue')
    expect(today.querySelector('[data-due]')?.getAttribute('data-due')).toBe('today')
    expect(future.querySelector('[data-due]')?.getAttribute('data-due')).toBe('future')
    expect(overdue.textContent).toContain('15:00')
    // Типы и ответственные приходят вторыми запросами.
    await waitFor(() => expect(today.querySelector('svg[data-icon="meeting"]')).toBeTruthy())
    await waitFor(() => expect(future.textContent).toContain('Олена Колега'))
    expect(overdue.textContent).toContain('Я Менеджер')
    const region = await focusRegion()
    expect(within(region).queryByText('Вже зроблено')).toBeNull()
    expect(within(region).queryByText('Інша угода')).toBeNull()
  })

  it('задача без даты — «Без дати», не просрочена (тикет crm-tasks/16)', async () => {
    const tasks = fakeTasksApi()
    tasks.tasks.push(fakeTask({ subject: 'Колись', dealId: ids.deal, startDate: null }))
    renderDeal({ tasks })
    const [item] = await focusItems()
    const when = item?.querySelector('[data-due]')
    expect(when?.getAttribute('data-due')).toBe('undated')
    expect(when?.textContent).toBe('Без дати')
  })

  it('отметка «виконано» убирает задачу из «Фокуса» и добавляет запись в историю', async () => {
    const { tasks } = renderDeal({ tasks: dealTasks() })
    const region = await focusRegion()
    await within(region).findByText('Передзвонити')
    await userEvent.click(
      within(region).getByRole('checkbox', { name: 'Позначити виконаною: Передзвонити' }),
    )

    await waitFor(() => expect(tasks.calls.complete).toHaveLength(1))
    await waitFor(() => expect(within(region).queryByText('Передзвонити')).toBeNull())
    const history = screen.getByRole('list', { name: 'Історія' })
    const record = (await within(history).findByText('Передзвонити')).closest('li')
    expect(record?.textContent).toContain('Виконано')
  })

  it('фильтр «Задачі» показывает в истории только задачи: выполненные с результатом и удалённые', async () => {
    const tasks = dealTasks()
    const done = tasks.tasks.find((task) => task.subject === 'Вже зроблено')
    if (done) done.result = 'connected'
    const timeline = fakeTimelineApi(
      [
        {
          kind: 'note',
          id: '00000000-0000-4000-9300-0000000000aa',
          occurredAt: '2026-12-02T10:00:00.000Z',
          actorId: ids.me,
          actorName: 'Я Менеджер',
          note: {
            text: 'Нотатка про угоду',
            truncated: false,
            updatedAt: '2026-12-02T10:00:00.000Z',
          },
        },
      ],
      { tasks },
    )
    renderDeal({ tasks, timeline })
    await userEvent.click(await screen.findByRole('tab', { name: 'Задачі (1)' }))

    const history = await screen.findByRole('list', { name: 'Історія' })
    await within(history).findByText('Вже зроблено')
    expect(within(history).queryByText('Нотатка про угоду')).toBeNull()
    const record = within(history).getByText('Вже зроблено').closest('li')
    expect(record?.textContent).toContain('Підключено')
    expect(record?.textContent).toContain('Я Менеджер')
  })

  it('пусто — «Немає запланованих задач»; «+ Заплануй задачу» открывает окно новой задачи к записи', async () => {
    renderDeal()
    const region = await focusRegion()
    await within(region).findByText('Немає запланованих задач')
    await userEvent.click(within(region).getByRole('button', { name: '+ Заплануй задачу' }))
    const dialog = await screen.findByRole('dialog', { name: 'Нова задача' })
    expect(await within(dialog).findByText('Курс англійської')).toBeTruthy()
  })

  it('клик по задаче открывает окно её изменения', async () => {
    renderDeal({ tasks: dealTasks() })
    const region = await focusRegion()
    await userEvent.click(await within(region).findByRole('button', { name: 'Передзвонити' }))
    const dialog = await screen.findByRole('dialog', { name: 'Змінити задачу' })
    expect(dialog).toBeTruthy()
  })

  it('меню — «Видалити»: задача уходит из «Фокуса», в истории — запись об удалении', async () => {
    const { timeline } = renderDeal({ tasks: dealTasks() })
    const region = await focusRegion()
    await within(region).findByText('Передзвонити')
    await userEvent.click(
      within(region).getByRole('button', { name: 'Дії із задачею: Передзвонити' }),
    )
    await userEvent.click(screen.getByRole('menuitem', { name: 'Видалити' }))

    await waitFor(() => expect(timeline.calls.deleteTask).toHaveLength(1))
    await waitFor(() => expect(within(region).queryByText('Передзвонити')).toBeNull())
    const history = screen.getByRole('list', { name: 'Історія' })
    const record = (await within(history).findByText('Передзвонити')).closest('li')
    expect(record?.textContent).toContain('Видалено')
  })

  it('без права «задачі: видаляти» меню удаления нет', async () => {
    renderDeal({ tasks: dealTasks(), permissions: permissionsOf('manager') })
    const region = await focusRegion()
    await within(region).findByText('Передзвонити')
    expect(within(region).queryByRole('button', { name: /Дії із задачею/ })).toBeNull()
  })

  it('без права «задачі: переглядати» блока нет', async () => {
    renderDeal({
      tasks: dealTasks(),
      permissions: permissionsOf('manager', (p) => {
        p.actions.tasks = []
      }),
    })
    await screen.findByRole('heading', { name: 'Історія' })
    expect(screen.queryByRole('region', { name: 'Фокус' })).toBeNull()
  })

  it('ru: заголовок и пустой блок по-русски', async () => {
    renderDeal({ language: 'ru' })
    const region = await screen.findByRole('region', { name: 'Фокус' })
    expect(await within(region).findByText('Нет запланированных задач')).toBeTruthy()
    expect(within(region).getByRole('button', { name: '+ Запланируйте задачу' })).toBeTruthy()
  })
})
