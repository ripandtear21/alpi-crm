import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { I18nextProvider } from 'react-i18next'
import { describe, expect, it } from 'vitest'
import { createI18n, type Language } from '../../i18n/index.ts'
import { axeViolations } from '../filter-menu/axe.ts'
import { type FakeTimelineApi, fakeTimelineApi } from './fake-timeline-api.ts'
import { Timeline } from './timeline.tsx'
import type { TimelineItem } from './timeline-api.ts'

// Правка чужой заметки (тикет crm-deals/30): «Змінити» у чужой заметки есть только с правом
// «видаляти»; автор остаётся прежним, рядом — кто и когда изменил; прежний текст — в «Попередні
// версії». Имена вымышленные.

const ME = 'user-me'
const DEAL = '00000000-0000-4000-9000-000000000001'
const NOTE = '00000000-0000-4000-9300-000000000001'

function note(edited = false): TimelineItem {
  const at = '2026-11-02T10:00:00.000Z'
  return {
    kind: 'note',
    id: NOTE,
    occurredAt: at,
    actorId: 'user-olena',
    actorName: 'Олена Коваль',
    note: {
      text: '<p>Просить рахунок</p>',
      truncated: false,
      updatedAt: at,
      ...(edited ? { editedAt: at, editedByName: 'Арсен Тестовий' } : {}),
    },
  }
}

function renderTimeline(
  timeline: FakeTimelineApi,
  { canDeleteOthers = true, language = 'uk' as Language } = {},
) {
  timeline.actor = { id: ME, name: 'Я Керівник' }
  render(
    <I18nextProvider i18n={createI18n(language)}>
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <main>
          <Timeline
            api={timeline}
            projectId="project-1"
            entity="deals"
            id={DEAL}
            currentUserId={ME}
            canWrite
            canDeleteOthers={canDeleteOthers}
          />
        </main>
      </QueryClientProvider>
    </I18nextProvider>,
  )
}

const card = async (text: string) =>
  (await screen.findByText(text)).closest('article') as HTMLElement

describe('изменённая заметка', () => {
  it('чужая с правом «видаляти»: «Змінити» сохраняет текст, автор прежний, рядом — «Змінив…»', async () => {
    const timeline = fakeTimelineApi([note()])
    renderTimeline(timeline)
    const before = await card('Просить рахунок')
    expect(within(before).queryByText(/Змінив/)).toBeNull()
    expect(within(before).queryByRole('button', { name: 'Попередні версії' })).toBeNull()

    await userEvent.click(within(before).getByRole('button', { name: 'Змінити' }))
    const form = await screen.findByRole('form', { name: 'Змінити' })
    const editor = within(form).getByRole('textbox', { name: 'Текст нотатки' })
    editor.textContent = 'Рахунок надіслано'
    fireEvent.input(editor)
    await userEvent.click(within(form).getByRole('button', { name: 'Зберегти нотатку' }))

    const after = await card('Рахунок надіслано')
    expect(within(after).getByText('Олена Коваль')).toBeTruthy()
    expect(within(after).getByText(/^Змінив Я Керівник, /)).toBeTruthy()
    expect(timeline.versions.get(NOTE)).toMatchObject([
      { text: '<p>Просить рахунок</p>', changedByName: 'Я Керівник' },
    ])
  })

  it('автор и редактор рядом; версии открываются и закрываются, без нарушений доступности', async () => {
    const timeline = fakeTimelineApi([note()])
    await timeline.updateNote('project-1', 'deals', DEAL, NOTE, '<p>Рахунок надіслано</p>')
    renderTimeline(timeline)
    const article = await card('Рахунок надіслано')
    expect(within(article).getByText('Олена Коваль')).toBeTruthy()
    expect(within(article).getByText(/^Змінив Власник, /)).toBeTruthy()

    const toggle = within(article).getByRole('button', { name: 'Попередні версії' })
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    await userEvent.click(toggle)
    const versions = await within(article).findByRole('list', { name: 'Попередні версії' })
    expect(within(versions).getByText('Просить рахунок')).toBeTruthy()
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(await axeViolations(article)).toEqual([])
    await userEvent.click(toggle)
    await waitFor(() =>
      expect(within(article).queryByRole('list', { name: 'Попередні версії' })).toBeNull(),
    )
  })

  it('без права «видаляти» чужую не изменить, но кто и когда её менял — видно; тексты и по-русски', async () => {
    renderTimeline(fakeTimelineApi([note(true)]), { canDeleteOthers: false, language: 'ru' })
    const article = await card('Просить рахунок')
    expect(within(article).getByText(/^Изменил Арсен Тестовий, /)).toBeTruthy()
    expect(within(article).getByRole('button', { name: 'Предыдущие версии' })).toBeTruthy()
    expect(within(article).queryByRole('button', { name: 'Изменить' })).toBeNull()
  })
})
