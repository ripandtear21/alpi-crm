import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { I18nextProvider } from 'react-i18next'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createI18n } from '../../i18n/index.ts'
import { axeViolations } from '../filter-menu/axe.ts'
import { NoteEditor, type NoteImages } from './note-editor.tsx'

// Редактор заметки (тикет crm-pipedrive-look/45): кнопки и клавиши ставят жирный, курсив,
// список, ссылку; вставка из буфера очищается (без скрипта и внешних картинок); картинка из
// буфера загружается файлом записи и встаёт превью. Значение — очищенный HTML в onChange.

const DEAL = '0b6f1c1e-4c1a-4d6e-9a43-2f1f4f6c0a11'
const FILE = '5d2e7a90-1b3c-4f5e-8a7b-9c0d1e2f3a4b'
const SRC = `/v1/deals/${DEAL}/files/${FILE}`

function fakeImages(): NoteImages & { uploaded: File[]; loaded: string[] } {
  const images = {
    uploaded: [] as File[],
    loaded: [] as string[],
    async upload(file: File) {
      images.uploaded.push(file)
      return SRC
    },
    async load(ref: { fileId: string }) {
      images.loaded.push(ref.fileId)
      return new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], { type: 'image/png' })
    },
  }
  return images
}

function renderEditor(initialHtml = '<p>Привіт світ</p>', images?: NoteImages) {
  const onChange = vi.fn<(html: string) => void>()
  render(
    <I18nextProvider i18n={createI18n('uk')}>
      <main>
        <NoteEditor
          label="Нотатка"
          initialHtml={initialHtml}
          onChange={onChange}
          {...(images ? { images } : {})}
        />
      </main>
    </I18nextProvider>,
  )
  const editor = screen.getByRole('textbox', { name: 'Нотатка' })
  const last = () => onChange.mock.lastCall?.[0] ?? ''
  return { editor, onChange, last }
}

/** Выделить слово `word` в первом текстовом узле, где оно есть. */
function select(editor: HTMLElement, word: string) {
  const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT)
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const at = node.textContent?.indexOf(word) ?? -1
    if (at < 0) continue
    const range = document.createRange()
    range.setStart(node, at)
    range.setEnd(node, at + word.length)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
    return
  }
  throw new Error(`нет «${word}» в редакторе`)
}

/** Событие вставки с буфером: `html`, `text` и файлы. */
function paste(editor: HTMLElement, data: { html?: string; text?: string; files?: File[] }) {
  const files = data.files ?? []
  fireEvent.paste(editor, {
    clipboardData: {
      types: [...(data.html ? ['text/html'] : []), ...(data.text ? ['text/plain'] : [])],
      getData: (type: string) =>
        type === 'text/html' ? (data.html ?? '') : type === 'text/plain' ? (data.text ?? '') : '',
      files,
      items: files.map((file) => ({ kind: 'file', type: file.type, getAsFile: () => file })),
    },
  })
}

afterEach(() => {
  window.getSelection()?.removeAllRanges()
})

describe('NoteEditor: форматирование', () => {
  it.each([
    ['Жирний', 'b'],
    ['Курсив', 'i'],
    ['Підкреслений', 'u'],
    ['Закреслений', 's'],
  ])('кнопка «%s» оборачивает выделение в <%s>', async (button, tag) => {
    const { editor, last } = renderEditor()
    select(editor, 'світ')
    fireEvent.click(screen.getByRole('button', { name: button }))
    await waitFor(() => expect(last()).toBe(`<p>Привіт <${tag}>світ</${tag}></p>`))
  })

  it.each([
    ['b', 'b'],
    ['i', 'i'],
    ['u', 'u'],
  ])('Ctrl+%s и ⌘+%s', async (key, tag) => {
    const { editor, last } = renderEditor()
    select(editor, 'світ')
    fireEvent.keyDown(editor, { key, ctrlKey: true })
    await waitFor(() => expect(last()).toBe(`<p>Привіт <${tag}>світ</${tag}></p>`))
    select(editor, 'Привіт')
    fireEvent.keyDown(editor, { key: key.toUpperCase(), metaKey: true })
    await waitFor(() => expect(last()).toContain(`<${tag}>Привіт</${tag}>`))
  })

  it('Ctrl+B без выделения — набор дальше жирным; символ места курсора в HTML не попадает', async () => {
    const { editor, last } = renderEditor('<p>Привіт</p>')
    select(editor, 'Привіт')
    window.getSelection()?.collapseToEnd()
    fireEvent.keyDown(editor, { key: 'b', ctrlKey: true })
    const bold = editor.querySelector('b')
    expect(bold).not.toBeNull()
    // Набор браузера — в узел под курсором; здесь его повторяем руками.
    const caret = window.getSelection()?.getRangeAt(0)
    expect(caret?.startContainer.parentNode).toBe(bold)
    if (caret?.startContainer.nodeType === Node.TEXT_NODE) {
      ;(caret.startContainer as Text).appendData('світ')
    }
    fireEvent.input(editor)
    await waitFor(() => expect(last()).toBe('<p>Привіт<b>світ</b></p>'))
  })

  it('повторное нажатие снимает жирный', async () => {
    const { editor, last } = renderEditor('<p>Привіт <b>світ</b></p>')
    select(editor, 'світ')
    fireEvent.click(screen.getByRole('button', { name: 'Жирний' }))
    await waitFor(() => expect(last()).toBe('<p>Привіт світ</p>'))
  })

  it.each([
    ['Маркований список', 'ul'],
    ['Нумерований список', 'ol'],
  ])('«%s» делает абзац пунктом списка', async (button, tag) => {
    const { editor, last } = renderEditor('<p>перший</p><p>другий</p>')
    select(editor, 'другий')
    fireEvent.click(screen.getByRole('button', { name: button }))
    await waitFor(() => expect(last()).toBe(`<p>перший</p><${tag}><li>другий</li></${tag}>`))
  })

  it('ссылка: адрес без схемы получает https://; javascript: не принимается', async () => {
    const user = userEvent.setup()
    const { editor, last } = renderEditor()
    select(editor, 'світ')
    await user.click(screen.getByRole('button', { name: 'Посилання' }))
    const url = screen.getByRole('textbox', { name: 'Адреса посилання' })
    await user.type(url, 'javascript:alert(1)')
    await user.click(screen.getByRole('button', { name: 'Додати посилання' }))
    expect(screen.getByRole('alert').textContent).toContain('Посилання має починатися з')
    expect(last()).not.toContain('<a')
    await user.clear(url)
    await user.type(url, 'example.com/ціни')
    await user.click(screen.getByRole('button', { name: 'Додати посилання' }))
    await waitFor(() =>
      expect(last()).toBe('<p>Привіт <a href="https://example.com/ціни">світ</a></p>'),
    )
  })
})

describe('NoteEditor: строки (Enter)', () => {
  // Enter в contentEditable Chromium оборачивает строку в div, пустая строка — `<div><br></div>`.
  // Блок div — одна строка: после сохранения одна пустая строка остаётся одной (находка
  // max-review PR #237: было `a<br><br><br>b`), строка перед текстом не сливается с ним.
  it.each([
    ['a, Enter, Enter, b', 'a<div><br></div><div>b</div>', 'a<br><br>b'],
    ['строка, потом текст', '<div>b</div>c', 'b<br>c'],
  ])('%s', async (_name, typed, saved) => {
    const { editor, last } = renderEditor('')
    editor.innerHTML = typed
    fireEvent.input(editor)
    await waitFor(() => expect(last()).toBe(saved))
  })
})

describe('NoteEditor: вставка из буфера', () => {
  it('HTML со <script> — без скрипта, форматирование остаётся', async () => {
    const { editor, last } = renderEditor('<p>Привіт </p>')
    select(editor, 'Привіт ')
    window.getSelection()?.collapseToEnd()
    paste(editor, {
      html: '<b onclick="x()">жирний</b><script>alert(1)</script><img src=x onerror="alert(2)">',
      text: 'жирний',
    })
    await waitFor(() => expect(last()).toContain('<b>жирний</b>'))
    expect(last()).not.toMatch(/script|onerror|onclick|alert/)
    expect(editor.innerHTML).not.toMatch(/script|onerror|onclick/)
  })

  it('HTML с внешней <img src="https://…"> — картинка удалена, запроса нет', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const { editor, last } = renderEditor('<p>а</p>', fakeImages())
    select(editor, 'а')
    window.getSelection()?.collapseToEnd()
    paste(editor, { html: 'текст<img src="https://example.com/a.png" alt="зовнішня">' })
    await waitFor(() => expect(last()).toContain('текст'))
    expect(last()).not.toContain('<img')
    expect(editor.querySelector('img')).toBeNull()
    expect(fetchSpy.mock.calls.map(([input]) => String(input))).not.toContainEqual(
      expect.stringContaining('example.com'),
    )
    fetchSpy.mockRestore()
  })

  it('простой текст — экранирован, переносы — <br>', async () => {
    const { editor, last } = renderEditor('<p>x</p>')
    select(editor, 'x')
    paste(editor, { text: 'a < b\nc' })
    await waitFor(() => expect(last()).toBe('<p>a &lt; b<br>c</p>'))
  })

  it('картинка из буфера загружается файлом записи и встаёт превью', async () => {
    const images = fakeImages()
    const { editor, last } = renderEditor('<p>схема: </p>', images)
    select(editor, 'схема: ')
    window.getSelection()?.collapseToEnd()
    const png = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'знімок.png', {
      type: 'image/png',
    })
    paste(editor, { files: [png] })
    await waitFor(() => expect(last()).toContain(`<img src="${SRC}"`))
    expect(images.uploaded).toEqual([png])
    // Превью — содержимое файла CRM, не адрес /v1/… страницы клиента.
    await waitFor(() => expect(editor.querySelector('img')?.getAttribute('src')).toMatch(/^blob:/))
    expect(images.loaded).toEqual([FILE])
  })

  it('без images картинки из буфера не принимаются и кнопки «Зображення» нет', async () => {
    const { editor, last } = renderEditor('<p>x</p>')
    expect(screen.queryByRole('button', { name: 'Зображення' })).toBeNull()
    select(editor, 'x')
    paste(editor, { files: [new File(['x'], 'a.png', { type: 'image/png' })] })
    await waitFor(() => expect(editor.textContent).toBe('x'))
    expect(last()).not.toContain('<img')
    expect(editor.querySelector('img')).toBeNull()
  })
})

describe('NoteEditor: доступность', () => {
  it('axe без нарушений', async () => {
    renderEditor('<p>Привіт <b>світ</b></p>', fakeImages())
    expect(await axeViolations(document.body)).toEqual([])
  })

  it('кнопки «Посилання» и «Зображення» — значки inline SVG, без эмодзи (дизайн-система)', () => {
    renderEditor('<p>x</p>', fakeImages())
    const toolbar = screen.getByRole('toolbar')
    expect(toolbar.textContent ?? '').not.toMatch(/\p{Extended_Pictographic}/u)
    for (const name of [/^Посилання$/, /^Зображення$/]) {
      const button = screen.getByRole('button', { name })
      expect(button.querySelector('svg[aria-hidden="true"]')).not.toBeNull()
    }
  })
})
