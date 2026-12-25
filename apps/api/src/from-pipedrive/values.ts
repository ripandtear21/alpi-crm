import {
  noteToPlainText,
  phoneText,
  type UnacceptedField,
  type UnacceptedReason,
  type UnacceptedValue,
} from '@alpi/shared'
import { MAX_KEYS } from '../contacts/phones.ts'

// Непринятые значения Pipedrive словами карточки (тикет crm-pipedrive-sync/45): из разделов строки
// `pipedrive_unmapped` (пишет apps/api/src/pipedrive-sync) — строки блока «Из Pipedrive». Здесь только
// разбор уже прочитанного, без базы; права и запросы — unaccepted.ts.
//
// - Перечень закрытый: показывается только то, что названо в STANDARD, LINE_PARTS и FILE_REASONS.
//   Остальное — служебное (номера меток и лидов, исходный HTML заметки, ждущий картинки, память о
//   переезде) — в ответ не попадает, и новый раздел синхронизации сам на экране не появится.
// - Форма значений — та, что приходит из Pipedrive: её никто не проверял, поэтому всё читается с
//   запасом, а негодное становится пустым значением, не ошибкой карточки.
// - Адрес с ключом или временной подписью отдаётся без них (publicText).

const item = (
  part: Pick<UnacceptedValue, 'kind' | 'reason'> & Partial<UnacceptedValue>,
): UnacceptedValue => ({
  field: null,
  name: null,
  nameRu: null,
  key: null,
  value: null,
  label: null,
  size: null,
  ...part,
})

export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** Раздел строки `pipedrive_unmapped`; нет его или он не объект — пусто. */
const entries = (section: unknown): [string, unknown][] =>
  isObject(section) ? Object.entries(section) : []

// Ключи в тексте. Значение ключа стоит после `=`, поэтому у куска без пробелов с секретным именем остаётся
// только начало — до первого разделителя параметров или до `=`. Где кончается адрес и чей параметр, решать
// не нужно: лишнее вырезать безопаснее, чем отдать ключ. Всё — за один проход по тексту.

/** Имена параметров, которые открывают чужое: ключи, пароли, временные подписи хранилищ. */
const SECRET_NAME =
  /token|secret|password|pwd|signature|credential|policy|expires|apikey|x-amz-|key$|(?:^|[^a-z])sig$/i
/** `?`, `#`, `;`, `&` — и закодированные, сколько бы раз их ни кодировали (`%3F`, `%253F`). */
const DELIMITER = /[?#;&]|%(?:25)*(?:3f|23|3b|26)/i
const EQUALS = /=|%(?:25)*3d/i

/** Знаки ASCII вместо `%XX`, во вложенных адресах тоже (`%253D` → `=`); негодное остаётся как есть. */
const decoded = (text: string): string =>
  text.replace(/%(?:25)*([0-7][\da-f])/gi, (_, hex: string) =>
    String.fromCharCode(Number.parseInt(hex, 16)),
  )

/** Без имени и пароля в адресе любой схемы: `https://имя:пароль@сайт`. */
const withoutLogin = (text: string): string => text.replace(/(:\/\/)[^\s/?#]*@/g, '$1')

/** Есть ли в тексте значение секретного параметра. */
const leaks = (text: string): boolean =>
  decoded(text)
    .split('=')
    .slice(0, -1)
    .some((before) => SECRET_NAME.test(before.split(DELIMITER).at(-1) ?? ''))

/** Кусок текста без пробелов — без ключей; у адресов Pipedrive параметров нет вовсе. */
function publicPart(raw: string): string {
  const open = withoutLogin(raw)
  const plain = decoded(open)
  const bare = withoutLogin(plain)
  const part = bare === plain ? open : bare
  const head = part.split(DELIMITER, 1)[0] ?? ''
  if (leaks(head)) return `${head.split(EQUALS, 1)[0]}=…`
  return leaks(part) || /pipedrive\.com/i.test(plain) ? head : part
}

/** Текст без ключей, временных подписей, имён и паролей в адресах. */
export const publicText = (text: string): string => text.replace(/\S+/g, publicPart)

/** Значение Pipedrive текстом: строка, число, список, составное (`value`, `until`, `currency`). */
export function valueText(raw: unknown): string | null {
  if (typeof raw === 'string') return publicText(raw.trim()) || null
  if (typeof raw === 'number' || typeof raw === 'boolean') return String(raw)
  if (Array.isArray(raw)) {
    return raw.flatMap((part: unknown) => valueText(part) ?? []).join(', ') || null
  }
  if (!isObject(raw)) return null
  const main = valueText(raw.value ?? raw.amount ?? raw.label ?? raw.name ?? raw.id)
  const until = valueText(raw.until)
  const range = main !== null && until !== null ? `${main} – ${until}` : (main ?? until)
  const currency = valueText(raw.currency)
  return range !== null && currency !== null ? `${range} ${currency}` : range
}

/** Имя персоны целиком: полное, а без него — имя и фамилия. */
function personName(raw: unknown): string | null {
  if (!isObject(raw)) return valueText(raw)
  const parts = [valueText(raw.first_name), valueText(raw.last_name)]
  return valueText(raw.name) ?? (parts.filter((part) => part !== null).join(' ') || null)
}

/** Поле раздела `standard_fields`: причина и, если значение не простое, его чтение. */
interface StandardField {
  reason: UnacceptedReason
  read?: (raw: unknown) => string | null
}

const tooLong: StandardField = { reason: 'too_long' }
const badDate: StandardField = { reason: 'bad_date' }
const badTime: StandardField = { reason: 'bad_time' }
const noField: StandardField = { reason: 'no_field' }

const DEAL_FIELDS = {
  title: tooLong,
  value: { reason: 'out_of_range' },
  expected_close_date: badDate,
} as const satisfies Partial<Record<UnacceptedField, StandardField>>

/** Записи, у строки `pipedrive_unmapped` которых бывают поля. */
export type FieldsType = 'deal' | 'lead' | 'contact' | 'organization' | 'task'

/** Поля записи, которые показывает блок; телефоны и email персоны — contactKeys. */
const STANDARD: Record<FieldsType, Partial<Record<UnacceptedField, StandardField>>> = {
  deal: DEAL_FIELDS,
  lead: {
    ...DEAL_FIELDS,
    source_name: noField,
    origin: noField,
    channel: noField,
    add_time: noField,
  },
  contact: {
    name: { reason: 'too_long', read: personName },
    job_title: tooLong,
    birthday: badDate,
  },
  organization: { name: tooLong, address: tooLong },
  task: {
    subject: tooLong,
    due_date: badDate,
    due_time: badTime,
    duration: badTime,
    priority: { reason: 'unknown_priority' },
    // Заметка Pipedrive — HTML; карточка задачи показывает текст.
    note: {
      reason: 'too_long',
      read: (raw) => (typeof raw === 'string' ? valueText(noteToPlainText(raw)) : null),
    },
    location: tooLong,
  },
}

/** Непринятые поля записи `type` из раздела `standard_fields`, в порядке STANDARD. */
export function standardItems(type: FieldsType, section: unknown): UnacceptedValue[] {
  if (!isObject(section)) return []
  return Object.entries(STANDARD[type]).flatMap(([field, { reason, read = valueText }]) =>
    Object.hasOwn(section, field)
      ? [
          item({
            kind: 'field',
            field: field as UnacceptedField,
            value: read(section[field]),
            reason,
          }),
        ]
      : [],
  )
}

/** Телефоны и email персоны, которых нет у контакта; `phones` — номера контакта в CRM. */
export function contactKeys(section: unknown, phones: ReadonlySet<string>): UnacceptedValue[] {
  if (!isObject(section)) return []
  const list = (raw: unknown) => (Array.isArray(raw) ? (raw as unknown[]) : [])
  const rejected = list(section.phones).map((raw) => {
    const value = valueText(isObject(raw) ? raw.value : raw)
    const label = isObject(raw) ? valueText(raw.label) : null
    return item({ kind: 'field', field: 'phones', value, label, reason: phoneReason(value, label) })
  })
  const emails = list(section.emails).map((raw) =>
    item({ kind: 'field', field: 'emails', value: valueText(raw), reason: 'bad_email' }),
  )
  return [...rejected, ...emails]

  function phoneReason(value: string | null, label: string | null): UnacceptedReason {
    const phone = value === null ? null : phoneText(value)
    if (phone === null) return 'bad_phone'
    // Номер записан, а не принята подпись. Его могли потом убрать в CRM — тогда место у контакта есть.
    const labelOnly = phones.has(phone) || (label !== null && phones.size < MAX_KEYS)
    return labelOnly ? 'phone_label' : 'phone_limit'
  }
}

/** Поле CRM, связанное с полем Pipedrive. */
export interface LinkedField {
  name: string
  nameRu: string | null
  type: string
}

/** Своё поле с непринятым значением; `field` null — поля в CRM нет, известен только ключ. */
export function customItem(key: string, raw: unknown, field: LinkedField | null): UnacceptedValue {
  const value = valueText(raw)
  return field === null
    ? item({ kind: 'custom', key, value, reason: 'no_field' })
    : item({
        kind: 'custom',
        name: field.name,
        nameRu: field.nameRu,
        value,
        reason: customReason(field.type, value),
      })
}

/** Номера вариантов или участника: так Pipedrive хранит список и пользователя. */
const IDS = /^\d+(, ?\d+)*$/

function customReason(type: string, value: string | null): UnacceptedReason {
  const ids = value !== null && IDS.test(value)
  if (ids && (type === 'single_option' || type === 'multi_option')) return 'unknown_option'
  if (ids && type === 'user') return 'unknown_user'
  return type === 'date' || type === 'date_range' ? 'bad_date' : 'bad_value'
}

/** Число с единицей: процент скидки и налога, сумма — без неё. */
const percent = (raw: unknown, isPercent: boolean) => {
  const value = valueText(raw)
  return value !== null && isPercent ? `${value} %` : value
}

/** Часть строки товара: что в ней не принято. */
const LINE_PARTS: Partial<
  Record<
    UnacceptedField,
    (
      raw: unknown,
      line: Record<string, unknown>,
    ) => Pick<UnacceptedValue, 'reason'> & Partial<UnacceptedValue>
  >
> = {
  product_variation_id: (raw) => ({ value: valueText(raw), reason: 'no_field' }),
  is_enabled: () => ({ reason: 'disabled_line' }),
  quantity: (raw) => ({ value: valueText(raw), reason: 'out_of_range' }),
  item_price: (raw) => ({
    value: valueText(raw),
    reason: Number(raw) < 0 ? 'negative_price' : 'out_of_range',
  }),
  discount: (raw, line) => ({
    value: percent(raw, line.discount_type !== 'amount'),
    reason: 'out_of_range',
  }),
  tax: (raw, line) => ({
    value: percent(raw, true),
    label: valueText(line.tax_method),
    reason: 'out_of_range',
  }),
  comments: (raw) => ({ value: valueText(raw), reason: 'too_long' }),
}

/** Непринятое в строках товаров; `names` — id строки Pipedrive → товар строки в CRM. */
export function lineItems(section: unknown, names: ReadonlyMap<string, string>): UnacceptedValue[] {
  return entries(section).flatMap(([id, line]) =>
    isObject(line)
      ? Object.entries(LINE_PARTS).flatMap(([field, read]) =>
          Object.hasOwn(line, field)
            ? [
                item({
                  kind: 'product',
                  field: field as UnacceptedField,
                  name: names.get(id) ?? null,
                  ...read(line[field], line),
                }),
              ]
            : [],
        )
      : [],
  )
}

/**
 * Причины файлов, которых у записи нет. Прежней `remote` здесь нет: её файл ещё переносится и станет
 * строкой файла (files.ts).
 */
const FILE_REASONS: Readonly<Record<string, UnacceptedReason>> = {
  no_url: 'file_no_url',
  too_large: 'file_too_large',
  empty: 'file_empty',
}

/** Файлы записи, которые не перенеслись. Адреса у них нет: внешний файл с адресом — уже строка файла. */
export function fileItems(section: unknown): UnacceptedValue[] {
  return entries(section).flatMap(([, file]) => {
    if (!isObject(file)) return []
    const reason = Object.hasOwn(FILE_REASONS, String(file.reason))
      ? FILE_REASONS[String(file.reason)]
      : undefined
    if (reason === undefined) return []
    return [
      item({
        kind: 'file',
        name: valueText(file.name),
        label: valueText(file.remote),
        reason,
        size: typeof file.size === 'number' && file.size >= 0 ? file.size : null,
      }),
    ]
  })
}
