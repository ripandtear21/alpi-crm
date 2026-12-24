// Виды файлов записи (тикет crm-deals/26, решение владельца 2026-12-24, spec.md 13.0.5): CRM
// принимает любой файл. Вид определяет сервер по содержимому (apps/api/src/files/sniff.ts); что не
// опознано или опасно — OCTET_STREAM. Список опасных расширений общий: по нему сервер не считает
// сценарий простым текстом, а экран предупреждает рядом с названием файла.

/** Вид неопознанного и опасного файла: браузер его не показывает, только скачивает. */
export const OCTET_STREAM = 'application/octet-stream'

/** Картинки, которые можно вставить в заметку. SVG здесь нет: в нём может быть сценарий. */
export const NOTE_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'] as const

export const isNoteImageType = (type: string): boolean =>
  (NOTE_IMAGE_TYPES as readonly string[]).includes(type)

/** Виды, которые сервер опознаёт по содержимому; остальное хранится как OCTET_STREAM. */
export const RECOGNIZED_FILE_TYPES = [
  ...NOTE_IMAGE_TYPES,
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.oasis.opendocument.text',
  'application/vnd.oasis.opendocument.spreadsheet',
  'application/vnd.oasis.opendocument.presentation',
  'text/plain',
  'text/csv',
] as const
export type RecognizedFileType = (typeof RECOGNIZED_FILE_TYPES)[number]

export const isRecognizedFileType = (type: string): type is RecognizedFileType =>
  (RECOGNIZED_FILE_TYPES as readonly string[]).includes(type)

const words = (list: string) => new Set(list.trim().split(/\s+/))

/** Расширения файлов, которые открываются страницей или запускаются на компьютере и телефоне. */
const RISKY_EXTENSIONS = words(`
  html htm xhtml xht shtml mht mhtml svg svgz xml xsl xslt hta chm
  js mjs cjs jse vbs vbe wsf wsh bat cmd ps1 psm1 sh bash zsh ksh command py pyw pl rb php ahk
  exe com scr pif cpl dll sys msi msp msix appx jar jnlp apk aab ipa app dmg pkg iso img vhd vhdx
  deb rpm run appimage reg inf lnk url webloc desktop scf gadget workflow terminal mobileconfig
  docm dotm xlsm xltm xlam xll pptm potm ppam ppsm sldm slk iqy
  msc rdp application appref-ms appinstaller msixbundle appxbundle settingcontent-ms library-ms
  search-ms wsc sct msu diagcab mpkg scpt applescript inetloc fileloc webarchive
`)

/** Расширения, которые обещают картинку из NOTE_IMAGE_TYPES. */
const IMAGE_EXTENSIONS = words('jpg jpeg png webp gif')

/** Расширение без точки, строчными; точки, пробелы и невидимые знаки в конце имени — не в счёт. */
function extension(name: string): string {
  return /\.([^.]+)$/.exec(name.replace(/[.\s\p{Cf}]+$/u, ''))?.[1]?.toLowerCase() ?? ''
}

/** Имя файла, который открывается страницей или запускается. */
export const hasRiskyExtension = (name: string): boolean => RISKY_EXTENSIONS.has(extension(name))

/**
 * Нужно ли предупреждение рядом с названием: расширение опасное либо имя обещает картинку или PDF,
 * а содержимое — другое (страница HTML с именем «фото.jpg»). Остальное неопознанное — обычные
 * файлы: чертежи, письма, архивы, звук. Скачать файл предупреждение не мешает.
 */
export function needsFileWarning(file: { name: string; contentType: string }): boolean {
  if (hasRiskyExtension(file.name)) return true
  const promised = extension(file.name)
  if (promised === 'pdf') return file.contentType !== 'application/pdf'
  return IMAGE_EXTENSIONS.has(promised) && !isNoteImageType(file.contentType)
}
