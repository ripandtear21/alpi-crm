import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { I18nextProvider } from 'react-i18next'
import { describe, expect, it } from 'vitest'
import { createI18n, type Language } from '../../i18n/index.ts'
import { axeViolations } from '../filter-menu/axe.ts'
import {
  type FakeTasksApi,
  fakeTask,
  fakeTasksApi,
  FAKE_TASK_IDS as ids,
} from '../task-form/fake-tasks-api.ts'
import { TasksApiProvider } from '../task-form/tasks-api-context.tsx'
import { type FakeTimelineApi, fakeTimelineApi } from './fake-timeline-api.ts'
import { Timeline } from './timeline.tsx'
import type { TimelineItem } from './timeline-api.ts'

// Чипы «Історії» (тикет crm-pipedrive-look/33): порядок Pipedrive — «Усе», «Нотатки (N)»,
// «Задачі (N)», «Файли (N)», «Журнал змін»; числа приходят из первой страницы ленты (подставной
// клиент считает их, как API: заметки и файлы записи, выполненные задачи). Имена вымышленные.

function note(n: number): TimelineItem {
  const at = `2026-11-0${n}T10:00:00.000Z`
  return {
    kind: 'note',
    id: `00000000-0000-4000-9300-4000000000${String(n).padStart(2, '0')}`,
    occurredAt: at,
    actorId: ids.me,
    actorName: 'Я Менеджер',
    note: { text: `Нотатка ${n}`, truncated: false, updatedAt: at },
  }
}

const file: TimelineItem = {
  kind: 'file',
  id: '00000000-0000-4000-9300-400000000010',
  occurredAt: '2026-11-05T10:00:00.000Z',
  actorId: ids.me,
  actorName: 'Я Менеджер',
  file: { name: 'договір.pdf', url: null, contentType: 'application/pdf', size: 2048 },
}

const change: TimelineItem = {
  kind: 'change',
  id: '00000000-0000-4000-9300-400000000020',
  occurredAt: '2026-11-06T10:00:00.000Z',
  actorId: ids.me,
  actorName: 'Я Менеджер',
  change: { field: 'name', before: 'Старе', after: 'Нове' },
}

/** Задачи сделки: одна выполнена (в истории и в числе), одна открыта (только в «Фокусе»). */
function dealTasks(): FakeTasksApi {
  const tasks = fakeTasksApi()
  tasks.tasks.push(
    fakeTask({
      subject: 'Вже зроблено',
      dealId: ids.deal,
      startDate: '2026-11-01',
      doneAt: '2026-11-07T10:00:00.000Z',
      doneBy: ids.me,
    }),
    fakeTask({ subject: 'Ще попереду', dealId: ids.deal, startDate: '2026-12-20' }),
  )
  return tasks
}

function renderTimeline({
  items = [],
  tasks = fakeTasksApi(),
  language = 'uk',
}: {
  items?: TimelineItem[]
  tasks?: FakeTasksApi
  language?: Language
} = {}): FakeTimelineApi {
  const timeline = fakeTimelineApi(items, { tasks })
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
            canDeleteOthers={false}
          />
        </TasksApiProvider>
      </QueryClientProvider>
    </I18nextProvider>,
  )
  return timeline
}

const chipGroup = (language: Language = 'uk') =>
  screen.getByRole('tablist', {
    name: language === 'uk' ? 'Що показати в історії' : 'Что показать в истории',
  })

const chipNames = (language: Language = 'uk') =>
  within(chipGroup(language))
    .getAllByRole('tab')
    .map((chip) => chip.textContent)

describe('чипы «Історії»', () => {
  it('порядок Pipedrive со счётчиками: заметки, выполненные задачи, файлы; у журнала числа нет', async () => {
    renderTimeline({ items: [note(1), note(2), file, change], tasks: dealTasks() })
    await waitFor(() =>
      expect(chipNames()).toEqual(['Усе', 'Нотатки (2)', 'Задачі (1)', 'Файли (1)', 'Журнал змін']),
    )
  })

  it('ru: тот же порядок и счётчики на русском', async () => {
    renderTimeline({ items: [note(1), file], tasks: dealTasks(), language: 'ru' })
    await waitFor(() =>
      expect(chipNames('ru')).toEqual([
        'Все',
        'Заметки (1)',
        'Задачи (1)',
        'Файлы (1)',
        'Журнал изменений',
      ]),
    )
  })

  it('пустая запись — «(0)», как в Pipedrive', async () => {
    renderTimeline()
    await waitFor(() =>
      expect(chipNames()).toEqual(['Усе', 'Нотатки (0)', 'Задачі (0)', 'Файли (0)', 'Журнал змін']),
    )
  })

  it('добавление заметки увеличивает счётчик без перезагрузки', async () => {
    renderTimeline({ items: [note(1)] })
    await within(chipGroup()).findByRole('tab', { name: 'Нотатки (1)' })

    // Поле заметки — редактор с форматированием (тикет crm-pipedrive-look/45): contentEditable.
    const editor = screen.getByRole('textbox', { name: 'Текст нотатки' })
    editor.textContent = 'Передзвонити в понеділок'
    fireEvent.input(editor)
    fireEvent.click(screen.getByRole('button', { name: 'Зберегти нотатку' }))

    expect(await within(chipGroup()).findByRole('tab', { name: 'Нотатки (2)' })).toBeTruthy()
  })

  it('выбранный чип помечен, числа остаются на месте, список — только этого вида', async () => {
    const timeline = renderTimeline({
      items: [note(1), note(2), file, change],
      tasks: dealTasks(),
    })
    const notes = await within(chipGroup()).findByRole('tab', { name: 'Нотатки (2)' })
    // Страница фильтра «Нотатки» придёт, когда тест её отпустит: пока она грузится, чипы держат
    // прошлые числа.
    const page = timeline.page
    let release = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    timeline.page = async (...args) => {
      await held
      return page(...args)
    }
    await userEvent.click(notes)

    expect(notes.getAttribute('aria-selected')).toBe('true')
    await screen.findByText('Завантаження історії…')
    expect(chipNames()).toEqual(['Усе', 'Нотатки (2)', 'Задачі (1)', 'Файли (1)', 'Журнал змін'])
    release()
    const history = await screen.findByRole('list', { name: 'Історія' })
    await waitFor(() =>
      expect(
        within(history)
          .getAllByRole('article')
          .map((item) => item.getAttribute('aria-label')),
      ).toEqual(['Нотатка', 'Нотатка']),
    )
  })

  it('axe: «Історія» с чипами-счётчиками — без нарушений', async () => {
    renderTimeline({ items: [note(1), file, change], tasks: dealTasks() })
    // Сначала должны прийти числа: история без них прошла бы axe и так.
    await within(chipGroup()).findByRole('tab', { name: 'Нотатки (1)' })
    const section = chipGroup().closest('section') as Element
    expect(await axeViolations(section)).toEqual([])
  })
})
