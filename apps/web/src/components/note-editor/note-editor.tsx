import type { NoteImageRef } from '@alpi/shared'

// Редактор заметки с форматированием (тикет crm-pipedrive-look/45, пункт 5): поле с панелью, как
// в Pipedrive, — жирный, курсив, подчёркнутый, зачёркнутый, маркированный и нумерованный список,
// ссылка, картинка; клавиши Ctrl/⌘+B, I, U. Значение — HTML заметки после sanitizeNoteHtml
// (@alpi/shared): то же, что сохранит сервер. Вставка из буфера проходит ту же очистку; картинка
// из буфера, перетаскиванием или кнопкой «Картинка» загружается файлом записи заметки
// (`images.upload`), в текст встаёт `img` с путём этого файла. Внешние адреса картинок редактор
// не запрашивает: превью файлов CRM — содержимое из `images.load` (запрос с заголовком проекта).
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

export function NoteEditor(_props: NoteEditorProps): React.JSX.Element {
  throw new Error('not implemented')
}
