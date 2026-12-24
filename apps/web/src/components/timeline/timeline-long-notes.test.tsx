import { NOTE_PREVIEW_LENGTH, sanitizeNoteHtml } from '@alpi/shared'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { I18nextProvider } from 'react-i18next'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createI18n } from '../../i18n/index.ts'
import { accessOf } from '../../routes/deals/$dealId/fake-deal-card-api.ts'
import { axeViolations } from '../filter-menu/axe.ts'
import { fakeTasksApi, FAKE_TASK_IDS as ids } from '../task-form/fake-tasks-api.ts'
import { TasksApiProvider } from '../task-form/tasks-api-context.tsx'
import { type FakeTimelineApi, fakeTimelineApi } from './fake-timeline-api.ts'
import { Focus } from './focus.tsx'
import { Timeline } from './timeline.tsx'
import { TimelineApiError, type TimelineItem } from './timeline-api.ts'

// Длинные заметки и таблицы в «Історії» и «Фокусі» (тикет crm-deals/24): начало и «Показати
// повністю», правка — только со всем текстом, таблица — в своём блоке прокрутки. Фейк API отдаёт
// ленту и закреплённые началом, как сервер (notePreview).

const NOTE_ID = '00000000-0000-4000-9300-600000000001'
const LONG = sanitizeNoteHtml(
  `<p>Початок розмови</p><p>${'слово '.repeat(NOTE_PREVIEW_LENGTH / 4)}</p><p>Кінець розмови</p>`,
)
const TABLE =
  '<table><tr><th colspan="2">Курс</th></tr><tr><td>Англійська</td><td>300 €</td></tr></table>'

function apiWith(text: string): FakeTimelineApi {
  const at = '2026-12-01T10:00:00.000Z'
  const item: TimelineItem = {
    kind: 'note',
    id: NOTE_ID,
    occurredAt: at,
    actorId: ids.me,
    actorName: 'Я Менеджер',
    note: { text, truncated: false, updatedAt: at },
  }
  return fakeTimelineApi([item])
}

function renderTimeline(api: FakeTimelineApi) {
  const props = { api, projectId: 'project-1', entity: 'deals', id: ids.deal } as const
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(
    <I18nextProvider i18n={createI18n('uk')}>
      <QueryClientProvider client={client}>
        <TasksApiProvider api={fakeTasksApi()}>
          <main>
            <Timeline
              {...props}
              currentUserId={ids.me}
              canWrite
              canDeleteOthers={false}
              focus={
                <Focus
                  {...props}
                  currentUserId={ids.me}
                  permissions={accessOf('admin', ids.me).permissions}
                />
              }
            />
          </main>
        </TasksApiProvider>
      </QueryClientProvider>
    </I18nextProvider>,
  )
  return client
}

const historyCard = async () => {
  const list = await screen.findByRole('list', { name: 'Історія' })
  return within(list).findByRole('article', { name: 'Нотатка' })
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('длинная заметка', () => {
  it('в ленте — начало; «Показати повністю» читает заметку один раз, «Згорнути» возвращает начало', async () => {
    const api = apiWith(LONG)
    const read = vi.spyOn(api, 'note')
    renderTimeline(api)
    const card = await historyCard()
    expect(card.textContent).toContain('Початок розмови')
    expect(card.textContent).not.toContain('Кінець розмови')
    expect(read).not.toHaveBeenCalled()

    const button = within(card).getByRole('button', { name: 'Показати повністю' })
    expect(button.getAttribute('aria-expanded')).toBe('false')
    await userEvent.click(button)
    await waitFor(() => expect(card.textContent).toContain('Кінець розмови'))
    expect(read).toHaveBeenCalledExactlyOnceWith('project-1', 'deals', ids.deal, NOTE_ID)

    const less = within(card).getByRole('button', { name: 'Згорнути' })
    expect(less.getAttribute('aria-expanded')).toBe('true')
    await userEvent.click(less)
    expect(card.textContent).not.toContain('Кінець розмови')
  })

  it('короткая — без кнопки', async () => {
    renderTimeline(apiWith('<p>Коротка</p>'))
    const card = await historyCard()
    expect(within(card).queryByRole('button', { name: 'Показати повністю' })).toBeNull()
  })

  it('весь текст не загрузился — сообщение, начало на месте; повтор загружает', async () => {
    const api = apiWith(LONG)
    vi.spyOn(api, 'note').mockRejectedValueOnce(new TimelineApiError(500, 'INTERNAL'))
    renderTimeline(api)
    const card = await historyCard()
    await userEvent.click(within(card).getByRole('button', { name: 'Показати повністю' }))
    expect((await within(card).findByRole('alert')).textContent).toBe(
      'Не вдалося завантажити повний текст нотатки.',
    )
    expect(card.textContent).toContain('Початок розмови')
    await userEvent.click(within(card).getByRole('button', { name: 'Показати повністю' }))
    await waitFor(() => expect(card.textContent).toContain('Кінець розмови'))
    expect(within(card).queryByRole('alert')).toBeNull()
  })

  it('«Змінити» открывает редактор со всем текстом: конец заметки не теряется', async () => {
    const api = apiWith(LONG)
    const update = vi.spyOn(api, 'updateNote')
    renderTimeline(api)
    const card = await historyCard()
    await userEvent.click(within(card).getByRole('button', { name: 'Змінити' }))
    const editor = await within(card).findByRole('textbox', { name: 'Текст нотатки' })
    expect(editor.textContent).toContain('Кінець розмови')
    await userEvent.click(within(card).getByRole('button', { name: 'Зберегти нотатку' }))
    await waitFor(() => expect(update).toHaveBeenCalled())
    expect(update.mock.lastCall?.[4]).toBe(LONG)
  })

  it('«Змінити», а текст не загрузился — редактора с началом нет, сохранять нечего', async () => {
    const api = apiWith(LONG)
    vi.spyOn(api, 'note').mockRejectedValue(new TimelineApiError(500, 'INTERNAL'))
    renderTimeline(api)
    const card = await historyCard()
    await userEvent.click(within(card).getByRole('button', { name: 'Змінити' }))
    await within(card).findByRole('alert')
    expect(within(card).queryByRole('textbox')).toBeNull()
    expect(within(card).queryByRole('button', { name: 'Зберегти нотатку' })).toBeNull()
    await userEvent.click(within(card).getByRole('button', { name: 'Скасувати' }))
    expect(card.textContent).toContain('Початок розмови')
  })

  // Перенос картинок Pipedrive меняет текст, а время правки — нет (convertNote).
  it.each([
    ['длинная, уже раскрытая', LONG, true],
    ['короткая', '<p>Коротка</p>', false],
  ])(
    'текст сменился без времени правки: %s — редактор открыт с новым',
    async (_name, text, expand) => {
      const api = apiWith(text)
      renderTimeline(api)
      const card = await historyCard()
      if (expand) {
        await userEvent.click(within(card).getByRole('button', { name: 'Показати повністю' }))
        await within(card).findByRole('button', { name: 'Згорнути' })
      }
      const item = api.items[0]
      if (item?.note) item.note.text = `${text}<p>Дописано на сервері</p>`
      await userEvent.click(within(card).getByRole('button', { name: 'Змінити' }))
      const editor = await within(card).findByRole('textbox', { name: 'Текст нотатки' })
      expect(editor.textContent).toContain('Дописано на сервері')
    },
  )

  it('весь текст уже читали, а свежий не загрузился — прежний в редактор не попадает', async () => {
    const api = apiWith(LONG)
    renderTimeline(api)
    const card = await historyCard()
    await userEvent.click(within(card).getByRole('button', { name: 'Показати повністю' }))
    await within(card).findByRole('button', { name: 'Згорнути' })
    vi.spyOn(api, 'note').mockRejectedValue(new TimelineApiError(500, 'INTERNAL'))
    await userEvent.click(within(card).getByRole('button', { name: 'Змінити' }))
    await within(card).findByRole('alert')
    expect(within(card).queryByRole('textbox')).toBeNull()
  })

  it('лента перечиталась с новым временем заметки — набранное в редакторе остаётся', async () => {
    const api = apiWith(LONG)
    const client = renderTimeline(api)
    const card = await historyCard()
    await userEvent.click(within(card).getByRole('button', { name: 'Змінити' }))
    const editor = await within(card).findByRole('textbox', { name: 'Текст нотатки' })
    editor.append('набране')
    const item = api.items[0]
    if (item?.note)
      item.note = { text: LONG, truncated: false, updatedAt: '2026-12-02T10:00:00.000Z' }
    await client.invalidateQueries()
    expect(within(card).getByRole('textbox', { name: 'Текст нотатки' })).toBe(editor)
    expect(editor.textContent).toContain('набране')
  })

  it('закреплённая в «Фокусі» — тоже начало, «Показати повністю» и правка всего текста', async () => {
    const api = apiWith(LONG)
    api.pinned.set(NOTE_ID, '2026-12-01T11:00:00.000Z')
    renderTimeline(api)
    const card = await screen.findByRole('article', { name: 'Закріплена нотатка' })
    expect(card.textContent).not.toContain('Кінець розмови')
    await userEvent.click(within(card).getByRole('button', { name: 'Показати повністю' }))
    await waitFor(() => expect(card.textContent).toContain('Кінець розмови'))
    await userEvent.click(within(card).getByRole('button', { name: 'Змінити' }))
    const editor = await within(card).findByRole('textbox', { name: 'Текст нотатки' })
    expect(editor.textContent).toContain('Кінець розмови')
  })
})

describe('таблица в заметке', () => {
  it('показана таблицей в блоке прокрутки, доступном с клавиатуры; axe без нарушений', async () => {
    renderTimeline(apiWith(TABLE))
    const card = await historyCard()
    const scroll = within(card).getByRole('group', { name: 'Таблиця' })
    expect(scroll.className).toBe('note-html__table')
    expect(scroll.tabIndex).toBe(0)
    const table = within(scroll).getByRole('table')
    expect([...table.querySelectorAll('tr')].map((row) => row.children.length)).toEqual([1, 2])
    expect(table.querySelector('th')?.colSpan).toBe(2)
    expect(await axeViolations(card)).toEqual([])
  })
})
