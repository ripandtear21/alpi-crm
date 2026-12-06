import { parseNoteImageSrc, sanitizeNoteHtml } from '@alpi/shared'
import type { NoteImages } from './note-editor.tsx'
import { loadPreview } from './note-image.ts'

// Содержимое редактора заметки (тикет crm-pipedrive-look/45) в DOM и обратно. Любой HTML —
// начальный текст, вставка из буфера, перетаскивание — сначала проходит sanitizeNoteHtml и
// разбирается в документе без окна (DOMParser): там картинки не грузятся. У картинок путь файла
// CRM уходит из `src` в `data-note-src`, и в редактор они попадают без адреса; превью ставит
// previewImages — адрес blob: из `images.load`. Обратно readNoteHtml возвращает путь в `src` и
// очищает результат — то же, что сохранит сервер.

const SRC_ATTRIBUTE = 'data-note-src'

/** Узлы очищенного `html` для вставки в документ `target`; картинки — без адреса. */
export function noteNodes(html: string, target: Document = document): Node[] {
  const doc = new DOMParser().parseFromString(sanitizeNoteHtml(html), 'text/html')
  for (const image of doc.body.querySelectorAll('img')) {
    image.setAttribute(SRC_ATTRIBUTE, image.getAttribute('src') ?? '')
    image.removeAttribute('src')
  }
  return [...doc.body.childNodes].map((node) => target.importNode(node, true))
}

/** Картинка заметки с путём файла CRM `src` — без адреса, до превью. */
export function noteImageNode(src: string, target: Document = document): HTMLImageElement {
  const image = target.createElement('img')
  image.setAttribute(SRC_ATTRIBUTE, src)
  image.alt = ''
  return image
}

/** HTML заметки из содержимого редактора `root`: пути файлов CRM — снова в `src`, очищенный. */
export function readNoteHtml(root: HTMLElement): string {
  // Копия — в документе без окна: картинки копии не грузятся.
  const copy = document.implementation.createHTMLDocument('').importNode(root, true) as HTMLElement
  for (const image of copy.querySelectorAll('img')) {
    const src = image.getAttribute(SRC_ATTRIBUTE)
    const alt = image.getAttribute('alt')
    for (const name of image.getAttributeNames()) image.removeAttribute(name)
    if (src) image.setAttribute('src', src)
    if (alt) image.setAttribute('alt', alt)
  }
  // Символ нулевой ширины ставит редактор как место курсора в пустом начертании (Ctrl+B без
  // выделения) — в тексте заметки его нет.
  return sanitizeNoteHtml(copy.innerHTML.replaceAll('​', ''))
}

/**
 * Превью картинок редактора, у которых ещё нет адреса: blob: из `images.load`. Файл недоступен —
 * картинка помечается `note-editor__image--missing` (рамка с подписью вместо битой иконки).
 * Возвращает адреса blob:, которые редактор освободит при уходе.
 */
export async function previewImages(
  root: HTMLElement,
  images: Pick<NoteImages, 'load'> | undefined,
): Promise<string[]> {
  const pending = [...root.querySelectorAll<HTMLImageElement>(`img[${SRC_ATTRIBUTE}]:not([src])`)]
  const urls = await Promise.all(
    pending.map(async (image) => {
      const ref = parseNoteImageSrc(image.getAttribute(SRC_ATTRIBUTE) ?? '')
      const url = ref ? await loadPreview(images, ref) : null
      if (url) image.src = url
      else image.classList.add('note-editor__image--missing')
      return url
    }),
  )
  return urls.filter((url): url is string => url !== null)
}
