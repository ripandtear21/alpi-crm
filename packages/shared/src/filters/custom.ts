import { FIELD_ENTITIES, type FieldEntity, type FieldType } from '../fields/index.ts'
import { isCalendarDay } from '../fields/values.ts'
import { hasNul } from '../nul.ts'
import { normalizeEmail, phoneText } from '../phone.ts'
import type { ConditionEntity, FilterEntity, FilterOperator } from './index.ts'
import { FILTER_LIMITS, LIST_TOO_LONG } from './limits.ts'

// Пользовательские поля в фильтрах, колонках и сортировке списков (тикет crm-fields/07).
//
// Условие ссылается на поле строкой `custom.<id>` — так фильтр хранится (сохранённые фильтры
// переживают смену кода). Запросы `/api/v1` принимают и код: `custom.<код>`; parseFilter
// приводит его к id. Код поля не содержит `-`, id — uuid, поэтому их не спутать. У интервала
// дат условие — на начало или конец: `custom.<id>.start`, `custom.<id>.end`.
//
// Поля, которых пользователь не видит (скрытая группа, архив, окончательное удаление), в
// каталог, переданный parseFilter, не попадают: условие по ним — как по неизвестному полю.
//
// Фильтр сделок ставит условия и по пользовательским полям основного контакта и организации
// сделки (тикет crm-filters/16): `contact.custom.<id|код>`, `organization.custom.<id|код>`. Их
// поля — в том же каталоге сделок с отметкой `via`; поле без отметки — поле самой сделки.
// Колонки и сортировка списка берут только поля без отметки.
//
// Фильтр задач (тикет crm-filters/17) своих пользовательских полей не имеет: его каталог — поля
// сделки, контакта и организации задачи с отметкой `via` (`deal.custom.<id|код>`,
// `contact.custom.…`, `organization.custom.…`).
//
// Фильтры контактов и организаций (тикет crm-filters/22) — свои поля и поля связанных записей с
// отметкой `via`: у контактов — `organization.custom.…` и `deal.custom.…`, у организаций —
// `contact.custom.…` и `deal.custom.…`.

/** Префикс пользовательского поля в условии, колонке и сортировке. */
export const CUSTOM_FIELD_PREFIX = 'custom.'

/** Список фильтра → сущность пользовательских полей. */
export const FILTER_FIELD_ENTITY: Record<FilterEntity, FieldEntity> = {
  deals: 'deal',
  contacts: 'contact',
  organizations: 'organization',
}

/** Связанные записи сделки, по чьим пользовательским полям фильтруют сделки. */
export const RELATED_CUSTOM_RECORDS = ['contact', 'organization'] as const
export type RelatedCustomRecord = (typeof RELATED_CUSTOM_RECORDS)[number]

/**
 * Чьи пользовательские поля с префиксом записи (`via`) принимает фильтр сущности: у контактов —
 * организации контакта и его сделок, у организаций — её людей и сделок (тикет crm-filters/22).
 */
export const CUSTOM_FIELD_VIAS: Record<ConditionEntity, readonly FieldEntity[]> = {
  deals: RELATED_CUSTOM_RECORDS,
  contacts: ['organization', 'deal'],
  organizations: ['contact', 'deal'],
  tasks: FIELD_ENTITIES,
}

/** Есть ли у сущности фильтра свои пользовательские поля (`custom.<id>`): у задач — нет. */
export function hasOwnCustomFields(entity: ConditionEntity): boolean {
  return entity !== 'tasks'
}

/** Что фильтру, колонкам и сортировке нужно знать о пользовательском поле. */
export interface CustomFilterField {
  id: string
  code: string
  type: FieldType
  /**
   * Поле связанной записи: основного контакта или организации сделки (каталог сделок), сделки,
   * контакта или организации задачи (каталог задач), сделки и организации контакта, сделки и
   * людей организации (каталоги контактов и организаций); нет — своё.
   */
  via?: FieldEntity
}

/** Часть значения интервала дат. */
export type DateRangePart = 'start' | 'end'

/** Ссылка на пользовательское поле: id или код и часть интервала дат. */
export interface CustomFieldRef {
  /** id или код. */
  key: string
  part?: DateRangePart
  /** Поле связанной записи: `contact.custom.…`, `organization.custom.…`, `deal.custom.…`. */
  via?: FieldEntity
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const KEY =
  /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[a-z][a-z0-9_]{0,62})$/i

/** Ссылка из `custom.<id|код>[.start|.end]`; не ссылка на пользовательское поле — null. */
export function parseCustomRef(field: string): CustomFieldRef | null {
  if (!field.startsWith(CUSTOM_FIELD_PREFIX)) return null
  const [key, part, ...rest] = field.slice(CUSTOM_FIELD_PREFIX.length).split('.')
  if (key === undefined || !KEY.test(key) || rest.length > 0) return null
  if (part === undefined) return { key }
  return part === 'start' || part === 'end' ? { key, part } : null
}

/**
 * Ссылка на пользовательское поле в условии фильтра: своё (`custom.…`, как parseCustomRef) или
 * связанной записи (`deal.custom.…`, `contact.custom.…`, `organization.custom.…` — с `via`);
 * иначе null. Какие `via` принимает сущность — CUSTOM_FIELD_VIAS.
 */
export function parseAnyCustomRef(field: string): CustomFieldRef | null {
  const own = parseCustomRef(field)
  if (own) return own
  for (const via of FIELD_ENTITIES) {
    if (!field.startsWith(`${via}.`)) continue
    const ref = parseCustomRef(field.slice(via.length + 1))
    return ref ? { ...ref, via } : null
  }
  return null
}

/**
 * Поле каталога по ссылке: по id (без учёта регистра) или коду; нет — undefined. `via` — поле
 * связанной записи сделки; без него — только поля самого списка.
 */
export function findCustomField<F extends CustomFilterField>(
  catalog: readonly F[],
  key: string,
  via?: FieldEntity,
): F | undefined {
  // Поле другой записи (или своё — по ссылке на связанную) не подходит, даже с тем же id.
  const fields = catalog.filter((field) => field.via === via)
  if (UUID.test(key)) {
    const id = key.toLowerCase()
    return fields.find((field) => field.id === id)
  }
  return fields.find((field) => field.code === key)
}

/** Поле каталога, на которое ссылается условие `field` (своё или связанной записи); нет — undefined. */
export function customFieldOf<F extends CustomFilterField>(
  catalog: readonly F[],
  field: string,
): F | undefined {
  const ref = parseAnyCustomRef(field)
  return ref ? findCustomField(catalog, ref.key, ref.via) : undefined
}

/**
 * Строка условия, колонки и сортировки для поля: `custom.<id>[.часть]`; у поля связанной записи
 * сделки — с её префиксом: `contact.custom.<id>`.
 */
export function customFieldKey(id: string, part?: DateRangePart, via?: FieldEntity): string {
  return `${via ? `${via}.` : ''}${CUSTOM_FIELD_PREFIX}${id}${part ? `.${part}` : ''}`
}

const TEXT_TYPES: readonly FieldType[] = ['text', 'long_text', 'phone', 'email', 'url', 'address']

/** Текстовый тип: операторы текста, сравнение без учёта регистра. */
export function isCustomTextType(type: FieldType): boolean {
  return TEXT_TYPES.includes(type)
}
const ORDERED_TYPES: readonly FieldType[] = ['number', 'money', 'date', 'time']

const TEXT_OPERATORS: readonly FilterOperator[] = [
  'eq',
  'neq',
  'contains',
  'not_contains',
  'starts_with',
  'not_starts_with',
  'empty',
  'not_empty',
]
/** Число, деньги, дата, время, начало и конец интервала дат. */
const ORDERED_OPERATORS: readonly FilterOperator[] = [
  'eq',
  'neq',
  'lt',
  'lte',
  'gt',
  'gte',
  'between',
  'empty',
  'not_empty',
]

/**
 * Операторы пользовательского поля — те же, что у системного поля того же типа (тикет
 * crm-filters/02, таблица spec.md «Операторы по типам полей»), «пусто» и «не пусто» — у всех
 * типов. Текст — =, ≠, содержит, не содержит, начинается с, не начинается с; число, деньги,
 * дата, время — =, ≠, <, ≤, >, ≥, между; интервал дат целиком — включает (дата внутри), его
 * начало и конец — операторы даты; один вариант — =, ≠, любой из, ни один из; несколько
 * вариантов — ровно этот набор (=), не этот набор (≠), содержит все, содержит не все, любой из,
 * ни один из; да/нет — =, ≠; пользователь — = (в том числе «я»), ≠, любой из, ни один из,
 * належить команді. Часть у другого типа — без операторов.
 */
export function customOperators(type: FieldType, part?: DateRangePart): readonly FilterOperator[] {
  if (type === 'date_range') return part ? ORDERED_OPERATORS : ['includes', 'empty', 'not_empty']
  if (part) return []
  if (TEXT_TYPES.includes(type)) return TEXT_OPERATORS
  if (ORDERED_TYPES.includes(type)) return ORDERED_OPERATORS
  switch (type) {
    case 'single_option':
      return ['eq', 'neq', 'in', 'not_in', 'empty', 'not_empty']
    case 'multi_option':
      return ['eq', 'neq', 'contains', 'not_contains', 'in', 'not_in', 'empty', 'not_empty']
    case 'boolean':
      return ['eq', 'neq', 'empty', 'not_empty']
    case 'user':
      return ['eq', 'neq', 'in', 'not_in', 'in_team', 'empty', 'not_empty']
    default:
      return []
  }
}

/** Можно ли сортировать список по полю: у «несколько вариантов» одного значения нет. */
export function customSortable(type: FieldType): boolean {
  return type !== 'multi_option'
}

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/
const MAX_USER_ID = 100

/** Одиночное значение условия по полю `type` с оператором `op`: null — не годится. */
function readCustomScalar(
  type: FieldType,
  op: FilterOperator,
  value: unknown,
): string | number | boolean | null {
  // Символ с кодом 0 база не примет ни в тексте, ни в id пользователя.
  if (typeof value === 'string' && hasNul(value)) return null
  if (TEXT_TYPES.includes(type)) {
    if (typeof value !== 'string') return null
    const text = value.trim()
    if (text === '' || text.length > FILTER_LIMITS.text) return null
    // «Равно» и «не равно» (тикет crm-fields/02): телефон — номер в любой записи, сравнивает его
    // сервер по ключу номера (phoneKey, тикет crm-deals/18); email — нижний регистр.
    const exact = op === 'eq' || op === 'neq'
    if (exact && type === 'phone') return phoneText(text)
    if (exact && type === 'email') return normalizeEmail(text)
    return text
  }
  switch (type) {
    case 'number':
    case 'money':
      return typeof value === 'number' &&
        Number.isFinite(value) &&
        Math.abs(value) <= FILTER_LIMITS.number
        ? value
        : null
    case 'date':
    case 'date_range':
      return isCalendarDay(value) ? value : null
    case 'time':
      return typeof value === 'string' && TIME.test(value) ? value : null
    case 'single_option':
    case 'multi_option':
      return typeof value === 'string' && UUID.test(value) ? value.toLowerCase() : null
    case 'boolean':
      return typeof value === 'boolean' ? value : null
    case 'user':
      return typeof value === 'string' && value !== '' && value.length <= MAX_USER_ID ? value : null
    default:
      return null
  }
}

export type CustomValueRead =
  | { ok: true; value?: string | number | boolean | readonly string[] | readonly number[] }
  | { ok: false; message: string; listLimit?: number }

/** Операторы «несколько вариантов», у которых значение — набор вариантов. */
const OPTION_SET_OPERATORS: readonly FilterOperator[] = ['eq', 'neq', 'contains', 'not_contains']

/**
 * Значение условия по пользовательскому полю (оператор уже проверен customOperators):
 * у empty / not_empty значения нет; in / not_in и у «несколько вариантов» eq / neq / contains /
 * not_contains — непустой список без повторов; between — пара [от, до], от ≤ до; in_team — id
 * команды; includes — дата; остальное — одно значение.
 */
export function readCustomValue(
  type: FieldType,
  op: FilterOperator,
  value: unknown,
): CustomValueRead {
  if (op === 'empty' || op === 'not_empty' || op === 'first_in_pipeline') {
    return value === undefined ? { ok: true } : { ok: false, message: 'у оператора нет значения' }
  }
  if (op === 'in_team') {
    return typeof value === 'string' && UUID.test(value)
      ? { ok: true, value: value.toLowerCase() }
      : { ok: false, message: 'ожидается id команды' }
  }
  if (op === 'includes') {
    return isCalendarDay(value) ? { ok: true, value } : { ok: false, message: 'ожидается дата' }
  }
  const optionSet = type === 'multi_option' && OPTION_SET_OPERATORS.includes(op)
  if (op === 'in' || op === 'not_in' || optionSet) {
    if (!Array.isArray(value) || value.length === 0) {
      return { ok: false, message: 'ожидается непустой список значений' }
    }
    if (value.length > FILTER_LIMITS.listValues) return { ok: false, ...LIST_TOO_LONG }
    const read: string[] = []
    for (const item of value) {
      const scalar = readCustomScalar(type, op, item)
      if (typeof scalar !== 'string') return { ok: false, message: 'значение не той формы' }
      read.push(scalar)
    }
    return { ok: true, value: [...new Set(read)] }
  }
  if (op === 'between') {
    if (!Array.isArray(value) || value.length !== 2) {
      return { ok: false, message: 'ожидается пара значений [от, до]' }
    }
    const from = readCustomScalar(type, op, value[0])
    const to = readCustomScalar(type, op, value[1])
    if (from === null || to === null || typeof from === 'boolean' || typeof to === 'boolean') {
      return { ok: false, message: 'значение не той формы' }
    }
    if (from > to) return { ok: false, message: '«от» больше «до»' }
    return { ok: true, value: [from, to] as readonly string[] | readonly number[] }
  }
  const scalar = readCustomScalar(type, op, value)
  return scalar === null
    ? { ok: false, message: 'значение не той формы' }
    : { ok: true, value: scalar }
}
