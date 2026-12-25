// Непринятые значения Pipedrive (тикет crm-pipedrive-sync/45): что пришло с записью и не поместилось в
// поля CRM. Отдаёт `GET /v1/{deals|contacts|organizations|tasks}/:id/from-pipedrive`
// (apps/api/src/from-pipedrive), показывает блок «Из Pipedrive» карточек (apps/web, from-pipedrive).
// Перечни закрытые: новое слово сервера без текста на экране — ошибка typecheck.

/** Почему CRM не приняла значение. */
export const UNACCEPTED_REASONS = [
  // Длиннее предела CRM: записано не всё.
  'too_long',
  // Число вне границ CRM или с лишними знаками: записано другое.
  'out_of_range',
  'negative_price',
  'bad_date',
  // Время или длительность не разобрались, или у задачи нет даты.
  'bad_time',
  'bad_phone',
  // У номера уже есть другая подпись, или эта длиннее предела.
  'phone_label',
  // У контакта уже наибольшее число номеров.
  'phone_limit',
  'bad_email',
  'unknown_priority',
  'unknown_option',
  'unknown_user',
  // Значение не подходит типу поля.
  'bad_value',
  // У CRM нет такого поля.
  'no_field',
  // Строка товара отключена в Pipedrive, а в CRM — обычная.
  'disabled_line',
  'file_no_url',
  'file_too_large',
  'file_empty',
] as const
export type UnacceptedReason = (typeof UNACCEPTED_REASONS)[number]

/** Поля записи и строки товара, у которых бывает непринятое значение. */
export const UNACCEPTED_FIELDS = [
  'title',
  'value',
  'expected_close_date',
  'source_name',
  'origin',
  'channel',
  'add_time',
  'name',
  'job_title',
  'birthday',
  'phones',
  'emails',
  'address',
  'subject',
  'due_date',
  'due_time',
  'duration',
  'priority',
  'note',
  'location',
  'product_variation_id',
  'is_enabled',
  'quantity',
  'item_price',
  'discount',
  'tax',
  'comments',
] as const
export type UnacceptedField = (typeof UNACCEPTED_FIELDS)[number]

export const UNACCEPTED_KINDS = ['field', 'custom', 'product', 'file'] as const

/** Одно непринятое значение — строка блока. */
export interface UnacceptedValue {
  /** `field` — поле записи, `custom` — своё поле, `product` — строка товара, `file` — файл. */
  kind: (typeof UNACCEPTED_KINDS)[number]
  /** Поле записи или строки товара; у своего поля и файла — null. */
  field: UnacceptedField | null
  /** Название своего поля, товара или файла; нет — null. */
  name: string | null
  /** Русское название своего поля. */
  nameRu: string | null
  /** Ключ поля Pipedrive, у которого нет поля CRM. */
  key: string | null
  /** Исходное значение текстом; показать нечего — null. */
  value: string | null
  /** Подпись телефона, способ налога или место внешнего файла. */
  label: string | null
  reason: UnacceptedReason
  /** Адрес внешнего файла: только `https:`. */
  url: string | null
  /** Размер файла в байтах. */
  size: number | null
}
