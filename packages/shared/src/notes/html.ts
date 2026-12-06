// Заметки с форматированием (тикет crm-pipedrive-look/45; .scratch/crm-pipedrive-look/spec.md,
// «Модель данных» — формат заметок): `note.text` хранит безопасное подмножество HTML. Очистка —
// одна для сервера (каждая запись заметки, перенос из Pipedrive `crm-pipedrive-sync/14`) и
// браузера (показ — второй раз, вставка из буфера в редактор).
//
// Белый список: p, br, b/strong, i/em, u, s/strike, ul, ol, li, blockquote, a (только href со
// схемами http, https, mailto, tel) и img — только с путём файла CRM
// `/v1/{deals|contacts|organizations}/<uuid>/files/<uuid>` (атрибуты src и alt). Остальное
// удаляется, текст внутри разрешённых родителей остаётся; содержимое script и style — нет.

/** Раздел API, к записи которого привязан файл картинки. */
export const NOTE_IMAGE_RECORDS = ['deals', 'contacts', 'organizations'] as const
export type NoteImageRecord = (typeof NOTE_IMAGE_RECORDS)[number]

/** Картинка заметки — файл CRM: раздел и id записи, id файла. */
export interface NoteImageRef {
  record: NoteImageRecord
  recordId: string
  fileId: string
}

export interface SanitizeNoteOptions {
  /**
   * Оставить ли картинку файла CRM. По умолчанию остаются все `img` с путём файла CRM; сервер
   * передаёт проверку по базе (filterNoteImages в apps/api/src/notes).
   */
  keepImage?: (ref: NoteImageRef) => boolean
}

const notImplemented = (): never => {
  throw new Error('not implemented')
}

/**
 * Очистка HTML заметки по белому списку. Результат — каноничный HTML: повторная очистка его не
 * меняет; `br` и `img` записываются без косой черты (`<br>`).
 */
export function sanitizeNoteHtml(_html: string, _options?: SanitizeNoteOptions): string {
  return notImplemented()
}

/**
 * Текст заметки, как его прислал клиент или сервис, — в очищенный HTML. Простой текст (без тегов
 * и ссылок на символы, так пишут сервисы и старые клиенты) экранируется, переносы строк — `<br>`
 * (plainTextToNoteHtml); остальное считается HTML. Очищается в обоих случаях.
 */
export function noteHtmlFromInput(_input: string): string {
  return notImplemented()
}

/** Простой текст в HTML заметки: экранирование `&`, `<`, `>`, переносы строк — `<br>`. */
export function plainTextToNoteHtml(_text: string): string {
  return notImplemented()
}

/**
 * Текст заметки без разметки — для истории, уведомлений, подсказок и поиска: абзацы, `br`,
 * пункты списков и цитаты — с новой строки, пункт списка — с «• », ссылки на символы раскрыты,
 * картинки — их `alt`.
 */
export function noteToPlainText(_html: string): string {
  return notImplemented()
}

/** Пустая заметка: без текста и без картинок. */
export function isNoteEmpty(_html: string): boolean {
  return notImplemented()
}

/** Путь файла CRM для `src` картинки заметки. */
export function noteImageSrc(_ref: NoteImageRef): string {
  return notImplemented()
}

/** Путь файла CRM из `src` картинки; другой адрес — null. */
export function parseNoteImageSrc(_src: string): NoteImageRef | null {
  return notImplemented()
}

/** Картинки (файлы CRM) очищенного HTML заметки — по порядку, без повторов. */
export function noteImageRefs(_html: string): NoteImageRef[] {
  return notImplemented()
}
