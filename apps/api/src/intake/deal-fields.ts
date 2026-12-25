import type { Database } from '@alpi/db'
import {
  type FieldType,
  type FieldValueProblem,
  fullPermissions,
  hasOptions,
  type IntakeDealTarget,
  type IntakeFieldIssueReason,
  type IntakeFieldProblem,
  normalizeEmail,
  type ParsedRegistration,
  type ProjectCurrencies,
} from '@alpi/shared'
import type { Kysely } from 'kysely'
import { projectCurrencies } from '../currencies/store.ts'
import {
  type CustomValues,
  type CustomWrite,
  checkCustom,
  loadCustomRules,
} from '../fields/values.ts'
import { memberIdByEmail } from '../members/active-member.ts'
import { projectTimezone } from '../time-zone/zones.ts'
import type { IntakeSource } from './auth.ts'

// Значения заявки — в поля сделки (тикет crm-intake/16) по соответствиям источника
// (intake_source_field, настройка — sources.ts).
//
// - Здесь значение только приводится к виду, который ждёт поле: число из строки, день из «24.12.2026»,
//   id варианта по названию. Годится ли оно, решает та же проверка, что у создания сделки
//   (fields/values.ts, checkCustom); новых вариантов приём не создаёт.
// - Не подошло — поле остаётся пустым, причина уходит в журнал входящих. Отказа заявке отсюда нет.
// - Число без валюты в денежном поле получает валюту соответствия (тикет crm-build/42); её не выбрали или
//   убрали в архив — причина в журнал. Валюта в самом значении важнее, неузнанная — отказ.
// - Заполненное поле (`current`) не трогается. Два соответствия на одно поле — первое по порядку,
//   чьё значение подошло. Ключа в заявке нет или он пуст — ничего, и предупреждения тоже.
// - Права: пишет источник, а не человек, поэтому группы полей не проверяются; кому поле не видно,
//   не увидит его ни в сделке, ни в журнале (field-view.ts, fieldIssuesFor).
// - Поля самой сделки — сумма, дата закрытия, метки, организация — в deal-targets.ts; значения они
//   разбирают здешними функциями (fieldInput, optionsOf).

/** Значение, не попавшее в поле, как оно лежит в `inbound_request.field_issues`. */
export interface StoredFieldIssue {
  key: string
  fieldId: string | null
  /** Поле самой сделки; у пользовательского поля его нет. */
  target?: IntakeDealTarget
  reason: IntakeFieldIssueReason
}

/** Что записать в `custom` сделки и что не подошло. */
export interface DealFieldsFill {
  write: CustomWrite
  issues: StoredFieldIssue[]
}

/** Поле соответствия, как оно есть сейчас; нет строки описания — `code` null. */
interface FieldState {
  code: string | null
  type: string | null
  field_type: string | null
  archived_at: Date | string | null
  purge_requested_at: Date | string | null
  converting_to: string | null
}

/** Почему соответствие не работает; null — работает. Одно правило для приёма и для экрана. */
export function mappingProblem(field: FieldState): IntakeFieldProblem | null {
  if (field.code === null) return 'field_deleted'
  if (field.archived_at !== null || field.purge_requested_at !== null) return 'field_archived'
  if (field.converting_to !== null) return 'field_converting'
  return field.type === field.field_type ? null : 'field_type_changed'
}

/** Соответствия источников `sourceIds` по порядку, с нынешним состоянием полей. */
export function selectMappings(db: Kysely<Database>, sourceIds: readonly string[]) {
  return db
    .selectFrom('intake_source_field as m')
    .leftJoin('field_definition as f', 'f.id', 'm.field_id')
    .select(['m.id', 'm.intake_source_id', 'm.key', 'm.field_id', 'm.field_type'])
    .select(['m.target', 'm.currency'])
    .select(['f.code', 'f.type', 'f.group_id', 'f.name_uk', 'f.name_ru'])
    .select(['f.archived_at', 'f.purge_requested_at', 'f.converting_to'])
    .where('m.intake_source_id', 'in', sourceIds)
    .orderBy('m.position')
    .orderBy('m.id')
    .execute()
}

// ---- Значение заявки --------------------------------------------------------------------------

export const isBlank = (value: unknown) =>
  value === null ||
  value === undefined ||
  (typeof value === 'string' && value.trim() === '') ||
  (Array.isArray(value) && value.length === 0)

/** Значение ключа `key` заявки: постоянное поле, а нет его — `extra`; нет или пусто — null. */
function sentValue(reg: ParsedRegistration, key: string): unknown {
  const fixed: Record<string, string | null> = {
    ...reg.text,
    event_id: reg.eventId,
    phone: reg.phone ?? reg.phoneRaw,
    email: reg.email ?? reg.emailRaw,
    registered_at: reg.registeredAt,
    owner_email: reg.ownerEmail ?? reg.ownerEmailRaw,
  }
  // hasOwn: ключ `constructor` — это ключ заявки, а не свойство объекта.
  const own = Object.hasOwn(fixed, key) ? fixed[key] : null
  const value = own ?? (Object.hasOwn(reg.extra, key) ? reg.extra[key] : null)
  return isBlank(value) ? null : value
}

/** Соответствия источника, для которых в заявке `reg` есть значение, — вместе с ним. */
export async function sentMappings(
  trx: Kysely<Database>,
  source: IntakeSource,
  reg: ParsedRegistration,
) {
  return (await selectMappings(trx, [source.id]))
    .map((mapping) => ({ ...mapping, value: sentValue(reg, mapping.key) }))
    .filter(({ value }) => value !== null)
}
export type SentMapping = Awaited<ReturnType<typeof sentMappings>>[number]

/** Строка, число и да/нет — строкой; список из них — через запятую. Иначе undefined. */
export function asText(value: unknown): string | undefined {
  if (typeof value === 'string') return value
  if (typeof value === 'boolean') return String(value)
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : undefined
  if (!Array.isArray(value)) return undefined
  const parts = value.map((item) => (Array.isArray(item) ? undefined : asText(item)))
  return parts.every((part) => part !== undefined)
    ? parts.filter((part) => part.trim() !== '').join(', ')
    : undefined
}

/**
 * Число: «1500», «1 500,50», «-3.5». Не угадывается «1,500» (полторы тысячи или полтора) и целое,
 * которое JavaScript не хранит точно, — например номер счёта.
 */
function numberOf(text: string): number | null {
  const trimmed = text.trim()
  if (/^-?[1-9]\d{0,2},\d{3}$/.test(trimmed)) return null
  if (!/^-?(?:\d+|\d{1,3}(?:\s\d{3})+)(?:[.,]\d+)?$/.test(trimmed)) return null
  const value = Number(trimmed.replace(/\s/g, '').replace(',', '.'))
  return Math.abs(value) <= Number.MAX_SAFE_INTEGER ? value : null
}

/** Знак или код валюты для сравнения: без регистра, пробелов и точки в конце («грн.»). */
const signKey = (sign: string) =>
  sign.normalize('NFC').replace(/\s/g, '').toLowerCase().replace(/\.$/, '')

/** Знаки со своей валютой: другую они не называют, даже если этой в списке проекта нет. */
const OWN_SIGNS = new Map([
  ['€', 'EUR'],
  ['₴', 'UAH'],
  ['грн', 'UAH'],
  ['$', 'USD'],
  ['£', 'GBP'],
  ['¥', 'JPY'],
  ['₽', 'RUB'],
  ['р', 'RUB'],
  ['руб', 'RUB'],
])

/** Кто ещё пишет знаком из OWN_SIGNS, а `Intl` этого не знает. */
const SHARED_SIGNS = new Map([
  ['BYN', ['руб']],
  ['EGP', ['£']],
  ['LBP', ['£']],
  ['SDG', ['£']],
  ['WST', ['$']],
])

/**
 * Знаки, по которым валюту не узнать, даже если в списке проекта подходит одна: крона, лей и рупия есть
 * у нескольких стран, «Bs» — боливиано и боливар, «C$» — кордоба и канадский доллар, «CF» — франк Комор и
 * Швейцарии, «FCFA» — два франка, «Kz» — кванза и тенге, «₮» — тугрик и USDT. Одна буква тоже ничего не
 * называет: «100 k» — это тысячи, «100 p» и «100 r» — чаще рубли, чем пула и рэнд.
 */
const AMBIGUOUS_SIGN = /^(?:\p{L}|kr|lei|rs|₩|bs|c\$|cf|fcfa|kz|₮)$/u

const signsByCode = new Map<string, ReadonlySet<string>>()

/** Знаки валюты `code` по `Intl` на языках CRM и на английском: у PLN — «pln» и «zł». */
function currencySigns(code: string): ReadonlySet<string> {
  const known = signsByCode.get(code)
  if (known) return known
  const signs = new Set(SHARED_SIGNS.get(code))
  for (const language of ['uk', 'ru', 'en']) {
    for (const currencyDisplay of ['symbol', 'narrowSymbol'] as const) {
      const format = new Intl.NumberFormat(language, {
        style: 'currency',
        currency: code,
        currencyDisplay,
      })
      const sign = format.formatToParts(1).find(({ type }) => type === 'currency')?.value
      if (sign !== undefined) signs.add(signKey(sign))
    }
  }
  signsByCode.set(code, signs)
  return signs
}

/**
 * Валюта, которую называет «zł», «pln» или «грн.», по списку проекта `currencies` вместе с архивными:
 * про архивную скажет проверка поля. Пустая — такой в списке нет, знак подходит двум валютам списка («$»
 * рядом с CAD), принадлежит другой (OWN_SIGNS) или неоднозначен сам: сумма в чужой валюте хуже
 * незаписанной (тикет crm-build/41).
 */
function namedCurrency(sign: string, currencies: ProjectCurrencies): string {
  const code = sign.toUpperCase()
  if (currencies.has(code)) return code
  const own = OWN_SIGNS.get(sign)
  if (own === undefined && AMBIGUOUS_SIGN.test(sign)) return ''
  const [named = '', ...others] = [...currencies.keys()].filter(
    (listed) => listed === own || currencySigns(listed).has(sign),
  )
  return others.length === 0 && (own === undefined || own === named) ? named : ''
}

/**
 * Деньги: «1500 UAH», «€ 20,50», «100 zł». Валюта не названа — `unnamed`, не узнана — пустая: проверка
 * поля ответит `currency`, как и про код не из списка валют проекта. «1.500» и «1,500» не угадываются: в
 * одних странах это полторы тысячи, в других — полтора. Точка или запятая прямо перед числом или не после
 * буквы — тоже: в «.50» и «$.50» это 0,50, а не 50. «грн. 50» — сокращение.
 */
function moneyOf(text: string, unnamed: string, currencies: ProjectCurrencies): unknown {
  const parts = /^([^\d-]*)(-?\d[\d\s.,]*)(\D*)$/.exec(text.trim())
  const sum = parts?.[2]?.trim()
  const unclear =
    /[.,]$|(?<!\p{L})[.,]/u.test(parts?.[1] ?? '') || /^-?[1-9]\d{0,2}[.,]\d{3}$/.test(sum ?? '')
  const amount = sum === undefined || unclear ? null : numberOf(sum)
  if (amount === null) return text
  const sign = signKey(`${parts?.[1] ?? ''}${parts?.[3] ?? ''}`)
  return { amount, currency: sign === '' ? unnamed : namedCurrency(sign, currencies) }
}

/** Деньги объектом: `{ "amount": 100 }` без валюты получает `unnamed`; та пуста — остаётся как есть. */
function moneyObject(value: unknown, unnamed: string): unknown {
  if (unnamed === '' || typeof value !== 'object' || value === null) return value
  if (Array.isArray(value) || !('amount' in value)) return value
  const { currency } = value as { currency?: unknown }
  return isBlank(currency) ? { ...value, currency: unnamed } : value
}

const YES = ['true', '1', 'yes', 'on', 'так', 'да', '+']
const NO = ['false', '0', 'no', 'off', 'ні', 'нет', '-']

/**
 * Момент со смещением («…Z», «…+02:00») — днём и часами в поясе проекта; без смещения время уже
 * местное. null — в строке нет даты со временем.
 */
function localMoment(text: string, timezone: string): { date: string; time: string } | null {
  const parts =
    /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/i.exec(text)
  const [, date, time, offset] = parts ?? []
  if (date === undefined || time === undefined) return null
  if (offset === undefined) return { date, time }
  const at = new Date(
    `${date}T${time}:00${offset.toUpperCase().replace(/^([+-]\d{2})(\d{2})$/, '$1:$2')}`,
  )
  if (Number.isNaN(at.getTime())) return null
  // Локаль sv-SE пишет «ГГГГ-ММ-ДД ЧЧ:ММ».
  const local = new Intl.DateTimeFormat('sv-SE', {
    timeZone: timezone,
    dateStyle: 'short',
    timeStyle: 'short',
  }).format(at)
  return { date: local.slice(0, 10), time: local.slice(11, 16) }
}

/** День: «2026-12-24», «24.12.2026» или дата со временем. Другое — как прислано. */
function dateOf(raw: string, timezone: string): string {
  const text = raw.trim()
  const [, day, month, year] = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(text) ?? []
  if (day && month && year) return `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`
  return localMoment(text, timezone)?.date ?? text
}

function timeOf(raw: string, timezone: string): string {
  const text = raw.trim()
  const [, hours, minutes] = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(text) ?? []
  if (hours && minutes) return `${hours.padStart(2, '0')}:${minutes}`
  return localMoment(text, timezone)?.time ?? text
}

function dateRangeOf(text: string, timezone: string): unknown {
  const [, from, to] = /^(\S.*?)\s*(?: - |–|—|\/)\s*(\S.*)$/.exec(text.trim()) ?? []
  return from && to ? { from: dateOf(from, timezone), to: dateOf(to, timezone) } : text
}

/** Название варианта (nameKey) → его id. */
type OptionIds = ReadonlyMap<string, string>

export const nameKey = (name: string) => name.normalize('NFC').trim().toLowerCase()

/**
 * id варианта по украинскому или русскому названию, без учёта регистра и пробелов по краям. Такого
 * нет — сама строка: проверка поля ответит `unknown_option`.
 */
const optionOf = (options: OptionIds, text: string) => options.get(nameKey(text)) ?? text

/** Несколько вариантов: списком или строкой через запятую, `;` или с новой строки. */
export function optionsOf(options: OptionIds, value: unknown): unknown {
  if (Array.isArray(value)) {
    return value
      .filter((item) => !isBlank(item))
      .map((item) => {
        const text = Array.isArray(item) ? undefined : asText(item)
        return text === undefined ? item : optionOf(options, text)
      })
  }
  const text = asText(value)
  if (text === undefined) return value
  // Название с запятой внутри — сначала строка целиком.
  const whole = optionOf(options, text)
  if (whole !== text) return [whole]
  return text
    .split(/[,;\n]/)
    .filter((part) => part.trim() !== '')
    .map((part) => optionOf(options, part))
}

/** Самая длинная запись числа, денег, даты и времени; длиннее — разбирать нечего. */
const MAX_PARSED_LENGTH = 200

/**
 * Значение `value` заявки в том виде, который ждёт поле типа `type`; не привелось — как есть.
 * `currency` — валюта денег, в которых она не названа; по `currencies`, списку проекта, узнаётся знак.
 */
export function fieldInput(
  type: FieldType,
  value: unknown,
  {
    options = new Map(),
    timezone,
    currency = '',
    currencies = new Map(),
  }: {
    options?: OptionIds
    timezone: string
    currency?: string
    currencies?: ProjectCurrencies
  },
): unknown {
  if (type === 'multi_option') return optionsOf(options, value)
  const text = asText(value)
  // Объект (деньги, интервал дат в виде API) проверка поля примет сама; остальное — «не тот тип».
  if (text === undefined) return type === 'money' ? moneyObject(value, currency) : value
  if (type === 'single_option') return optionOf(options, text)
  if (text.length > MAX_PARSED_LENGTH) return text
  switch (type) {
    case 'number':
      return typeof value === 'number' ? value : (numberOf(text) ?? text)
    case 'money':
      return moneyOf(text, currency, currencies)
    case 'date':
      return dateOf(text, timezone)
    case 'time':
      return timeOf(text, timezone)
    case 'date_range':
      return dateRangeOf(text, timezone)
    case 'boolean': {
      const word = text.trim().toLowerCase()
      return YES.includes(word) ? true : NO.includes(word) ? false : text
    }
    default:
      return text
  }
}

/** Участник проекта по email (отключённый тоже: его назовёт проверка поля); нет — сама строка. */
async function userOf(db: Kysely<Database>, value: unknown): Promise<unknown> {
  const text = asText(value)
  const email = text === undefined ? null : normalizeEmail(text)
  if (email === null) return value
  return (await memberIdByEmail(db, email)) ?? text
}

// ---- Поля сделки ------------------------------------------------------------------------------

/**
 * Что из значений заявки `mappings` записать в пользовательские поля сделки со значениями `current`
 * (у новой — пусто). Ничего не пишет: запись — у вызывающего, как у создания и правки сделки.
 */
export async function prepareDealFields(
  trx: Kysely<Database>,
  source: IntakeSource,
  mappings: readonly SentMapping[],
  current: CustomValues,
): Promise<DealFieldsFill> {
  // Без прототипа: у поля с кодом `constructor` значения нет, а не «свойство объекта».
  const filled: CustomValues = Object.assign(Object.create(null), current)
  const write: CustomWrite = { set: {}, removed: [], changes: [], firstValueFieldIds: [] }
  const issues: StoredFieldIssue[] = []
  const sent = mappings.filter(({ target }) => target === null)
  if (sent.length === 0) return { write, issues }

  const listFields = sent.flatMap((m) =>
    m.field_id !== null && m.type !== null && hasOptions(m.type as FieldType) ? [m.field_id] : [],
  )
  // Одинаковые названия — действующий вариант раньше архивного, дальше по порядку.
  const options =
    listFields.length === 0
      ? []
      : await trx
          .selectFrom('field_option')
          .select(['id', 'field_id', 'name_uk', 'name_ru'])
          .where('field_id', 'in', listFields)
          .orderBy((eb) => eb('archived_at', 'is not', null))
          .orderBy('position')
          .orderBy('id')
          .execute()
  const optionIds = new Map<string, Map<string, string>>()
  for (const { id, field_id, name_uk, name_ru } of options) {
    const ids = optionIds.get(field_id) ?? new Map<string, string>()
    optionIds.set(field_id, ids)
    for (const name of [name_uk, name_ru]) {
      if (name !== null && !ids.has(nameKey(name))) ids.set(nameKey(name), id)
    }
  }
  const timezone = await projectTimezone(trx, source.projectId)
  const currencies: ProjectCurrencies = sent.some(({ type }) => type === 'money')
    ? await projectCurrencies(trx)
    : new Map()

  const candidates: { key: string; fieldId: string | null; code: string; input: CustomValues }[] =
    []
  for (const { key, field_id: fieldId, code, type, value, currency, ...field } of sent) {
    const problem = mappingProblem({ code, type, ...field })
    if (problem !== null || code === null) {
      issues.push({ key, fieldId, reason: problem ?? 'field_deleted' })
      continue
    }
    // Заполненное поле открытой сделки остаётся: новое значение видно в самой заявке.
    if (filled[code] !== undefined && filled[code] !== null) continue
    const input =
      type === 'user'
        ? await userOf(trx, value)
        : fieldInput(type as FieldType, value, {
            options: optionIds.get(fieldId ?? '') ?? new Map(),
            timezone,
            currency: currency ?? '',
            currencies,
          })
    candidates.push({ key, fieldId, code, input: { [code]: input } })
  }

  // Правила читаются с блокировкой описаний: поле, которое успели архивировать после выборки выше,
  // отказывает здесь.
  const rules = await loadCustomRules(
    { db: trx, permissions: fullPermissions() },
    'deal',
    candidates.map((c) => c.input),
  )
  for (const { key, fieldId, code, input } of candidates) {
    if (Object.hasOwn(write.set, code)) continue
    const checked = checkCustom(rules, filled, input)
    if (checked.ok) {
      Object.assign(write.set, checked.value.set)
      write.changes.push(...checked.value.changes)
      write.firstValueFieldIds.push(...checked.value.firstValueFieldIds)
      continue
    }
    const reason: IntakeFieldIssueReason =
      checked.code === 'CUSTOM_FIELD_INVALID'
        ? (checked.details?.reason as FieldValueProblem)
        : checked.code === 'CUSTOM_FIELD_CONVERTING'
          ? 'field_converting'
          : 'field_archived'
    issues.push({ key, fieldId, reason })
  }
  return { write, issues }
}
