import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { I18nextProvider } from 'react-i18next'
import { describe, expect, it } from 'vitest'
import { createI18n, type Language } from '../../i18n/index.ts'
import {
  type FakeTasksApi,
  fakeTasksApi,
  FAKE_TASK_IDS as ids,
} from '../task-form/fake-tasks-api.ts'
import { TasksApiProvider } from '../task-form/tasks-api-context.tsx'
import { fakeTimelineApi } from './fake-timeline-api.ts'
import { Timeline } from './timeline.tsx'

// Вкладка «Задача» ленты карточки (тикет crm-tasks/05): вместо заглушки — форма задачи к этой
// записи; отказ API показан в форме текстом на языке интерфейса.

function renderTimeline(api: FakeTasksApi, language: Language = 'uk') {
  render(
    <I18nextProvider i18n={createI18n(language)}>
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <TasksApiProvider api={api}>
          <Timeline
            api={fakeTimelineApi([])}
            projectId="project-1"
            entity="deals"
            id={ids.deal}
            currentUserId={ids.me}
            canWrite
            canDeleteOthers={false}
          />
        </TasksApiProvider>
      </QueryClientProvider>
    </I18nextProvider>,
  )
}

describe('Вкладка «Задача» в ленте', () => {
  it('открывает форму задачи к сделке; заглушки нет', async () => {
    const api = fakeTasksApi()
    renderTimeline(api)
    await userEvent.click(screen.getByRole('tab', { name: 'Задача' }))

    const form = await screen.findByRole('form', { name: 'Нова задача' })
    expect(form).toBeTruthy()
    expect(await screen.findByText('Курс англійської')).toBeTruthy()
    expect(screen.queryByText(/з’являться разом із розділом задач/)).toBeNull()

    await screen.findByRole('button', { name: 'Дзвінок' })
    fireEvent.change(screen.getByLabelText('Дата початку'), { target: { value: '2026-12-10' } })
    await userEvent.click(screen.getByRole('button', { name: 'Зберегти' }))
    await waitFor(() => expect(api.calls.create).toHaveLength(1))
    expect(api.calls.create[0]).toMatchObject({ dealId: ids.deal, startDate: '2026-12-10' })
  })

  it.each([
    ['uk', 'Нова задача', 'Дата початку', 'Зберегти', 'Ви не можете призначити задачу'],
    ['ru', 'Новая задача', 'Дата начала', 'Сохранить', 'Вы не можете назначить задачу'],
  ] as const)(
    '%s: отказ 403 за охватом — понятный текст в форме',
    async (language, formName, dateLabel, saveLabel, text) => {
      const api = fakeTasksApi()
      api.failNextWith = { status: 403, code: 'PERMISSION_DENIED', path: 'ownerId' }
      renderTimeline(api, language)
      await userEvent.click(screen.getByRole('tab', { name: 'Задача' }))
      const form = await screen.findByRole('form', { name: formName })
      await screen.findByRole('button', { name: 'Дзвінок' })
      fireEvent.change(screen.getByLabelText(dateLabel), { target: { value: '2026-12-10' } })
      await userEvent.click(screen.getByRole('button', { name: saveLabel }))

      const alert = await within(form).findByRole('alert')
      expect(alert.textContent).toContain(text)
      expect(alert.textContent).not.toMatch(/PERMISSION_DENIED|403/)
    },
  )

  it('отказ 403 по сделке — свой текст', async () => {
    const api = fakeTasksApi()
    api.failNextWith = { status: 403, code: 'PERMISSION_DENIED', path: 'dealId' }
    renderTimeline(api)
    await userEvent.click(screen.getByRole('tab', { name: 'Задача' }))
    const form = await screen.findByRole('form', { name: 'Нова задача' })
    await screen.findByRole('button', { name: 'Дзвінок' })
    fireEvent.change(screen.getByLabelText('Дата початку'), { target: { value: '2026-12-10' } })
    await userEvent.click(screen.getByRole('button', { name: 'Зберегти' }))

    const alert = await within(form).findByRole('alert')
    expect(alert.textContent).toContain('Угода поза вашим охопленням')
  })
})
