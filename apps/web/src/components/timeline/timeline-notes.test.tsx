import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { I18nextProvider } from 'react-i18next'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createI18n } from '../../i18n/index.ts'
import { axeViolations } from '../filter-menu/axe.ts'
import { type FakeTimelineApi, fakeTimelineApi } from './fake-timeline-api.ts'
import { Timeline } from './timeline.tsx'
import { TimelineApiError, type TimelineItem } from './timeline-api.ts'

// Заметки с форматированием в «Історії» (тикет crm-pipedrive-look/45): текст из API показывается
// форматированным после второй очистки на клиенте; ссылки — в новой вкладке с rel="noopener
// noreferrer nofollow"; подложенный мимо сервера <img onerror> не исполняется и не показывается;
// картинка файла CRM — превью, нажатие открывает файл в новой вкладке; внешний адрес картинки
// браузер не запрашивает; удалённый файл — «Зображення недоступне». Поле заметки — редактор.

const DEAL = '0b6f1c1e-4c1a-4d6e-9a43-2f1f4f6c0a11'
const FILE = '5d2e7a90-1b3c-4f5e-8a7b-9c0d1e2f3a4b'
const GONE = '7e8f9a0b-1c2d-4e3f-8a5b-6c7d8e9f0a1b'
const OURS = `/v1/deals/${DEAL}/files/${FILE}`
const DELETED = `/v1/deals/${DEAL}/files/${GONE}`

let n = 0
function note(text: string): TimelineItem {
  n += 1
  const at = `2026-11-${String(n).padStart(2, '0')}T10:00:00.000Z`
  return {
    kind: 'note',
    id: `00000000-0000-4000-9300-4000000000${String(n).padStart(2, '0')}`,
    occurredAt: at,
    actorId: 'user-1',
    actorName: 'Власник',
    note: { text, truncated: false, updatedAt: at },
  }
}

/** Фейк API, у которого файл FILE — PNG, остальные — 404 (удалён). */
function apiWith(items: TimelineItem[]): FakeTimelineApi {
  const api = fakeTimelineApi(items)
  api.downloadFile = async (_projectId, _entity, _id, fileId) => {
    if (fileId !== FILE) throw new TimelineApiError(404, 'FILE_NOT_FOUND')
    return new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: 'image/png' })
  }
  return api
}

function renderTimeline(api: FakeTimelineApi, canWrite = false) {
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
            canWrite={canWrite}
            canDeleteOthers={false}
          />
        </main>
      </QueryClientProvider>
    </I18nextProvider>,
  )
}

/** Карточка заметки «Історії» по её тексту. */
async function noteCard(text: string): Promise<HTMLElement> {
  const list = await screen.findByRole('list', { name: 'Історія' })
  const found = within(list)
    .getAllByRole('article', { name: 'Нотатка' })
    .find((card) => card.textContent?.includes(text))
  if (!found) throw new Error(`нет заметки «${text}»`)
  return found
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('заметки с форматированием в «Історії»', () => {
  it('жирный, список и ссылка — форматированными; ссылка — новая вкладка, rel', async () => {
    renderTimeline(
      apiWith([
        note(
          '<p><b>Важливо</b>: <a href="https://example.com/ціни">ціни</a></p><ul><li>перший</li><li>другий</li></ul>',
        ),
      ]),
    )
    const card = await noteCard('Важливо')
    expect(card.querySelector('b')?.textContent).toBe('Важливо')
    expect(
      within(card)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual(['перший', 'другий'])
    const link = within(card).getByRole('link', { name: 'ціни' })
    expect(link.getAttribute('href')).toBe('https://example.com/ціни')
    expect(link.getAttribute('target')).toBe('_blank')
    expect(link.getAttribute('rel')).toBe('noopener noreferrer nofollow')
  })

  it('подложенный мимо сервера <img onerror> и <script> не исполняются и не показываются', async () => {
    const hit = vi.fn()
    Object.assign(window, { __hit: hit })
    renderTimeline(
      apiWith([
        note(
          'до<img src="x" onerror="window.__hit()"><script>window.__hit()</script><a href="javascript:window.__hit()">лінк</a>після',
        ),
      ]),
    )
    const card = await noteCard('до')
    expect(card.querySelector('img, script')).toBeNull()
    expect(card.innerHTML).not.toMatch(/onerror|javascript:|__hit/)
    const link = within(card).queryByRole('link')
    expect(link).toBeNull()
    expect(hit).not.toHaveBeenCalled()
  })

  it('картинка файла CRM — превью, открывается в новой вкладке', async () => {
    renderTimeline(apiWith([note(`<p>схема:<img src="${OURS}" alt="схема"></p>`)]))
    const card = await noteCard('схема:')
    const image = await within(card).findByRole('img', { name: 'схема' })
    await waitFor(() => expect(image.getAttribute('src')).toMatch(/^blob:/))
    const open = image.closest('a')
    expect(open?.getAttribute('href')).toBe(image.getAttribute('src'))
    expect(open?.getAttribute('target')).toBe('_blank')
    expect(open?.getAttribute('rel')).toContain('noopener')
  })

  it('внешний адрес картинки — превью нет и запроса к нему нет', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const api = apiWith([
      note(
        `зовнішня<img src="https://example.com/a.png" alt="a"><img src="//example.com/b.png" alt="b"><img src="data:image/png;base64,iVBORw0KGgo=" alt="c"><img src="${OURS}" alt="наша">`,
      ),
    ])
    const download = vi.spyOn(api, 'downloadFile')
    renderTimeline(api)
    const card = await noteCard('зовнішня')
    // Превью только у нашего файла; содержимое запрошено только для него, через клиент API.
    await within(card).findByRole('img', { name: 'наша' })
    expect(card.querySelectorAll('img')).toHaveLength(1)
    expect(download.mock.calls).toEqual([['project-1', 'deals', DEAL, FILE]])
    expect(document.querySelector('img[src*="example.com"], img[src^="data:"]')).toBeNull()
    expect(fetchSpy.mock.calls.map(([input]) => String(input))).not.toContainEqual(
      expect.stringContaining('example.com'),
    )
  })

  it('содержимое файла не картинка (SVG, HTML) — превью нет, подпись «Зображення недоступне»', async () => {
    const api = apiWith([note(`svg<img src="${OURS}" alt="вектор">`)])
    api.downloadFile = async () => new Blob(['<svg onload="alert(1)"/>'], { type: 'image/svg+xml' })
    renderTimeline(api)
    const card = await noteCard('svg')
    await within(card).findByText('Зображення недоступне')
    expect(card.querySelector('img')).toBeNull()
  })

  it('удалённый файл — подпись «Зображення недоступне», без битой картинки', async () => {
    renderTimeline(apiWith([note(`видалений<img src="${DELETED}" alt="старе">`)]))
    const card = await noteCard('видалений')
    await within(card).findByText('Зображення недоступне')
    expect(card.querySelector('img')).toBeNull()
  })

  it('поле заметки — редактор: сохранение отправляет HTML', async () => {
    const api = apiWith([])
    const addNote = vi.spyOn(api, 'addNote')
    renderTimeline(api, true)
    const editor = await screen.findByRole('textbox', { name: 'Текст нотатки' })
    editor.innerHTML = '<p>Нова <b>нотатка</b></p>'
    fireEvent.input(editor)
    fireEvent.click(screen.getByRole('button', { name: 'Зберегти нотатку' }))
    await waitFor(() =>
      expect(addNote).toHaveBeenCalledWith(
        'project-1',
        'deals',
        DEAL,
        '<p>Нова <b>нотатка</b></p>',
      ),
    )
  })

  it('«Змінити» своей заметки — редактор с её HTML; сохранение отправляет HTML', async () => {
    const item = note('<p>Стара <b>нотатка</b></p>')
    const api = apiWith([item])
    const updateNote = vi.spyOn(api, 'updateNote')
    renderTimeline(api, true)
    const card = await noteCard('Стара')
    fireEvent.click(within(card).getByRole('button', { name: 'Змінити' }))
    const editor = await within(card).findByRole('textbox', { name: 'Текст нотатки' })
    expect(editor.querySelector('b')?.textContent).toBe('нотатка')
    editor.innerHTML = '<p>Нова <i>нотатка</i><script>alert(1)</script></p>'
    fireEvent.input(editor)
    fireEvent.click(within(card).getByRole('button', { name: 'Зберегти нотатку' }))
    await waitFor(() =>
      expect(updateNote).toHaveBeenCalledWith(
        'project-1',
        'deals',
        DEAL,
        item.id,
        '<p>Нова <i>нотатка</i></p>',
      ),
    )
  })

  it('axe без нарушений: форматированная заметка и редактор', async () => {
    renderTimeline(
      apiWith([note('<p><b>Важливо</b> <a href="https://example.com">лінк</a></p>')]),
      true,
    )
    await noteCard('Важливо')
    expect(await axeViolations(document.body)).toEqual([])
  })
})
