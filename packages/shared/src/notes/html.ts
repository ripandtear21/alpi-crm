import { Parser } from 'htmlparser2'
import sanitizeHtml from 'sanitize-html'

// Заметки с форматированием (тикет crm-pipedrive-look/45; .scratch/crm-pipedrive-look/spec.md,
// «Модель данных» — формат заметок): `note.text` хранит безопасное подмножество HTML. Очистка —
// одна для сервера (каждая запись заметки, откат правки ключом, перенос из Pipedrive
// `crm-pipedrive-sync/14`) и браузера (показ — второй раз, вставка из буфера в редактор).
//
// Белый список: p, br, b/strong, i/em, u, s/strike, ul, ol, li, blockquote, a (только href —
// абсолютный адрес со схемой http, https, mailto, tel) и img — только с путём файла CRM
// `/v1/{deals|contacts|organizations}/<uuid>/files/<uuid>` (атрибуты src и alt). Остальное
// удаляется, текст внутри разрешённых родителей остаётся; содержимое script, style, textarea,
// noscript, template и title — нет.
//
// Библиотека — sanitize-html (разбор — htmlparser2): белый список тегов, атрибутов и схем адресов,
// одна и та же в Node и в браузере, без DOM. DOMPurify в Node требует jsdom, а под happy-dom в
// тестах клиента работает ненадёжно; js-xss не экранирует `&` в тексте. Своего разбора HTML
// здесь нет: регулярные выражения — только для пути файла и для выбора «простой текст или HTML»
// в noteHtmlFromInput, после которого очистка идёт в обоих случаях.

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

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const IMAGE_SRC = new RegExp(
  `^/v1/(${NOTE_IMAGE_RECORDS.join('|')})/(${UUID})/files/(${UUID})$`,
  'i',
)

// URL есть и в Node, и в браузере, но пакет собирается без библиотек DOM и типов Node (только
// ES2023) — объявлена та часть, что нужна здесь.
declare const URL: new (url: string) => { readonly protocol: string }

/** Схемы адресов ссылок. */
const LINK_PROTOCOLS = new Set(['http:', 'https:', 'mailto:', 'tel:'])

/**
 * Адрес ссылки заметки годится: абсолютный, схема http, https, mailto или tel. Разбор — URL
 * платформы: он, как браузер, отбрасывает пробелы и управляющие символы по краям и табуляции и
 * переводы строк внутри (`java\tscript:` — это javascript:). Относительные и `//хост` без базы
 * не разбираются.
 */
export function isSafeNoteLink(href: string | undefined): href is string {
  if (href === undefined) return false
  try {
    return LINK_PROTOCOLS.has(new URL(href).protocol)
  } catch {
    return false
  }
}

const BLOCK_TAGS = ['h1', 'h2', 'h3', 'h4', 'h5', 'h6']

function baseOptions(keepImage: (ref: NoteImageRef) => boolean): sanitizeHtml.IOptions {
  return {
    allowedTags: [
      'p',
      'br',
      'b',
      'strong',
      'i',
      'em',
      'u',
      's',
      'strike',
      'ul',
      'ol',
      'li',
      'blockquote',
      'a',
      'img',
    ],
    allowedAttributes: { a: ['href'], img: ['src', 'alt'] },
    allowedSchemes: ['http', 'https', 'mailto', 'tel'],
    // Картинка — только путь без схемы; его проверяет exclusiveFilter.
    allowedSchemesByTag: { img: [] },
    allowProtocolRelative: false,
    disallowedTagsMode: 'discard',
    nonTextTags: ['script', 'style', 'textarea', 'option', 'noscript', 'template', 'title'],
    parseStyleAttributes: false,
    transformTags: {
      a: (tagName, attribs) => ({
        tagName,
        attribs: isSafeNoteLink(attribs.href) ? { href: attribs.href } : {},
      }),
      // Строка редактора браузера и Pipedrive — `div`: начинается с новой строки. Абзацем её не
      // сделать: вложенные div дали бы вложенные p, а их браузер разбирает иначе.
      div: () => ({ tagName: 'br', attribs: {} }),
      ...Object.fromEntries(BLOCK_TAGS.map((tag) => [tag, 'p'])),
    },
    exclusiveFilter: (frame) => {
      if (frame.tag !== 'img') return false
      const ref = parseNoteImageSrc(frame.attribs.src ?? '')
      return ref === null || !keepImage(ref)
    },
  }
}

const DEFAULT_OPTIONS = baseOptions(() => true)

/**
 * Очистка HTML заметки по белому списку. Результат — каноничный HTML: повторная очистка его не
 * меняет; `br` и `img` записываются без косой черты (`<br>`), переносы строк по краям и пробелы
 * по краям убраны.
 */
export function sanitizeNoteHtml(html: string, options: SanitizeNoteOptions = {}): string {
  const clean = sanitizeHtml(
    html,
    options.keepImage ? baseOptions(options.keepImage) : DEFAULT_OPTIONS,
  )
  // sanitize-html пишет пустые элементы как `<br />`. В тексте и значениях атрибутов результата
  // `>` всегда экранирован (`&gt;`), поэтому « />» встречается только в конце тега.
  return clean
    .replaceAll(' />', '>')
    .replace(/^(?:\s|<br>)+/, '')
    .replace(/(?:\s|<br>)+$/, '')
}

/** Теги, по которым вход считается HTML: белый список и то, что очистка переводит в него. */
const HTML_SIGN_TAGS = [
  'p',
  'br',
  'b',
  'strong',
  'i',
  'em',
  'u',
  's',
  'strike',
  'ul',
  'ol',
  'li',
  'blockquote',
  'a',
  'img',
  'div',
  'span',
  'h[1-6]',
]

/**
 * Вход — HTML: целый открывающий тег из HTML_SIGN_TAGS (`<b>`, `<a href="…">`, `<br/>`) или
 * любой закрывающий тег (`</script>`). `<` без целого тега (`if a<b then`, `x <y`, `<3`) — текст.
 */
const HTML_TAG = new RegExp(
  `<(?:${HTML_SIGN_TAGS.join('|')})(?:\\s[^<>]*)?/?>|</[a-z][a-z\\d]*\\s*>`,
  'i',
)

/** `&`, который не начинает ссылку на символ вида `&имя;`, `&#123;`, `&#x1F;`. */
const BARE_AMPERSAND = /&(?!(?:[a-z][a-z\d]*|#\d+|#x[\da-f]+);)/gi

/**
 * Текст заметки, как его прислал клиент или сервис, — в очищенный HTML. Вход с тегом (HTML_TAG)
 * очищается как HTML. Вход без тегов — текст: `<` и `>` экранируются, переносы строк — `<br>`,
 * одиночный `&` — `&amp;`, а ссылки на символы (`&lt;`, `&amp;`) остаются: так пишет редактор
 * однострочную заметку «a &lt; b». Цена: сервис, буквально написавший «&amp;», получит «&», как в
 * миграции 0055. Очищается в обоих случаях.
 */
export function noteHtmlFromInput(input: string): string {
  const text = input.trim()
  if (HTML_TAG.test(text)) return sanitizeNoteHtml(text)
  return sanitizeNoteHtml(
    text
      .replace(BARE_AMPERSAND, '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replace(/\r\n|\r|\n/g, '<br>'),
  )
}

/** Простой текст в HTML заметки: экранирование `&`, `<`, `>`, переносы строк — `<br>`. */
export function plainTextToNoteHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replace(/\r\n|\r|\n/g, '<br>')
}

const NEW_LINE_TAGS = new Set(['p', 'ul', 'ol', 'li', 'blockquote'])

/**
 * Текст заметки без разметки — для истории, уведомлений, подсказок и поиска: абзацы, `br`,
 * пункты списков и цитаты — с новой строки, пункт списка — с «• », ссылки на символы раскрыты,
 * картинки — их `alt`.
 */
export function noteToPlainText(html: string): string {
  let out = ''
  const newLine = () => {
    if (out !== '' && !out.endsWith('\n')) out += '\n'
  }
  const parser = new Parser({
    onopentag(name, attribs) {
      if (name === 'br') out += '\n'
      else if (name === 'img') out += attribs.alt ?? ''
      else if (NEW_LINE_TAGS.has(name)) newLine()
      if (name === 'li') out += '• '
    },
    ontext(text) {
      out += text
    },
    onclosetag(name) {
      if (NEW_LINE_TAGS.has(name)) newLine()
    },
  })
  parser.end(sanitizeNoteHtml(html))
  return out.trim()
}

/** Пустая заметка: без текста и без картинок. */
export function isNoteEmpty(html: string): boolean {
  return noteToPlainText(html) === '' && noteImageRefs(html).length === 0
}

/** Путь файла CRM для `src` картинки заметки. */
export function noteImageSrc(ref: NoteImageRef): string {
  return `/v1/${ref.record}/${ref.recordId}/files/${ref.fileId}`
}

/** Путь файла CRM из `src` картинки; другой адрес — null. */
export function parseNoteImageSrc(src: string): NoteImageRef | null {
  const match = IMAGE_SRC.exec(src)
  if (!match) return null
  const [, record = '', recordId = '', fileId = ''] = match
  return {
    record: record.toLowerCase() as NoteImageRecord,
    recordId: recordId.toLowerCase(),
    fileId: fileId.toLowerCase(),
  }
}

/** Картинки (файлы CRM) очищенного HTML заметки — по порядку, без повторов. */
export function noteImageRefs(html: string): NoteImageRef[] {
  const refs = new Map<string, NoteImageRef>()
  const parser = new Parser({
    onopentag(name, attribs) {
      if (name !== 'img') return
      const ref = parseNoteImageSrc(attribs.src ?? '')
      if (ref) refs.set(noteImageSrc(ref), ref)
    },
  })
  parser.end(sanitizeNoteHtml(html))
  return [...refs.values()]
}
