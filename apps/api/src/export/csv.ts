import {
  type ColumnsResult,
  type CustomFilterField,
  DEFAULT_LIST_COLUMNS,
  type FilterEntity,
  parseColumns,
} from '@alpi/shared'

// Выгрузка списков в CSV (тикет crm-deals/12): текущие колонки и фильтр списка, с охватом
// пользователя, потоком — строки уходят клиенту порциями по мере чтения из базы. Право —
// «выгрузка в файл» (`export`), каждая выгрузка пишется в журнал опасных действий
// (export.downloaded). Файл — UTF-8 с BOM: так Excel открывает кириллицу без выбора кодировки.

/** Метка порядка байтов UTF-8: Excel по ней узнаёт кодировку файла. */
export const UTF8_BOM = '\uFEFF'

/** Строк в одной порции чтения из базы. */
export const EXPORT_BATCH = 500

/** Язык заголовков и значений файла. */
export type ExportLanguage = 'uk' | 'ru'

/**
 * Значение ячейки до записи в CSV. `safe` — текст, который уже проверила функция своей колонки
 * (phoneCell, listCell): csvCell апостроф к нему не добавляет.
 */
export type CsvValue = string | number | boolean | null | { readonly safe: string }

/**
 * Телефон с «+» вне колонок телефонов (тикет crm-filters/43): дальше цифра или скобка и только
 * цифры, пробелы, скобки и дефисы. Ни имени функции, ни ссылки на ячейку в нём нет, чужую формулу
 * он не выполнит. Но номер из одних цифр и дефисов Excel посчитает: «+380-67-123» — это 190. В
 * колонках телефонов такой номер — с апострофом (isPlainPhone). «-2-3» — не телефон.
 */
const PHONE = /^\+[(\d][\d ()-]*$/

/**
 * Знаки, с которых начинается формула, — для скобок [] выражения. Полноширинные «＝＋－＠» Excel может
 * принять за обычные (https://owasp.org/www-community/attacks/CSV_Injection).
 */
const FORMULA_SIGNS = '=+\\-@＝＋－＠'
/** Начало ячейки, которую сочтут формулой: знак, табуляция или перевод строки. */
const FORMULA = new RegExp(`^[${FORMULA_SIGNS}\\t\\r\\n]`)

// Телефон в колонке телефонов (тикет crm-filters/44) — разрешающий список на всё значение: знаки
// PHONE, ещё точки и добавочный номер из закрытого перечня слов. Перед добавочным — цифра:
// «+1-x12» — формула со ссылкой на ячейку X12. «+1 x12» — не формула: пробел в Excel пересекает
// только ссылки, число им быть не может ([MS-XLS], Rgce: binary-reference-expression = 2ref).
const PHONE_SHAPE = /^\+?[(\d][\d ().-]*$/
const PHONE_EXTENSION = /^\+?[(\d][\d ().-]*\d ?(?:доб\.|вн\.|внутр\.|ext\.|x) ?\d+$/
/**
 * Из-за чего запись — не выражение: пробел или скобка между цифрами, две точки подряд в числе. Без
 * этого «+380-67-123» Excel вычислил бы как 190, а «+380.67» — число.
 */
const NOT_COMPUTED = /\d +\d|\d *\(|\) *[\d(]|\.\d*\./
/** Точки только между тысячами или датой: где-то это число, где-то — дата. */
const DOTTED_NUMBER = /^\+?(?:\d{1,3}(?:\.\d{3})+|\d{1,2}\.\d{1,2}\.\d{2,4})$/

/**
 * Международный номер с точками (тикет crm-build/41): от 10 до 15 цифр, после первых — только тройки. Где
 * точка отделяет тысячи, программа покажет число без «+», как и у «+380671234567»: ни формулой, ни датой
 * запись не станет. Короче — «+1.234», «+380.671.234» — это уже обычное число, не номер.
 */
const DOTTED_PHONE = /^\+[1-9]\d{0,2}(?:\.\d{3}){3,4}$/

/** Телефон, который и с «+» в начале можно вывести без апострофа: ни формула, ни выражение. */
const isPlainPhone = (value: string): boolean =>
  PHONE_EXTENSION.test(value) ||
  /^\+?\d+$/.test(value) ||
  DOTTED_PHONE.test(value) ||
  (PHONE_SHAPE.test(value) && NOT_COMPUTED.test(value) && !DOTTED_NUMBER.test(value))

const guarded = (text: string): string => (FORMULA.test(text) ? `'${text}` : text)

/** Ячейка колонки телефонов: телефон — как введён, похожее на формулу — с апострофом. */
export const phoneCell = (phone: string | null): CsvValue =>
  phone === null ? null : { safe: isPlainPhone(phone) ? phone : guarded(phone) }

/** Начало формулы в начале значения или после разделителя, по которому файл делят на ячейки. */
const FORMULA_INSIDE = new RegExp(`((?:^|[;,\\t\\r\\n])[\\s"]*)(?=[${FORMULA_SIGNS}])`, 'g')

/**
 * Ячейка с перечнем через запятую (тикет crm-filters/44): телефоны или email контакта. Проверяется
 * каждое значение и вся ячейка. Перечень с «+» в начале — всегда с апострофом: где дробная часть
 * отделяется запятой, «+380…, +380…» — сумма двух чисел.
 */
export function listCell(values: readonly string[]): CsvValue {
  const [first] = values
  if (first === undefined) return null
  if (values.length === 1 && isPlainPhone(first)) return { safe: first }
  const text = values
    .map((value) => (isPlainPhone(value) ? value : value.replace(FORMULA_INSIDE, "$1'")))
    .join(', ')
  return { safe: guarded(text) }
}

/**
 * Ячейка CSV (RFC 4180): кавычки — при запятой, кавычке, переводе строки. Текст, который
 * Excel принял бы за формулу (FORMULA), начинается с апострофа: иначе открытие выгрузки выполнило
 * бы чужую формулу из названия сделки (CSV injection). Без апострофа — только телефон (PHONE); у
 * колонок телефонов правило своё (phoneCell).
 */
export function csvCell(value: CsvValue): string {
  if (value === null) return ''
  if (typeof value === 'number') return String(value)
  if (typeof value === 'boolean') return value ? '1' : '0'
  const text = typeof value === 'object' ? value.safe : PHONE.test(value) ? value : guarded(value)
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text
}

export function csvRow(values: readonly CsvValue[]): string {
  return `${values.map(csvCell).join(',')}\r\n`
}

/**
 * Колонки выгрузки из параметра `columns=a,b,c`; нет параметра — колонки по умолчанию.
 * Пользовательские поля — `custom.<id|код>` из каталога `custom` (тикет crm-fields/07); поле не
 * из каталога — `unknownCustomField` (ответ 422 CUSTOM_FIELD_UNKNOWN), незнакомая колонка —
 * `unknownColumn`: отказ с её названием (unknownColumnText), а не пустой столбец в файле.
 */
export function readColumns(
  entity: FilterEntity,
  raw: string | undefined,
  custom: readonly CustomFilterField[] = [],
): ColumnsResult {
  if (raw === undefined) return { ok: true, columns: [...DEFAULT_LIST_COLUMNS[entity]] }
  return parseColumns(
    entity,
    raw.split(',').filter((column) => column !== ''),
    custom,
  )
}

/** Текст отказа на перечень колонок: какая колонка не знакома; перечень пуст — без текста. */
export const unknownColumnText = ({
  unknownColumn,
}: {
  unknownColumn?: string
}): string | undefined =>
  unknownColumn === undefined ? undefined : `незнакомая колонка «${unknownColumn}»`

export function readLanguage(raw: string | undefined): ExportLanguage | null {
  if (raw === undefined) return 'uk'
  return raw === 'uk' || raw === 'ru' ? raw : null
}

/** Заголовки колонок по языкам. */
const HEADERS: Record<ExportLanguage, Record<string, string>> = {
  uk: {
    title: 'Назва',
    pipeline: 'Воронка',
    stage: 'Етап',
    status: 'Статус',
    amount: 'Сума',
    currency: 'Валюта',
    owner: 'Відповідальний',
    contact: 'Контакт',
    organization: 'Організація',
    createdAt: 'Створено',
    stageChangedAt: 'Зміна етапу',
    wonAt: 'Виграно',
    lostAt: 'Програно',
    lostReason: 'Причина програшу',
    archivedAt: 'Архів',
    name: "Ім'я",
    phone: 'Телефон',
    email: 'Email',
    language: 'Мова',
    possibleDuplicate: 'Можливий дубль',
    updatedAt: 'Змінено',
    address: 'Адреса',
    website: 'Сайт',
  },
  ru: {
    title: 'Название',
    pipeline: 'Воронка',
    stage: 'Этап',
    status: 'Статус',
    amount: 'Сумма',
    currency: 'Валюта',
    owner: 'Ответственный',
    contact: 'Контакт',
    organization: 'Организация',
    createdAt: 'Создано',
    stageChangedAt: 'Смена этапа',
    wonAt: 'Выиграно',
    lostAt: 'Проиграно',
    lostReason: 'Причина проигрыша',
    archivedAt: 'Архив',
    name: 'Имя',
    phone: 'Телефон',
    email: 'Email',
    language: 'Язык',
    possibleDuplicate: 'Возможный дубль',
    updatedAt: 'Изменено',
    address: 'Адрес',
    website: 'Сайт',
  },
}

/** Строка заголовков; `extra` — заголовки колонок пользовательских полей (export/custom.ts). */
export function csvHeader(
  columns: readonly string[],
  language: ExportLanguage,
  extra: Record<string, string> = {},
): string {
  return csvRow(columns.map((column) => extra[column] ?? HEADERS[language][column] ?? column))
}

/** Статусы сделки по языкам. */
export const STATUS_LABELS: Record<ExportLanguage, Record<string, string>> = {
  uk: { open: 'Відкрита', won: 'Виграна', lost: 'Програна' },
  ru: { open: 'Открыта', won: 'Выиграна', lost: 'Проиграна' },
}

/** «Общая очередь» вместо пустого ответственного. */
export const QUEUE_LABEL: Record<ExportLanguage, string> = {
  uk: 'Без відповідального',
  ru: 'Без ответственного',
}

/**
 * Ответ-файл: строки идут из `rows` по мере готовности. `rows` сам открывает транзакции
 * проекта на каждую порцию: транзакция запроса к этому времени уже закрыта.
 */
export function csvResponse(filename: string, rows: AsyncGenerator<string>): Response {
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await rows.next()
        if (next.done) controller.close()
        else controller.enqueue(encoder.encode(next.value))
      } catch (error) {
        console.error('выгрузка CSV прервана', error)
        controller.error(error)
      }
    },
    async cancel() {
      await rows.return(undefined)
    },
  })
  return new Response(stream, {
    status: 200,
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="${filename}"`,
      'cache-control': 'no-store',
    },
  })
}

/** Имя файла: список и дата выгрузки (UTC). */
export function exportFilename(entity: FilterEntity, now = new Date()): string {
  return `${entity}-${now.toISOString().slice(0, 10)}.csv`
}
