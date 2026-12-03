import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { I18nextProvider } from 'react-i18next'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createI18n, type Language } from '../../i18n/index.ts'
import { projectQueryKey } from '../project-switcher/current-project.tsx'
import {
  type FakeTasksApi,
  fakeTask,
  fakeTasksApi,
  FAKE_TASK_IDS as ids,
} from '../task-form/fake-tasks-api.ts'
import { TasksApiProvider } from '../task-form/tasks-api-context.tsx'
import { NextTaskBadge, type NextTaskLabel } from './next-task-badge.tsx'

// Метка следующей задачи (тикет crm-tasks/07): цвет по состоянию, окно ближайшей задачи с
// «Виконано» и «+ Заплануй задачу», задача вне охвата, сброс кэша канбана и списка.

const PROJECT = 'project-1'
const DEAL = { id: ids.deal, title: 'Курс англійської' }

function renderBadge(
  nextTask: NextTaskLabel | null,
  { api = fakeTasksApi(), language = 'uk' }: { api?: FakeTasksApi; language?: Language } = {},
) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const invalidate = vi.spyOn(queryClient, 'invalidateQueries')
  const view = render(
    <I18nextProvider i18n={createI18n(language)}>
      <QueryClientProvider client={queryClient}>
        <TasksApiProvider api={api}>
          <NextTaskBadge
            nextTask={nextTask}
            projectId={PROJECT}
            currentUserId={ids.me}
            deal={DEAL}
          />
        </TasksApiProvider>
      </QueryClientProvider>
    </I18nextProvider>,
  )
  return { api, invalidate, view }
}

/** Сброшен ли кэш канбана и списка сделок проекта. */
function dealLabelsInvalidated(invalidate: { mock: { calls: unknown[][] } }) {
  const keys = invalidate.mock.calls.map((call) =>
    JSON.stringify((call[0] as { queryKey?: unknown } | undefined)?.queryKey),
  )
  expect(keys).toContain(JSON.stringify(projectQueryKey(PROJECT, 'deals')))
  expect(keys).toContain(JSON.stringify(projectQueryKey(PROJECT, 'lists', 'deals')))
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('метка следующей задачи', () => {
  it.each([
    ['none', 'warn', 'Наступна задача: немає задач'],
    ['future', 'muted', 'Наступна задача: майбутня'],
    ['today', 'ok', 'Наступна задача: сьогодні'],
    ['overdue', 'danger', 'Наступна задача: прострочена'],
  ] as const)('состояние %s — цвет %s', (state, tone, name) => {
    renderBadge(
      state === 'none'
        ? { state }
        : { state, taskId: 'task-1', startDate: '2026-12-03', startTime: null, typeId: ids.call },
    )
    const badge = screen.getByRole('button', { name })
    expect(badge.getAttribute('data-state')).toBe(state)
    expect(badge.getAttribute('data-tone')).toBe(tone)
  })

  it('по-русски — подписи из ru', () => {
    renderBadge({ state: 'overdue', hidden: true }, { language: 'ru' })
    expect(screen.getByRole('button', { name: 'Следующая задача: просрочена' })).toBeTruthy()
  })

  it('значок — тип ближайшей задачи; у сделки без задач — ⚠', async () => {
    renderBadge({
      state: 'future',
      taskId: 'task-1',
      startDate: '2026-12-10',
      startTime: '10:00',
      typeId: ids.meeting,
    })
    const badge = screen.getByRole('button', { name: /Наступна задача/ })
    await waitFor(() => expect(badge.querySelector('[data-icon="meeting"]')).not.toBeNull())
  })

  it('у сделки без задач значок — ⚠', () => {
    renderBadge({ state: 'none' })
    expect(screen.getByRole('button', { name: /немає задач/ }).textContent).toBe('⚠')
  })

  it('у выигранной или проигранной сделки метки нет', () => {
    const { view } = renderBadge(null)
    expect(view.container.textContent).toBe('')
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('окно: тема и время ближайшей задачи, «Виконано» закрывает её и перечитывает метки', async () => {
    const api = fakeTasksApi()
    const task = fakeTask({
      subject: 'Передзвонити щодо оплати',
      startDate: '2026-12-01',
      startTime: '09:30',
      dealId: ids.deal,
    })
    api.tasks.push(task)
    const { invalidate } = renderBadge(
      {
        state: 'overdue',
        taskId: task.id,
        startDate: '2026-12-01',
        startTime: '09:30',
        typeId: ids.call,
      },
      { api },
    )
    await userEvent.click(screen.getByRole('button', { name: 'Наступна задача: прострочена' }))
    const dialog = await screen.findByRole('dialog', { name: 'Наступна задача' })
    expect(await within(dialog).findByText('Передзвонити щодо оплати')).toBeTruthy()
    expect(within(dialog).getByText(/09:30/)).toBeTruthy()

    await userEvent.click(within(dialog).getByRole('checkbox', { name: 'Виконано' }))
    await waitFor(() => expect(api.calls.complete).toEqual([{ taskId: task.id, result: null }]))
    await waitFor(() => dealLabelsInvalidated(invalidate))
  })

  it('«+ Заплануй задачу» открывает окно новой задачи со сделкой; после сохранения метки перечитываются', async () => {
    const { api, invalidate } = renderBadge({ state: 'none' })
    await userEvent.click(screen.getByRole('button', { name: 'Наступна задача: немає задач' }))
    const popup = await screen.findByRole('dialog', { name: 'Наступна задача' })
    expect(within(popup).getByText('Немає запланованих задач')).toBeTruthy()
    await userEvent.click(within(popup).getByRole('button', { name: '+ Заплануй задачу' }))

    const form = await screen.findByRole('form', { name: 'Нова задача' })
    await screen.findByRole('button', { name: 'Дзвінок' })
    await userEvent.click(within(form).getByRole('button', { name: 'Зберегти' }))
    await waitFor(() => expect(api.calls.create).toHaveLength(1))
    expect(api.calls.create[0]?.dealId).toBe(ids.deal)
    await waitFor(() => dealLabelsInvalidated(invalidate))
  })

  it('ближайшая задача вне охвата — «задача поза вашим охопленням», без темы и «Виконано»', async () => {
    renderBadge({ state: 'today', hidden: true })
    await userEvent.click(screen.getByRole('button', { name: 'Наступна задача: сьогодні' }))
    const dialog = await screen.findByRole('dialog', { name: 'Наступна задача' })
    expect(within(dialog).getByText('задача поза вашим охопленням')).toBeTruthy()
    expect(within(dialog).queryByRole('checkbox', { name: 'Виконано' })).toBeNull()
    // Запланировать свою задачу к сделке можно и так.
    expect(within(dialog).getByRole('button', { name: '+ Заплануй задачу' })).toBeTruthy()
  })
})
