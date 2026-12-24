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
// Таблица (тикет crm-deals/24) — table, tr, th, td и только colspan и rowspan, целые от 2 до
// MAX_NOTE_SPAN. Каноничный вид — `<table><tr><td>…</td></tr></table>`: thead, tbody и tfoot
// снимаются, ячейки thead становятся th, пустые строки и таблицы без ячеек исчезают. Содержимое
// таблицы вне ячеек (подпись caption, текст между строками) — отдельной ячейкой; строка или ячейка
// без таблицы — переносом строки, как div (normalizeBlocks).
//
// Библиотека — sanitize-html (разбор — htmlparser2): белый список тегов, атрибутов и схем адресов,
// одна и та же в Node и в браузере, без DOM. DOMPurify в Node требует jsdom, а под happy-dom в
// тестах клиента работает ненадёжно; js-xss не экранирует `&` в тексте. Своего разбора HTML
// здесь нет: регулярные выражения — только для пути файла и для выбора «простой текст или HTML»
// в readNoteInput, после которого очистка идёт в обоих случаях. Все они линейны: без
// вложенных повторов и без серии с `$` в конце (обрезка краёв — циклом, trimNoteEdges).
//
// Вход заметки (запись API, откат правки ключом) очищается один раз: readNoteInput до очистки
// отклоняет HTML глубже MAX_NOTE_DEPTH и собирает картинки для проверки по базе, затем одна
// sanitizeNoteInput — тоже с пределом вложенности, а проверки результата (isCleanNoteEmpty)
// только разбирают его. Разбор и очистка на глубокой вложенности квадратичны: «<b>»×33 333
// (~100 КБ) — секунды на каждую очистку (находка max-review PR #237).

/** Наибольшая заметка — символов очищенного HTML; столько же держит база (миграция 0057). */
export const MAX_NOTE_LENGTH = 100_000

/**
 * Наибольший текст заметки на входе, до очистки: разметка Pipedrive и вставок из буфера (style,
 * class, span) после очистки уходит, предел — у очищенного HTML (MAX_NOTE_LENGTH).
 */
export const MAX_NOTE_INPUT_LENGTH = 300_000

/**
 * Начало заметки в ленте и списках — символов HTML (notePreview); длиннее — «есть ещё», весь текст
 * отдаёт запрос одной заметки. Столько же — начало заметки задачи в списке задач.
 */
export const NOTE_PREVIEW_LENGTH = 4_000

/** Наибольшее объединение ячеек по столбцам и по строкам; больше — уменьшается до него. */
export const MAX_NOTE_SPAN = 100

/**
 * Сколько мест сетки объединённые ячейки одной заметки занимают вместе; дальше объединение
 * снимается. Без предела 100 КБ ячеек с `colspan=100` — это сотни тысяч столбцов в браузере.
 */
const MAX_NOTE_SPAN_SLOTS = 10_000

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

/**
 * Настройки htmlparser2 — те же у очистки и у разбора до неё (collectImageRefs): умолчание
 * sanitize-html 2.18.2 (`htmlParserDefaults` в её index.js), записанное явно.
 */
const PARSER_OPTIONS = { decodeEntities: true }

/**
 * HTML в том виде, в каком его разбирает sanitize-html 2.18.2: до разбора она пишет `<![CDATA[`
 * как `<!&#91;CDATA[` (index.js, GHSA-2rjc-9xvg-45j7), и htmlparser2 читает его как комментарий
 * до первого `>`. Без замены htmlparser2 читает CDATA до `]]>` или конца входа, и разбор до
 * очистки не увидел бы того, что увидит очистка (находка проверки PR #237: «<![CDATA[» и
 * «<i>»×33 333). Других замен входа до разбора у sanitize-html 2.18.2 нет. Повторная замена
 * ничего не меняет.
 */
function asSanitizeParses(html: string): string {
  return html.replaceAll('<![CDATA[', '<!&#91;CDATA[')
}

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
      // Строка редактора браузера и Pipedrive. В результат не попадает: normalizeBlocks переводит
      // её в `<br>`.
      'div',
      'table',
      'tr',
      'td',
      'th',
      // Части таблицы normalizeBlocks снимает; ячейки thead становятся th.
      'thead',
      'tbody',
      'tfoot',
    ],
    allowedAttributes: {
      a: ['href'],
      img: ['src', 'alt'],
      // Значения проверяет normalizeBlocks.
      td: ['colspan', 'rowspan'],
      th: ['colspan', 'rowspan'],
    },
    allowedSchemes: ['http', 'https', 'mailto', 'tel'],
    // Картинка — только путь без схемы; его проверяет exclusiveFilter.
    allowedSchemesByTag: { img: [] },
    allowProtocolRelative: false,
    disallowedTagsMode: 'discard',
    parser: PARSER_OPTIONS,
    nonTextTags: ['script', 'style', 'textarea', 'option', 'noscript', 'template', 'title'],
    parseStyleAttributes: false,
    transformTags: {
      a: (tagName, attribs) => ({
        tagName,
        attribs: isSafeNoteLink(attribs.href) ? { href: attribs.href } : {},
      }),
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
  return canonical(
    sanitizeHtml(html, options.keepImage ? baseOptions(options.keepImage) : DEFAULT_OPTIONS),
  )
}

/**
 * Очистка входа заметки (readNoteInput) — sanitizeNoteHtml с пределом вложенности, одним запуском
 * sanitize-html. null — очистка дошла до тега глубже MAX_NOTE_DEPTH: она останавливается на нём,
 * и стек разбора не растёт дальше предела. Глубину считают обработчики onOpenTag и onCloseTag
 * самой sanitize-html — они видят ровно её разбор, включая повторный разбор содержимого
 * удалённого `<iframe>` как HTML (htmlparser2 читает его как сырой текст, и разбор до очистки
 * этой вложенности не видит). null — и если глубже предела результат: недостающие строки и ячейки
 * таблиц добавляют уровни, а такую заметку потом не приняла бы ни правка, ни откат.
 */
export function sanitizeNoteInput(
  input: NoteInput,
  options: SanitizeNoteOptions = {},
): string | null {
  let depth = 0
  try {
    const clean = sanitizeHtml(input.html, {
      ...(options.keepImage ? baseOptions(options.keepImage) : DEFAULT_OPTIONS),
      onOpenTag() {
        depth += 1
        if (depth > MAX_NOTE_DEPTH) throw new TooDeep()
      },
      onCloseTag() {
        depth -= 1
      },
    })
    const html = canonical(clean)
    return collectImageRefs(html, MAX_NOTE_DEPTH) && html
  } catch (error) {
    if (error instanceof TooDeep) return null
    throw error
  }
}

/** Результат sanitize-html — в каноничный HTML заметки. */
function canonical(clean: string): string {
  // sanitize-html пишет пустые элементы как `<br />`. В тексте и значениях атрибутов результата
  // `>` всегда экранирован (`&gt;`), поэтому « />» встречается только в конце тега.
  return trimNoteEdges(normalizeBlocks(clean.replaceAll(' />', '>')))
}

/** Пробел по `\s` регулярных выражений: один символ — проверка за постоянное время. */
const SPACE = /\s/

/**
 * Края заметки без пробелов и `<br>`. Циклом, а не регуляркой с `$`: `/(?:\s|<br>)+$/` на
 * длинной серии пробелов или `<br>` внутри текста проверяет серию заново с каждого её символа —
 * время растёт квадратично (100 000 пробелов — минуты). Здесь каждый символ смотрится один раз.
 */
function trimNoteEdges(html: string): string {
  let start = 0
  let end = html.length
  while (start < end) {
    if (SPACE.test(html.charAt(start))) start += 1
    else if (end - start >= 4 && html.startsWith('<br>', start)) start += 4
    else break
  }
  while (end > start) {
    if (SPACE.test(html.charAt(end - 1))) end -= 1
    else if (end - start >= 4 && html.startsWith('<br>', end - 4)) end -= 4
    else break
  }
  return html.slice(start, end)
}

/** Блоки, которые сами начинают строку: после них и перед ними `<br>` не нужен. */
const LINE_BLOCK_TAGS = new Set(['p', 'ul', 'ol', 'li', 'blockquote'])

/** Текст только из пробелов HTML (пробел, табуляция, переводы строки) — в строке не виден. */
function isHtmlSpace(text: string): boolean {
  for (const char of text) if (!' \t\n\r\f'.includes(char)) return false
  return true
}

/** Объединение ячеек из атрибута: целое от 2, не больше MAX_NOTE_SPAN; иначе — 1 (нет). */
function readSpan(value: string | undefined): number {
  const text = (value ?? '').trim()
  return /^\d+$/.test(text) ? Math.min(Math.max(Number(text), 1), MAX_NOTE_SPAN) : 1
}

/** Открытая таблица разбора normalizeBlocks: теги пишутся с первой ячейкой. */
interface OpenTable {
  written: boolean
  /** Строка `<tr>` написана и не закрыта. */
  row: boolean
  /** Открытая ячейка и открытые в ней теги: ячейка закрывается вместе с ними. */
  cell: { tag: 'td' | 'th'; inner: OpenBlock[] } | null
  /** Внутри `<thead>`: ячейки — th. */
  head: boolean
}

/** Открытый элемент разбора normalizeBlocks: `kind` — как его закрыть. */
interface OpenBlock {
  name: string
  kind: 'line' | 'skip' | 'section' | 'table' | 'row' | 'cell' | 'tag'
}

/**
 * Строки и таблицы очищенного HTML — в каноничный вид.
 *
 * `div` — в `<br>`, как браузер показывает строки: блок `div` — отдельная строка. Перенос ставится
 * только между строками: перед содержимым, если граница `div` прошла после другого содержимого той
 * же строки. Пустой `div` с `<br>` (Enter в contentEditable Chromium:
 * `a<div><br></div><div>b</div>`) — одна пустая строка (`a<br><br>b`), пустой `div` без `<br>` и
 * пробелы между блоками не видны — их нет.
 *
 * Таблица — только table > tr > th или td (заголовок файла): так её одинаково читают браузер и
 * htmlparser2, а вложенные и незакрытые таблицы не меняют текст вокруг.
 *
 * Вход — результат sanitize-html: чужих тегов и атрибутов нет. Закрывающие теги пишутся по
 * событиям разбора, поэтому результат всегда закрыт. Один проход, время линейно.
 */
function normalizeBlocks(html: string): string {
  // `<t` — любой из тегов таблицы: других тегов на t в белом списке нет.
  if (!html.includes('<div') && !html.includes('<t')) return html
  let out = ''
  // На строке ещё нет видимого содержимого: начало заметки, после `<br>` или границы абзаца,
  // списка, цитаты, ячейки. Пробелы и открывающие теги начертания (`<b>`) содержимым не считаются.
  let atLineStart = true
  // После последнего содержимого прошла граница `div`.
  let boundary = false
  const startLine = () => {
    atLineStart = true
    boundary = false
  }
  // Граница `div` после содержимого той же строки — перенос перед следующим содержимым.
  const lineBreak = () => {
    if (boundary && !atLineStart) {
      out += '<br>'
      atLineStart = true
    }
    boundary = false
  }

  const open: OpenBlock[] = []
  const tables: OpenTable[] = []
  let slots = MAX_NOTE_SPAN_SLOTS

  const openCell = (table: OpenTable, tag: 'td' | 'th', spans = '') => {
    if (!table.written) out += '<table>'
    if (!table.row) out += '<tr>'
    table.written = true
    table.row = true
    table.cell = { tag, inner: [] }
    out += `<${tag}${spans}>`
    startLine()
  }
  // Новая ячейка или строка закрывает прошлую вместе с тегами, которые в ней не закрыли
  // (`<td><p>A<td>`), — как браузер; их закрытие в разборе потом ничего не пишет.
  const closeCell = (table: OpenTable) => {
    if (!table.cell) return
    for (const block of table.cell.inner.reverse()) {
      out += `</${block.name}>`
      block.kind = 'skip'
    }
    out += `</${table.cell.tag}>`
    table.cell = null
  }
  const closeRow = (table: OpenTable) => {
    closeCell(table)
    if (table.row) out += '</tr>'
    table.row = false
  }
  /** Содержимое в таблице, но вне ячейки, — в свою ячейку. */
  const placeContent = () => {
    const table = tables.at(-1)
    if (table && !table.cell) openCell(table, 'td')
  }
  const spansOf = (attribs: Record<string, string>): string => {
    const columns = readSpan(attribs.colspan)
    const rows = readSpan(attribs.rowspan)
    if (columns * rows === 1 || columns * rows > slots) return ''
    slots -= columns * rows
    return (columns > 1 ? ` colspan="${columns}"` : '') + (rows > 1 ? ` rowspan="${rows}"` : '')
  }

  const openBlock = (name: string, attribs: Record<string, string>): OpenBlock['kind'] => {
    switch (name) {
      case 'div':
        return 'line'
      case 'table':
        placeContent()
        tables.push({ written: false, row: false, cell: null, head: false })
        return 'table'
      case 'thead':
      case 'tbody':
      case 'tfoot':
      case 'tr': {
        const table = tables.at(-1)
        if (!table) return 'line'
        closeRow(table)
        if (name === 'tr') return 'row'
        table.head = name === 'thead'
        return 'section'
      }
      case 'td':
      case 'th': {
        const table = tables.at(-1)
        if (!table) return 'line'
        closeCell(table)
        openCell(table, table.head ? 'th' : name, spansOf(attribs))
        return 'cell'
      }
    }
    const raw = html.slice(parser.startIndex, parser.endIndex + 1)
    // Закрывающий тег без пары (`</p>`): htmlparser2 отдаёт его пустым элементом.
    if (raw.startsWith('</')) return 'skip'
    // Перенос между строками таблицы не виден.
    const inTable = tables.at(-1)
    if (name === 'br' && inTable && !inTable.cell) return 'skip'
    placeContent()
    if (LINE_BLOCK_TAGS.has(name)) startLine()
    else lineBreak()
    out += raw
    if (name === 'br') atLineStart = true
    else if (name === 'img') atLineStart = false
    if (name === 'br' || name === 'img') return 'skip'
    return 'tag'
  }

  const parser = new Parser(
    {
      onopentag(name, attribs) {
        const block = { name, kind: openBlock(name, attribs) }
        if (block.kind === 'line') boundary = true
        if (block.kind === 'tag') tables.at(-1)?.cell?.inner.push(block)
        open.push(block)
      },
      ontext(text) {
        const table = tables.at(-1)
        if (table && !table.cell) {
          if (text.trim() === '') return
        } else if (isHtmlSpace(text)) {
          if (!boundary) out += text
          return
        }
        placeContent()
        lineBreak()
        out += text
        atLineStart = false
      },
      onclosetag(name) {
        const block = open.pop()?.kind
        if (block === 'line') boundary = true
        const table = tables.at(-1)
        if (block === 'tag') {
          out += `</${name}>`
          table?.cell?.inner.pop()
          if (LINE_BLOCK_TAGS.has(name)) startLine()
        }
        if (!table) return
        if (block === 'cell') closeCell(table)
        else if (block === 'row') closeRow(table)
        else if (block === 'section') {
          closeRow(table)
          table.head = false
        } else if (block === 'table') {
          closeRow(table)
          tables.pop()
          if (table.written) {
            out += '</table>'
            startLine()
          }
        }
      },
    },
    { decodeEntities: false },
  )
  parser.end(html)
  return out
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
  'table',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'td',
  'th',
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
 * Наибольшая вложенность тегов HTML на входе заметки. В заметках редактора и Pipedrive она —
 * единицы (список в списке, жирное в ссылке), во вставке из Word — десятки. Глубже —
 * readNoteInput отклоняет вход до очистки.
 */
export const MAX_NOTE_DEPTH = 100

/** Вход заметки, разобранный до очистки (readNoteInput, readNoteHtml). */
export interface NoteInput {
  /**
   * Строка для sanitizeNoteInput: HTML входа в том виде, в каком его разбирает sanitize-html
   * (asSanitizeParses), или экранированный простой текст. Её же разобрал поиск картинок.
   */
  html: string
  /** Картинки файлов CRM во входе по порядку, без повторов: их проверяют по базе до очистки. */
  imageRefs: NoteImageRef[]
}

/**
 * Текст заметки, как его прислал клиент или сервис, — к очистке, без неё. Вход с тегом (HTML_TAG) —
 * HTML (readNoteHtml). Вход без тегов — текст: `<` и `>` экранируются, переносы строк — `<br>`,
 * одиночный `&` — `&amp;`, а ссылки на символы (`&lt;`, `&amp;`) остаются: так пишет редактор
 * однострочную заметку «a &lt; b». Цена: сервис, буквально написавший «&amp;», получит «&», как в
 * миграции 0057.
 */
export function readNoteInput(input: string): NoteInput | null {
  const text = input.trim()
  if (!HTML_TAG.test(text)) {
    const html = text
      .replace(BARE_AMPERSAND, '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replace(/\r\n|\r|\n/g, '<br>')
    return { html, imageRefs: [] }
  }
  return readNoteHtml(text)
}

/**
 * HTML до очистки: строка в том виде, в каком её разберёт sanitize-html (asSanitizeParses), и
 * картинки файлов CRM в ней — для проверки по базе до очистки. null — теги вложены глубже
 * MAX_NOTE_DEPTH: разбор останавливается на первом таком теге, и такой HTML не очищают.
 */
export function readNoteHtml(html: string): NoteInput | null {
  const parsed = asSanitizeParses(html)
  const imageRefs = collectImageRefs(parsed, MAX_NOTE_DEPTH)
  return imageRefs && { html: parsed, imageRefs }
}

/**
 * Текст заметки, как его прислал клиент или сервис, — в очищенный HTML (readNoteInput и одна
 * sanitizeNoteInput). null — HTML вложен глубже MAX_NOTE_DEPTH.
 */
export function noteHtmlFromInput(input: string, options: SanitizeNoteOptions = {}): string | null {
  const read = readNoteInput(input)
  return read && sanitizeNoteInput(read, options)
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
 * картинки — их `alt`. Строка таблицы — своей строкой, ячейки разделены табуляцией, как у
 * `innerText` браузера.
 */
export function noteToPlainText(html: string): string {
  return plainTextOf(sanitizeNoteHtml(html))
}

/** noteToPlainText уже очищенного HTML: только разбор. */
function plainTextOf(clean: string): string {
  // Кусками, а не строкой: `endsWith` растущей строки копирует её всю на каждом блоке.
  const out: string[] = []
  // В открытой ячейке ещё нет текста: её первый абзац стоит на строке ячейки.
  let cellStart = false
  const add = (text: string) => {
    if (text === '') return
    out.push(text)
    cellStart = false
  }
  const newLine = () => {
    if (out.length > 0 && !cellStart && !out.at(-1)?.endsWith('\n')) out.push('\n')
  }
  // Число ячеек открытых строк таблиц: таблица в ячейке — своя запись.
  const rows: number[] = []
  const parser = new Parser({
    onopentag(name, attribs) {
      if (name === 'br') add('\n')
      else if (name === 'img') add(attribs.alt ?? '')
      else if (name === 'tr') {
        newLine()
        rows.push(0)
      } else if (name === 'td' || name === 'th') {
        const before = rows.pop() ?? 0
        rows.push(before + 1)
        if (before > 0) {
          // Конец абзаца прошлой ячейки не переносит следующую на новую строку.
          if (!cellStart && out.at(-1) === '\n') out.pop()
          out.push('\t')
        }
        cellStart = true
      } else if (NEW_LINE_TAGS.has(name)) newLine()
      if (name === 'li') add('• ')
    },
    ontext: add,
    onclosetag(name) {
      if (name === 'tr') {
        rows.pop()
        cellStart = false
        newLine()
      } else if (NEW_LINE_TAGS.has(name)) newLine()
    },
  })
  parser.end(clean)
  return out.join('').trim()
}

/** Первые `limit` символов (кодовых точек, как `left` в PostgreSQL) и есть ли ещё. */
export function textStart(text: string, limit: number): { text: string; truncated: boolean } {
  if (text.length <= limit) return { text, truncated: false }
  const chars = Array.from(text)
  if (chars.length <= limit) return { text, truncated: false }
  return { text: chars.slice(0, limit).join(''), truncated: true }
}

/**
 * Начало очищенного HTML заметки для ленты и списков: до NOTE_PREVIEW_LENGTH символов, теги
 * закрыты, оборванный тег или ссылка на символ в конце убраны. На вход годится и начало текста
 * из базы, если оно длиннее предела хотя бы на символ: его читает noteStartOf (apps/api,
 * notes/start.ts).
 */
export function notePreview(clean: string): { text: string; truncated: boolean } {
  const start = textStart(clean, NOTE_PREVIEW_LENGTH)
  if (!start.truncated) return start
  let { text } = start
  // В очищенном HTML `<` и `>` стоят только в тегах, а `&` — только в начале ссылки на символ.
  if (text.lastIndexOf('<') > text.lastIndexOf('>')) text = text.slice(0, text.lastIndexOf('<'))
  return { text: sanitizeNoteHtml(text.replace(/&[a-z\d#]{0,8}$/i, '')), truncated: true }
}

/** Пустая заметка: без текста и без картинок. */
export function isNoteEmpty(html: string): boolean {
  return isCleanNoteEmpty(sanitizeNoteHtml(html))
}

/** isNoteEmpty результата sanitizeNoteHtml — без повторной очистки, только разбор. */
export function isCleanNoteEmpty(clean: string): boolean {
  return (
    plainTextOf(clean) === '' && collectImageRefs(clean, Number.POSITIVE_INFINITY)?.length === 0
  )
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
  return collectImageRefs(sanitizeNoteHtml(html), Number.POSITIVE_INFINITY) ?? []
}

/** Разбор остановлен: теги вложены глубже предела. */
class TooDeep extends Error {}

/**
 * Картинки (файлы CRM) HTML — разбором, без очистки: по порядку, без повторов. null — теги
 * вложены глубже `maxDepth`: разбор останавливается на первом таком теге, поэтому стек разбора
 * не растёт дальше предела и время линейно и на «<b>»×33 333. Разбор — тот же htmlparser2 с теми
 * же настройками (PARSER_OPTIONS), что у sanitize-html, а вход readNoteHtml заранее приводит к
 * виду, который разбирает она (asSanitizeParses): события разбора те же, что у очистки. Глубже
 * этого разбора очистка заходит только в содержимое удалённого `<iframe>` — его она разбирает
 * ещё раз как HTML; предел там держит sanitizeNoteInput. Картинку, которой нет в списке,
 * очистка удалит (keepImage её не найдёт).
 */
function collectImageRefs(html: string, maxDepth: number): NoteImageRef[] | null {
  const refs = new Map<string, NoteImageRef>()
  let depth = 0
  const parser = new Parser(
    {
      onopentag(name, attribs) {
        depth += 1
        if (depth > maxDepth) throw new TooDeep()
        if (name !== 'img') return
        const ref = parseNoteImageSrc(attribs.src ?? '')
        if (ref) refs.set(noteImageSrc(ref), ref)
      },
      // И явное закрытие, и подразумеваемое: пустые элементы (br, img), <p> перед <p>, конец входа.
      onclosetag() {
        depth -= 1
      },
    },
    PARSER_OPTIONS,
  )
  try {
    parser.end(html)
  } catch (error) {
    if (error instanceof TooDeep) return null
    throw error
  }
  return [...refs.values()]
}
