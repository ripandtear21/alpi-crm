import { hasRiskyExtension, OCTET_STREAM, type RecognizedFileType } from '@alpi/shared'

// Тип файла по содержимому (тикеты crm-deals/07 и 26): сигнатура в начале файла, не расширение и
// не заголовок Content-Type запроса. Принимается любой файл; тип получают только виды из
// RECOGNIZED_FILE_TYPES (@alpi/shared). Остальное — application/octet-stream: и неопознанное
// (звук, видео, архив, старый Office), и опасное — HTML, SVG, XML, сценарии, программы, а также
// картинка, внутри которой есть разметка страницы. Правило одно у загрузки (files/files.ts) и у
// переноса из Pipedrive (pipedrive-sync/files.ts).

/** Сколько первых байт файла достаточно для определения типа. */
export const SNIFF_BYTES = 64 * 1024

export type FileType = RecognizedFileType | typeof OCTET_STREAM

const ascii = (text: string) => Uint8Array.from(text, (ch) => ch.charCodeAt(0))

function startsWith(head: Uint8Array, signature: Uint8Array, offset = 0): boolean {
  if (head.length < offset + signature.length) return false
  return signature.every((byte, i) => head[offset + i] === byte)
}

/** Сигнатуры картинок в начале файла; WebP — отдельно (imageType). */
const IMAGE_SIGNATURES: readonly { type: RecognizedFileType; bytes: Uint8Array }[] = [
  { type: 'image/jpeg', bytes: Uint8Array.of(0xff, 0xd8, 0xff) },
  { type: 'image/png', bytes: Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a) },
  { type: 'image/gif', bytes: ascii('GIF87a') },
  { type: 'image/gif', bytes: ascii('GIF89a') },
]

const PDF = ascii('%PDF-')
const RIFF = ascii('RIFF')
const WEBP = ascii('WEBP')
const ZIP_LOCAL_HEADER = ascii('PK\x03\x04')

/** Первая папка записи архива Office Open XML → тип документа. */
const OOXML_PARTS: readonly [prefix: string, type: RecognizedFileType][] = [
  ['word/', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  ['xl/', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  ['ppt/', 'application/vnd.openxmlformats-officedocument.presentationml.presentation'],
]

const ODF_TYPES: readonly RecognizedFileType[] = [
  'application/vnd.oasis.opendocument.text',
  'application/vnd.oasis.opendocument.spreadsheet',
  'application/vnd.oasis.opendocument.presentation',
]

const u16 = (head: Uint8Array, at: number) => (head[at] ?? 0) | ((head[at + 1] ?? 0) << 8)
const u32 = (head: Uint8Array, at: number) => (u16(head, at) | (u16(head, at + 2) << 16)) >>> 0
const LATIN1 = new TextDecoder('latin1')
const latin1 = (bytes: Uint8Array) => LATIN1.decode(bytes)

/**
 * Документ в архиве ZIP: OpenDocument — по первой записи `mimetype` (хранится без сжатия);
 * Office Open XML — по папке частей (word/, xl/, ppt/). Записи ищутся по заголовкам в начале
 * файла. shortcut: смотрятся только записи в первых SNIFF_BYTES байтах, документ Office, у
 * которого до части word/ (xl/, ppt/) лежит больше 64 КБ других частей, останется неопознанным —
 * читать центральный каталог архива с конца сохранённого файла, если такие документы встретятся.
 */
function zipDocumentType(head: Uint8Array): RecognizedFileType | undefined {
  for (let at = 0; at + 30 <= head.length; at++) {
    if (!startsWith(head, ZIP_LOCAL_HEADER, at)) continue
    const nameLength = u16(head, at + 26)
    const extraLength = u16(head, at + 28)
    const name = latin1(head.subarray(at + 30, at + 30 + nameLength))
    if (name === 'mimetype') {
      const start = at + 30 + nameLength + extraLength
      const content = latin1(head.subarray(start, start + u32(head, at + 18)))
      return ODF_TYPES.find((type) => type === content)
    }
    const part = OOXML_PARTS.find(([prefix]) => name.startsWith(prefix))
    if (part) return part[1]
    at += 29
  }
  return undefined
}

/** Теги, по которым узнаётся страница HTML, — в тексте и внутри картинки. */
const PAGE_TAGS = 'html|head|body|script|iframe'

/** Разметка: страница или картинка SVG, которую браузер мог бы показать как документ. */
const MARKUP = new RegExp(`<(?:!doctype|${PAGE_TAGS}|svg|\\?xml)[\\s>/]`, 'i')

/**
 * Простой текст (любая однобайтная кодировка или UTF-8): без управляющих байт, кроме табуляции,
 * перевода строки и страницы, не разметка — не начинается с «<» и без тегов страницы — и не
 * сценарий для командной строки (`#!`).
 */
function isPlainText(head: Uint8Array): boolean {
  for (const byte of head) {
    if (byte < 0x20 && byte !== 0x09 && byte !== 0x0a && byte !== 0x0c && byte !== 0x0d) {
      return false
    }
  }
  const text = latin1(head.subarray(0, 4096)).replace(/^\xef\xbb\xbf/, '')
  return !/^(\s*<|#!)/.test(text) && !MARKUP.test(text)
}

function imageType(head: Uint8Array): RecognizedFileType | undefined {
  if (startsWith(head, RIFF) && startsWith(head, WEBP, 8)) return 'image/webp'
  return IMAGE_SIGNATURES.find(({ bytes }) => startsWith(head, bytes))?.type
}

/**
 * Страница HTML внутри картинки — ищется во всём файле. XML здесь нет: описание снимка (XMP) и
 * настройки печати macOS в обычных фотографиях — тоже XML.
 */
const PAGE = new RegExp(`<(?:!doctype\\s+html|${PAGE_TAGS})[\\s>/]`, 'i')

/** Конец куска, который смотрится вместе со следующим: длиннее тега, с запасом на пробелы в нём. */
const TAIL_LENGTH = 64

/** Короткие теги — только в начале файла: в сжатых данных большой картинки они бывают случайно. */
const SHORT_TAGS = /<(?:svg|img)[\s/>]/i

/**
 * Определение типа по мере чтения файла: `push` — очередной кусок, `type` — тип прочитанного. Тип
 * решают первые SNIFF_BYTES байт; у картинки разметка страницы ищется до конца файла. `name` —
 * исходное имя, оно тип не повышает: отличает CSV от простого текста и не даёт сценарию
 * (`запуск.bat`) стать простым текстом.
 */
export function contentTypeSniffer(name: string) {
  const buffer = new Uint8Array(SNIFF_BYTES)
  let length = 0
  let page = false
  /** Конец прошлого куска: тег может лежать на границе двух. */
  let tail = ''
  return {
    push(chunk: Uint8Array): void {
      const part = chunk.subarray(0, SNIFF_BYTES - length)
      buffer.set(part, length)
      length += part.length
      if (page || !imageType(buffer)) return
      const text = tail + latin1(chunk)
      page = PAGE.test(text)
      tail = text.slice(-TAIL_LENGTH)
    },
    type(): FileType {
      const head = buffer.subarray(0, length)
      const image = imageType(head)
      if (image) return page || SHORT_TAGS.test(latin1(head)) ? OCTET_STREAM : image
      return documentType(head, name) ?? OCTET_STREAM
    },
  }
}

function documentType(head: Uint8Array, name: string): RecognizedFileType | undefined {
  if (startsWith(head, PDF)) return 'application/pdf'
  if (startsWith(head, ZIP_LOCAL_HEADER)) return zipDocumentType(head)
  if (!isPlainText(head) || hasRiskyExtension(name)) return undefined
  return /\.csv$/i.test(name) ? 'text/csv' : 'text/plain'
}

/** Тип файла, который уже весь в памяти. */
export function detectContentType(content: Uint8Array, name: string): FileType {
  const sniffer = contentTypeSniffer(name)
  sniffer.push(content)
  return sniffer.type()
}
