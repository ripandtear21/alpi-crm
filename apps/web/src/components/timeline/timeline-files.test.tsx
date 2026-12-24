import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createI18n } from '../../i18n/index.ts'
import { axeViolations } from '../filter-menu/axe.ts'
import { type FakeTimelineApi, fakeTimelineApi } from './fake-timeline-api.ts'
import { Timeline } from './timeline.tsx'
import type { TimelineItem } from './timeline-api.ts'

// Файлы записи (тикет crm-deals/26): выбирается файл любого вида; у опасного — предупреждение
// рядом с названием, скачать его можно; картинка заметки, которую сервер картинкой не признал, в
// текст не встаёт. Данные вымышленные.

const DEAL = '0b6f1c1e-4c1a-4d6e-9a43-2f1f4f6c0a11'
const WARNING =
  'Обережно: такий файл може бути небезпечним. Відкривайте його, лише якщо знаєте, від кого він.'

let n = 0
function file(name: string, contentType: string): TimelineItem {
  n += 1
  return {
    kind: 'file',
    id: `00000000-0000-4000-9300-5000000000${String(n).padStart(2, '0')}`,
    occurredAt: `2026-12-${String(n).padStart(2, '0')}T10:00:00.000Z`,
    actorId: 'user-1',
    actorName: 'Власник',
    file: { name, url: null, contentType, size: 2048 },
  }
}

function renderTimeline(api: FakeTimelineApi) {
  render(
    <I18nextProvider i18n={createI18n('uk')}>
      <QueryClientProvider client={new QueryClient()}>
        <main>
          <Timeline
            api={api}
            projectId="project-1"
            entity="deals"
            id={DEAL}
            currentUserId="user-1"
            canWrite
            canDeleteOthers={false}
          />
        </main>
      </QueryClientProvider>
    </I18nextProvider>,
  )
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('файлы записи', () => {
  it('предупреждение — у страницы и неопознанного, у обычных файлов его нет; скачивается любой', async () => {
    const api = fakeTimelineApi([
      file('договір.pdf', 'application/pdf'),
      file('дзвінок.mp3', 'application/octet-stream'),
      file('сторінка.html', 'application/octet-stream'),
      file('фото.jpg', 'application/octet-stream'),
    ])
    const download = vi.spyOn(api, 'downloadFile')
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    renderTimeline(api)
    const list = await screen.findByRole('list', { name: 'Історія' })
    const button = (name: string) => within(list).getByRole('button', { name })
    for (const name of ['сторінка.html', 'фото.jpg']) {
      const describedBy = button(name).getAttribute('aria-describedby') ?? ''
      expect(document.getElementById(describedBy)?.textContent, name).toBe(WARNING)
    }
    for (const name of ['договір.pdf', 'дзвінок.mp3']) {
      expect(button(name).getAttribute('aria-describedby'), name).toBeNull()
    }
    expect(within(list).getAllByText(WARNING)).toHaveLength(2)
    fireEvent.click(button('сторінка.html'))
    await waitFor(() => expect(click).toHaveBeenCalledTimes(1))
    expect(download).toHaveBeenCalledTimes(1)
    expect((click.mock.contexts[0] as HTMLAnchorElement).download).toBe('сторінка.html')
    expect(await axeViolations(document.body)).toEqual([])
  })

  // Тикет crm-deals/23: файл-ссылка открывается на своём сайте, CRM его не скачивает.
  it('ссылка на внешний файл: название, сайт, новая вкладка; удаляется как файл', async () => {
    const link = {
      ...file('Програма курсу', ''),
      file: {
        name: 'Програма курсу',
        url: 'https://files.example.com/program.html?tab=1',
        contentType: null,
        size: null,
      },
    }
    const api = fakeTimelineApi([link])
    const download = vi.spyOn(api, 'downloadFile')
    renderTimeline(api)
    const list = await screen.findByRole('list', { name: 'Історія' })
    const shown = within(list).getByRole('link', { name: 'Програма курсу' })
    expect(shown.getAttribute('href')).toBe('https://files.example.com/program.html?tab=1')
    expect(shown.getAttribute('target')).toBe('_blank')
    expect(shown.getAttribute('rel')).toBe('noopener noreferrer')
    expect(within(list).getByText('files.example.com')).toBeTruthy()
    expect(within(list).queryByText(/KB|MB|NaN/)).toBeNull()
    expect(within(list).queryByText(WARNING)).toBeNull()
    expect(within(list).queryByRole('button', { name: 'Програма курсу' })).toBeNull()
    expect(within(list).getByRole('button', { name: 'Видалити файл' })).toBeTruthy()
    expect(download).not.toHaveBeenCalled()
    expect(await axeViolations(document.body)).toEqual([])
  })

  it('поле выбора файла вид не ограничивает; подсказка — только предел размера', async () => {
    const api = fakeTimelineApi([])
    renderTimeline(api)
    fireEvent.click(await screen.findByRole('tab', { name: 'Файл' }))
    const input = await screen.findByLabelText('Файл', { selector: 'input' })
    expect(input.getAttribute('accept')).toBeNull()
    expect(screen.getByText('Будь-який файл до 25 МБ.')).toBeTruthy()
    const zip = new File(['PK'], 'архів.zip', { type: 'application/zip' })
    fireEvent.change(input, { target: { files: [zip] } })
    await waitFor(() => expect(api.uploads).toEqual([zip]))
  })

  it('картинка заметки, которую сервер картинкой не признал, удаляется и в текст не встаёт', async () => {
    const api = fakeTimelineApi([])
    const added = '00000000-0000-4000-9300-500000000099'
    vi.spyOn(api, 'uploadFile').mockResolvedValue({
      id: added,
      contentType: 'application/octet-stream',
    })
    const remove = vi.spyOn(api, 'deleteFile')
    renderTimeline(api)
    const editor = await screen.findByRole('textbox', { name: 'Текст нотатки' })
    const fake = new File(['<html>'], 'фото.jpg', { type: 'image/jpeg' })
    fireEvent.paste(editor, {
      clipboardData: { files: [fake], getData: () => '' },
    })
    await screen.findByText('Не вдалося завантажити зображення «фото.jpg».')
    expect(remove).toHaveBeenCalledWith('project-1', 'deals', DEAL, added)
    expect(editor.querySelector('img')).toBeNull()
  })
})
