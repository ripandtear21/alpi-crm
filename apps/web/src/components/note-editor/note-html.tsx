import type { NoteImages } from './note-editor.tsx'

// Показ заметки с форматированием (тикет crm-pipedrive-look/45, пункт 6): текст ещё раз проходит
// sanitizeNoteHtml (вторая линия защиты) и превращается в элементы React из белого списка — без
// dangerouslySetInnerHTML. Ссылки — синие, в новой вкладке с rel="noopener noreferrer nofollow".
// Картинка — превью файла CRM (содержимое — `images.load`): по ширине ленты, не выше 240 px,
// нажатие открывает файл в новой вкладке; файл удалён или недоступен — подпись «Зображення
// недоступне». Внешних адресов картинок в очищенном тексте нет, браузер их не запрашивает.

export interface NoteHtmlProps {
  /** HTML заметки, как его отдал API. */
  html: string
  /** Без него картинки — подпись «Зображення недоступне». */
  images?: Pick<NoteImages, 'load'>
  className?: string
}

export function NoteHtml(_props: NoteHtmlProps): React.JSX.Element {
  throw new Error('not implemented')
}
