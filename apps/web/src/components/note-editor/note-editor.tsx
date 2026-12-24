import {
  isNoteImageType,
  isSafeNoteLink,
  MAX_NOTE_LENGTH,
  NOTE_IMAGE_TYPES,
  type NoteImageRef,
  plainTextToNoteHtml,
} from '@alpi/shared'
import {
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from '../../ui/button.tsx'
import { cx } from '../../ui/cx.ts'
import { Input } from '../../ui/field.tsx'
import { noteImageNode, noteNodes, previewImages, readNoteHtml } from './note-dom.ts'
import { ImageIcon, LinkIcon } from './note-editor-icons.tsx'
import { MAX_IMAGE_BYTES } from './note-image.ts'
import { useLengthLimit } from './use-length-limit.ts'
import './note-editor.css'

// Редактор заметки с форматированием (тикет crm-pipedrive-look/45, пункт 5): поле с панелью, как
// в Pipedrive, — жирный, курсив, подчёркнутый, зачёркнутый, маркированный и нумерованный список,
// ссылка, картинка; клавиши Ctrl/⌘+B, I, U. Значение — HTML заметки после sanitizeNoteHtml
// (@alpi/shared): то же, что сохранит сервер. Вставка из буфера и перетаскивание проходят ту же
// очистку (note-dom.ts); картинка из буфера, перетаскиванием или кнопкой «Зображення»
// загружается файлом записи заметки (`images.upload`), в текст встаёт `img` с путём этого файла.
// Внешние адреса картинок редактор не запрашивает: превью файлов CRM — содержимое из
// `images.load` (запрос с заголовком проекта).
//
// Форматирование — своими операциями над выделением (Range), не document.execCommand: тот
// устарел, в разных браузерах даёт разную разметку (span со style) и не работает в happy-dom.
//
// Таблицы (тикет crm-deals/24) редактор показывает и правит текст ячеек; создавать их нечем, кроме
// вставки из буфера. Начертание и ссылка на выделении через несколько ячеек не ставятся: обёртка
// разорвала бы строки таблицы. Список внутри ячейки — только из её содержимого. У предела длины —
// счётчик, за ним — отказ; сохранять такую заметку форма не должна (noteFits).
//
// Используют: поле заметки и «Змінити» в «Історії» (timeline.tsx), «Змінити» закреплённой
// заметки в «Фокусі» (тикет 32), окно заметки быстрого добавления (тикет 21).

/** Картинки заметки: загрузка файлом записи и содержимое файла CRM для превью. */
export interface NoteImages {
  /** Загрузить картинку файлом записи заметки; ответ — путь файла CRM для `src` (noteImageSrc). */
  upload(file: File): Promise<string>
  /** Содержимое файла CRM (запрос с заголовком проекта, не простой ссылкой). */
  load(ref: NoteImageRef): Promise<Blob>
}

export interface NoteEditorProps {
  /** Доступное имя поля (подпись над ним). */
  label: string
  /** HTML заметки в начале; дальше редактор ведёт текст сам — сброс через `key`. */
  initialHtml?: string
  /** Очищенный HTML после каждого изменения. */
  onChange(html: string): void
  placeholder?: string
  /** Без него кнопки «Картинка» нет, а картинки из буфера и перетаскиванием не принимаются. */
  images?: NoteImages
  disabled?: boolean
  /** Ошибка поля (подпись под ним) — как у Field. */
  error?: string
  /** Ctrl/⌘+Enter — сохранить. */
  onSubmit?(): void
}

/** Заметку такой длины API примет. */
export const noteFits = (html: string) => html.length <= MAX_NOTE_LENGTH

type InlineTag = 'b' | 'i' | 'u' | 's'
type ListTag = 'ul' | 'ol'

/** Теги, которые считаются тем же начертанием: снять жирный — снять и `strong`. */
const SAME_INLINE: Record<InlineTag, string[]> = {
  b: ['B', 'STRONG'],
  i: ['I', 'EM'],
  u: ['U'],
  s: ['S', 'STRIKE'],
}

const KEYS: Record<string, InlineTag> = { b: 'b', i: 'i', u: 'u' }

const BLOCKS = new Set(['P', 'BLOCKQUOTE', 'LI'])

const CELLS = ['TD', 'TH']

/** Символ нулевой ширины — место курсора в пустом начертании (note-dom.ts его убирает). */
const ZERO_WIDTH = '\u200B'

/** Схема в начале адреса: `https:`, `mailto:`… */
const HAS_SCHEME = /^[a-z][a-z\d+.-]*:/i

export function NoteEditor(props: NoteEditorProps) {
  const { label, initialHtml = '', onChange, placeholder, images, disabled, error } = props
  const { t } = useTranslation('timeline')
  const id = useId()
  const rootRef = useRef<HTMLDivElement>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  const saved = useRef<Range | null>(null)
  const urls = useRef<string[]>([])
  const [link, setLink] = useState<{ url: string; invalid: boolean } | null>(null)
  const [uploading, setUploading] = useState(0)
  const [uploadError, setUploadError] = useState<string | null>(null)
  const [empty, setEmpty] = useState(true)
  const [length, setLength] = useState(initialHtml.length)
  const limit = useLengthLimit(length, MAX_NOTE_LENGTH, 'html')

  const root = () => rootRef.current

  const emit = () => {
    const element = root()
    if (!element) return
    setEmpty(element.textContent === '' && !element.querySelector('img'))
    const html = readNoteHtml(element)
    setLength(html.length)
    onChange(html)
  }

  const preview = (element: HTMLElement) => {
    void previewImages(element, images).then((loaded) => urls.current.push(...loaded))
  }

  // Начальный текст — один раз: дальше содержимым владеет сам редактор (contentEditable).
  // biome-ignore lint/correctness/useExhaustiveDependencies: только при появлении поля
  useLayoutEffect(() => {
    const element = root()
    if (!element) return
    element.replaceChildren(...noteNodes(initialHtml))
    setEmpty(element.textContent === '' && !element.querySelector('img'))
    preview(element)
  }, [])

  useEffect(
    () => () => {
      for (const url of urls.current) URL.revokeObjectURL(url)
    },
    [],
  )

  /** Выделение внутри поля; вне поля — null. */
  function currentRange(): Range | null {
    const element = root()
    const selection = window.getSelection()
    if (!element || !selection || selection.rangeCount === 0) return null
    const range = selection.getRangeAt(0)
    return element.contains(range.commonAncestorContainer) ? range : null
  }

  /** Выделение внутри поля, а без него — место в конце текста. */
  function rangeOrEnd(): Range {
    const element = root() as HTMLDivElement
    const range = currentRange()
    if (range) return range
    const end = document.createRange()
    end.selectNodeContents(element)
    end.collapse(false)
    return end
  }

  function select(range: Range) {
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
  }

  /** Предок `node` внутри поля с одним из тегов `tags`. */
  function closest(node: Node, tags: string[]): HTMLElement | null {
    const element = root()
    for (let at: Node | null = node; at && at !== element; at = at.parentNode) {
      if (at instanceof HTMLElement && tags.includes(at.tagName)) return at
    }
    return null
  }

  /** Концы выделения — в разных ячейках таблицы (или один конец — вне её). */
  function crossesCells(range: Range): boolean {
    const cell = (node: Node) => closest(node, CELLS)
    return cell(range.startContainer) !== cell(range.endContainer)
  }

  function unwrap(element: HTMLElement) {
    element.replaceWith(...element.childNodes)
  }

  /**
   * Начертание на выделении: внутри того же начертания — снимается, иначе выделение
   * оборачивается. shortcut: снимается всё начертание вокруг выделения, а не только выделенная
   * часть; делить элемент, когда в Pipedrive-сверке (crm-build/17) это попросят.
   *
   * Без выделения (курсор) — начертание для следующего набора: пустой элемент с символом
   * нулевой ширины (без него браузер не поставит курсор внутрь), а внутри того же начертания —
   * курсор за элементом. Символ нулевой ширины в HTML заметки не попадает (readNoteHtml).
   * shortcut: «за элементом» верно, когда курсор в конце начертания (обычный набор); в середине
   * — делить элемент вместе с выделением выше.
   */
  function toggleInline(tag: InlineTag) {
    const range = currentRange()
    if (!range || crossesCells(range)) return
    const existing = closest(range.commonAncestorContainer, SAME_INLINE[tag])
    if (range.collapsed) {
      const caret = document.createTextNode(ZERO_WIDTH)
      if (existing) {
        existing.after(caret)
      } else {
        const wrapper = document.createElement(tag)
        wrapper.append(caret)
        range.insertNode(wrapper)
      }
      const at = document.createRange()
      at.setStart(caret, 1)
      at.collapse(true)
      select(at)
      return
    }
    if (existing) {
      unwrap(existing)
    } else {
      const wrapper = document.createElement(tag)
      wrapper.append(range.extractContents())
      range.insertNode(wrapper)
      const inside = document.createRange()
      inside.selectNodeContents(wrapper)
      select(inside)
    }
    emit()
  }

  /** Блоки верхнего уровня поля (или ячейки таблицы), которых касается выделение. */
  function touchedBlocks(range: Range): ChildNode[] {
    const element = closest(range.commonAncestorContainer, CELLS) ?? (root() as HTMLDivElement)
    const touched = [...element.childNodes].filter((node) => range.intersectsNode(node))
    if (touched.length > 0) return touched
    const paragraph = document.createElement('p')
    element.append(paragraph)
    return [paragraph]
  }

  /** Список: блоки под выделением становятся пунктами; уже список того же вида — абзацами. */
  function toggleList(tag: ListTag) {
    const range = rangeOrEnd()
    if (crossesCells(range)) return
    const blocks = touchedBlocks(range)
    const upper = tag.toUpperCase()
    const caret = document.createRange()
    if (blocks.every((node) => node instanceof HTMLElement && node.tagName === upper)) {
      for (const list of blocks as HTMLElement[]) {
        const paragraphs = [...list.children].map((item) => {
          const paragraph = document.createElement('p')
          paragraph.append(...item.childNodes)
          return paragraph
        })
        list.replaceWith(...paragraphs)
        const last = paragraphs.at(-1)
        if (last) caret.selectNodeContents(last)
      }
    } else {
      const list = document.createElement(tag)
      for (const node of blocks) {
        if (node instanceof HTMLElement && (node.tagName === 'UL' || node.tagName === 'OL')) {
          list.append(...node.children)
          continue
        }
        const item = document.createElement('li')
        if (node instanceof HTMLElement && BLOCKS.has(node.tagName)) item.append(...node.childNodes)
        else item.append(node.cloneNode(true))
        list.append(item)
      }
      blocks[0]?.before(list)
      for (const node of blocks) node.remove()
      caret.selectNodeContents(list.lastChild ?? list)
    }
    caret.collapse(false)
    select(caret)
    emit()
  }

  function openLink() {
    saved.current = currentRange()?.cloneRange() ?? null
    setLink({ url: '', invalid: false })
  }

  function applyLink() {
    if (!link) return
    const raw = link.url.trim()
    const url = raw === '' || HAS_SCHEME.test(raw) ? raw : `https://${raw}`
    if (!isSafeNoteLink(url)) {
      setLink({ ...link, invalid: true })
      return
    }
    const range = saved.current ?? rangeOrEnd()
    if (crossesCells(range)) range.collapse(false)
    const anchor = document.createElement('a')
    anchor.setAttribute('href', url)
    if (range.collapsed) anchor.textContent = raw
    else anchor.append(range.extractContents())
    range.insertNode(anchor)
    const after = document.createRange()
    after.setStartAfter(anchor)
    after.collapse(true)
    select(after)
    setLink(null)
    saved.current = null
    emit()
  }

  /** Вставка узлов на место выделения; блоки внутри абзаца — строками через <br>. */
  function insert(nodes: Node[], at: Range = rangeOrEnd()) {
    const inBlock = closest(at.startContainer, [...BLOCKS]) !== null
    // shortcut: внутри абзаца разворачиваются только вставленные абзацы, списки и цитаты
    // остаются вложенными; разбивать абзац на месте вставки, если такие вставки встретятся.
    const flat = inBlock
      ? nodes.flatMap((node, index) =>
          node instanceof HTMLElement && node.tagName === 'P'
            ? [
                ...node.childNodes,
                ...(index < nodes.length - 1 ? [document.createElement('br')] : []),
              ]
            : [node],
        )
      : nodes
    if (flat.length === 0) return
    at.deleteContents()
    const fragment = document.createDocumentFragment()
    fragment.append(...flat)
    const last = fragment.lastChild
    at.insertNode(fragment)
    if (last) {
      const after = document.createRange()
      after.setStartAfter(last)
      after.collapse(true)
      select(after)
    }
    const element = root()
    if (element) preview(element)
    emit()
  }

  /** Картинки — файлами записи заметки, в текст — по месту `at`. */
  async function uploadImages(files: File[], at: Range) {
    if (!images) return
    const accepted = files.filter((file) => isNoteImageType(file.type))
    if (accepted.length === 0) return
    setUploadError(null)
    for (const file of accepted) {
      if (file.size > MAX_IMAGE_BYTES) {
        setUploadError(t('editor.imageTooLarge', { name: file.name }))
        continue
      }
      setUploading((count) => count + 1)
      try {
        const src = await images.upload(file)
        insert([noteImageNode(src)], at)
        at.collapse(false)
      } catch {
        setUploadError(t('editor.imageFailed', { name: file.name }))
      } finally {
        setUploading((count) => count - 1)
      }
    }
  }

  function onPaste(event: ClipboardEvent<HTMLDivElement>) {
    event.preventDefault()
    const data = event.clipboardData
    const files = [...(data.files ?? [])]
    if (files.length > 0) {
      void uploadImages(files, rangeOrEnd().cloneRange())
      return
    }
    const html = data.getData('text/html')
    const text = data.getData('text/plain')
    if (html) insert(noteNodes(html))
    else if (text) insert(noteNodes(plainTextToNoteHtml(text)))
  }

  function onDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault()
    const files = [...event.dataTransfer.files]
    const at = dropRange(event) ?? rangeOrEnd()
    if (files.length > 0) {
      void uploadImages(files, at)
      return
    }
    const html = event.dataTransfer.getData('text/html')
    const text = event.dataTransfer.getData('text/plain')
    if (html) insert(noteNodes(html), at)
    else if (text) insert(noteNodes(plainTextToNoteHtml(text)), at)
  }

  /** Место в тексте под указателем при перетаскивании (если браузер умеет его найти). */
  function dropRange(event: DragEvent<HTMLDivElement>): Range | null {
    const range = document.caretRangeFromPoint?.(event.clientX, event.clientY) ?? null
    return range && root()?.contains(range.startContainer) ? range : null
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (!(event.ctrlKey || event.metaKey) || event.altKey) return
    const key = event.key.toLowerCase()
    if (key === 'enter' && props.onSubmit) {
      event.preventDefault()
      props.onSubmit()
      return
    }
    const tag = KEYS[key]
    if (tag && !event.shiftKey) {
      event.preventDefault()
      toggleInline(tag)
    }
  }

  const tools: { id: string; label: string; glyph: ReactNode; run: () => void }[] = [
    { id: 'bold', label: t('editor.bold'), glyph: 'B', run: () => toggleInline('b') },
    { id: 'italic', label: t('editor.italic'), glyph: 'I', run: () => toggleInline('i') },
    { id: 'underline', label: t('editor.underline'), glyph: 'U', run: () => toggleInline('u') },
    { id: 'strike', label: t('editor.strike'), glyph: 'S', run: () => toggleInline('s') },
    { id: 'bullets', label: t('editor.bulletList'), glyph: '•', run: () => toggleList('ul') },
    { id: 'numbers', label: t('editor.numberedList'), glyph: '1.', run: () => toggleList('ol') },
    { id: 'link', label: t('editor.link'), glyph: <LinkIcon />, run: openLink },
  ]
  if (images) {
    tools.push({
      id: 'image',
      label: t('editor.image'),
      glyph: <ImageIcon />,
      run: () => {
        saved.current = currentRange()?.cloneRange() ?? null
        fileRef.current?.click()
      },
    })
  }

  const errorText = limit.error ?? error ?? uploadError ?? undefined
  return (
    <div className={cx('note-editor', disabled && 'note-editor--disabled')}>
      <div id={`${id}-label`} className="ui-field__label">
        {label}
      </div>
      <div className="note-editor__box">
        <div className="note-editor__toolbar" role="toolbar" aria-label={t('editor.toolbar')}>
          {tools.map((tool) => (
            <button
              key={tool.id}
              type="button"
              className={cx('note-editor__tool', `note-editor__tool--${tool.id}`)}
              aria-label={tool.label}
              title={tool.label}
              disabled={disabled}
              // Кнопка не забирает фокус: выделение в поле остаётся.
              onMouseDown={(event) => event.preventDefault()}
              onClick={tool.run}
            >
              <span aria-hidden="true">{tool.glyph}</span>
            </button>
          ))}
        </div>
        {link && (
          <div className="note-editor__link">
            <Input
              size="sm"
              aria-label={t('editor.linkUrl')}
              placeholder="https://"
              value={link.url}
              autoFocus
              aria-invalid={link.invalid || undefined}
              onChange={(event) => setLink({ url: event.target.value, invalid: false })}
              onKeyDown={(event) => {
                // Не отправлять форму заметки, внутри которой стоит редактор.
                if (event.key === 'Enter') {
                  event.preventDefault()
                  applyLink()
                } else if (event.key === 'Escape') {
                  event.preventDefault()
                  setLink(null)
                }
              }}
            />
            <Button size="sm" variant="primary" onClick={applyLink}>
              {t('editor.linkApply')}
            </Button>
            <Button size="sm" variant="quiet" onClick={() => setLink(null)}>
              {t('cancel')}
            </Button>
            {link.invalid && (
              <span className="ui-field__error" role="alert">
                {t('editor.linkInvalid')}
              </span>
            )}
          </div>
        )}
        {/* biome-ignore lint/a11y/useSemanticElements: поле с форматированием — contentEditable, textarea не держит разметку */}
        <div
          ref={rootRef}
          className={cx('note-editor__area', 'note-html', empty && 'note-editor__area--empty')}
          role="textbox"
          tabIndex={0}
          aria-multiline="true"
          aria-labelledby={`${id}-label`}
          aria-describedby={errorText ? `${id}-error` : undefined}
          aria-invalid={errorText ? true : undefined}
          aria-disabled={disabled || undefined}
          contentEditable={!disabled}
          suppressContentEditableWarning
          data-placeholder={placeholder}
          onInput={emit}
          onPaste={onPaste}
          onDrop={onDrop}
          onDragOver={(event) => event.preventDefault()}
          onKeyDown={onKeyDown}
        />
        {images && (
          <input
            ref={fileRef}
            type="file"
            hidden
            tabIndex={-1}
            aria-label={t('editor.image')}
            multiple
            accept={NOTE_IMAGE_TYPES.join(',')}
            onChange={(event) => {
              const files = [...(event.target.files ?? [])]
              event.target.value = ''
              void uploadImages(files, saved.current ?? rangeOrEnd())
              saved.current = null
            }}
          />
        )}
      </div>
      {uploading > 0 && (
        <span className="ui-field__hint" role="status">
          {t('editor.imageUploading')}
        </span>
      )}
      {limit.hint && (
        <span className="ui-field__hint" role="status">
          {limit.hint}
        </span>
      )}
      {errorText && (
        <span id={`${id}-error`} className="ui-field__error" role="alert">
          {errorText}
        </span>
      )}
    </div>
  )
}
