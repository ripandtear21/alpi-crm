import { parsePhoneNumberFromString } from 'libphonenumber-js'
import { hasExtension, internationalPhone, normalizeEmail, phoneText } from '../phone.ts'
import type { IntakeFieldIssue } from './source-fields.ts'

// Приём регистраций и журнал входящих (тикет crm-intake/06; .scratch/crm-intake/spec.md):
// тело `POST /api/intake/registrations`, ответ, коды ошибок и предупреждений, журнал входящих.
//
// Имена полей тела — ключи заметки Pipedrive «Информация из формы» в snake_case (решено без
// владельца — подтвердить). Любые другие ключи верхнего уровня идут в `extra` регистрации как
// есть (пункт 12 ответов владельца). Регистрация не должна теряться: тело отклоняется (400)
// только без `event_id` (пункт 4); прочее неверное — предупреждение или `extra`. Без телефона и
// email регистрация тоже принимается (решение владельца 2026-12-24, 13.0.5; тикет crm-intake/15).

/** Наибольшая длина `event_id`. */
export const MAX_EVENT_ID_LENGTH = 255

/** Наибольшая длина строкового поля регистрации; длиннее — обрезается. */
export const MAX_REGISTRATION_TEXT_LENGTH = 2000

/** Сколько дней лежит строка журнала входящих (пункт 38, ADR 0006). */
export const INBOUND_RETENTION_DAYS = 30

/** Строковые поля тела и их столбцы в регистрации. */
export const REGISTRATION_TEXT_FIELDS = {
  name: 'name',
  dial_code: 'dial_code',
  form: 'form',
  webinar: 'webinar',
  plan_name: 'plan_name',
  page_url: 'page_url',
  referrer: 'referrer',
  utm_source: 'utm_source',
  utm_medium: 'utm_medium',
  utm_campaign: 'utm_campaign',
  utm_term: 'utm_term',
  utm_content: 'utm_content',
  ad_id: 'ad_id',
  gclid: 'gclid',
  gbraid: 'gbraid',
  wbraid: 'wbraid',
  fbclid: 'fbclid',
  fbp: 'fbp',
  fbc: 'fbc',
  user_agent: 'user_agent',
} as const

type TextField = keyof typeof REGISTRATION_TEXT_FIELDS

/**
 * Все известные ключи тела; остальные — в `extra`. `language` (язык контакта, тикет crm-tasks/19) —
 * среди остальных: столбца у регистрации нет, и присланное остаётся в `extra`.
 */
export const REGISTRATION_BODY_FIELDS = [
  'event_id',
  'phone',
  'email',
  'registered_at',
  'owner_email',
  ...(Object.keys(REGISTRATION_TEXT_FIELDS) as TextField[]),
] as const

/**
 * Ошибки запроса приёма регистрации (вдобавок к INTAKE_KEY_INVALID и RATE_LIMITED):
 * - INVALID_REGISTRATION — тело не объект JSON;
 * - INVALID_EVENT_ID — `event_id` нет или он не 1–255 символов;
 * - PIPELINE_ARCHIVED, PIPELINE_HAS_NO_STAGES — новую сделку некуда поставить: воронка источника
 *   в архиве или без этапов (422);
 * - INTERNAL — сбой обработки (500): данных не осталось, строка журнала — осталась.
 */
export type RegistrationErrorCode =
  | 'INVALID_REGISTRATION'
  | 'INVALID_EVENT_ID'
  | 'PIPELINE_ARCHIVED'
  | 'PIPELINE_HAS_NO_STAGES'
  | 'INTERNAL'

/**
 * Предупреждения принятой регистрации:
 * - PHONE_INVALID — номер неполный или непривычный: международного вида у него нет. Контакту он
 *   записан как прислан; номер без цифр и длиннее PHONE_MAX_LENGTH — только в регистрации;
 * - EMAIL_INVALID — email не разобран (исходный — в регистрации);
 * - PHONE_SHARED — номер есть у нескольких контактов, выбран один из них (contacts/match.ts);
 * - CONTACT_KEYS_MISSING — ни номера, ни email, по которым можно связаться: новый контакт без них;
 * - OWNER_NOT_FOUND — `owner_email` не участник проекта или отключён: новая сделка без
 *   ответственного;
 * - LANGUAGE_UNKNOWN — языка из `language` нет в справочнике проекта или он в архиве: язык контакта
 *   остаётся как был, присланное — в `extra` (тикет crm-tasks/19);
 * - STAGE_DELETED — этап, выбранный у источника, удалён: новая сделка на первом этапе воронки;
 * - DEAL_FIELDS_SKIPPED — часть значений не попала в поля сделки. Какие и почему — только в журнале
 *   входящих (`fieldIssues`): источнику поля и варианты CRM не раскрываются;
 * - RECORDS_DELETED — повтор события, чьи записи удалены окончательно: удалён контакт (с ним
 *   и регистрация) — все id null; удалена только сделка — deal_id null, регистрация и контакт
 *   на месте. Ничего не создано.
 */
export const REGISTRATION_WARNINGS = [
  'PHONE_INVALID',
  'EMAIL_INVALID',
  'PHONE_SHARED',
  'CONTACT_KEYS_MISSING',
  'OWNER_NOT_FOUND',
  'LANGUAGE_UNKNOWN',
  'STAGE_DELETED',
  'DEAL_FIELDS_SKIPPED',
  'RECORDS_DELETED',
] as const

export type RegistrationWarning = (typeof REGISTRATION_WARNINGS)[number]

/** Предупреждения, которые видны у самой регистрации в карточках: менеджеру — что проверить. */
export const REGISTRATION_MARKS = [
  'PHONE_INVALID',
  'PHONE_SHARED',
  'CONTACT_KEYS_MISSING',
] as const satisfies readonly RegistrationWarning[]

export type RegistrationMark = (typeof REGISTRATION_MARKS)[number]

/** Ответ на регистрацию: 201 — принята, 200 — повтор `event_id` (те же id). */
export interface RegistrationAccepted {
  registration_id: string | null
  contact_id: string | null
  deal_id: string | null
  /** Сделка создана этим запросом. */
  deal_created: boolean
  /** Контакт создан этим запросом. */
  contact_created: boolean
  warnings: RegistrationWarning[]
}

/** Разобранное тело регистрации: значения для поиска контакта и столбцов регистрации. */
export interface ParsedRegistration {
  eventId: string
  /** Номер для контакта (registrationPhone); null — не прислан, без цифр или слишком длинный. */
  phone: string | null
  /** Телефон как прислан. */
  phoneRaw: string | null
  /** Email в нижнем регистре; null — не прислан или не разобран. */
  email: string | null
  /** Email как прислан (обрезанный по краям). */
  emailRaw: string | null
  /** ISO 8601; null — не прислано или не разобрано (тогда как прислано — в `extra`). */
  registeredAt: string | null
  /** Email ответственного новой сделки, в нижнем регистре; null — не прислан или не email. */
  ownerEmail: string | null
  /** `owner_email` как прислан (обрезанный по краям). */
  ownerEmailRaw: string | null
  /** `owner_email` прислан (любой): не найден участник — предупреждение OWNER_NOT_FOUND. */
  ownerGiven: boolean
  /** Язык общения как прислан: код или название из справочника проекта; null — не прислан. */
  language: string | null
  text: Record<TextField, string | null>
  extra: Record<string, unknown>
  warnings: RegistrationWarning[]
}

export type RegistrationParse =
  | { ok: true; value: ParsedRegistration }
  | { ok: false; code: 'INVALID_REGISTRATION' | 'INVALID_EVENT_ID' }

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** Символ NUL: PostgreSQL не хранит его ни в text, ни в jsonb — убирается. */
const NUL = String.fromCharCode(0)

/** Символ замены U+FFFD. */
const REPLACEMENT = String.fromCharCode(0xfffd)

/** Одиночная половинка суррогатной пары UTF-16 (например, обрезанный эмодзи). */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g

/**
 * Строка, которую PostgreSQL сохранит: без NUL, одиночная половинка суррогатной пары — U+FFFD,
 * как у `String.prototype.toWellFormed` (её нет в lib ES2023). jsonb такую половинку
 * отвергает (22P02) — регистрация терялась бы.
 */
function storableText(value: string): string {
  return value.replaceAll(NUL, '').replace(LONE_SURROGATE, REPLACEMENT)
}

/**
 * Первые `max` знаков строки (как считает JavaScript). Символ, который занимает два знака
 * (эмодзи), на границе не делится, а отбрасывается: половинку jsonb отвергает (22P02).
 */
export function cutText(text: string, max: number): string {
  return text.slice(0, max).replace(/[\uD800-\uDBFF]$/, '')
}

/**
 * Значение JSON для `extra`: строки и ключи — storableText. Объекты — без прототипа: ключ
 * `__proto__` из тела остаётся обычным ключом, и JSON.stringify его выводит.
 */
function storableJson(value: unknown): unknown {
  if (typeof value === 'string') return storableText(value)
  if (Array.isArray(value)) return value.map(storableJson)
  if (isObject(value)) {
    const result: Record<string, unknown> = Object.create(null)
    for (const [key, item] of Object.entries(value)) result[storableText(key)] = storableJson(item)
    return result
  }
  return value
}

/**
 * Строка поля: строка — storableText без пробелов по краям, число и да/нет — их запись;
 * пустое — null. Объект, список и null — undefined: в столбец не годится.
 */
function scalarText(value: unknown): string | null | undefined {
  if (typeof value === 'string') {
    const text = storableText(value).trim()
    return text === '' ? null : cutText(text, MAX_REGISTRATION_TEXT_LENGTH)
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (typeof value === 'boolean') return String(value)
  return undefined
}

/**
 * `event_id` тела: строка, число или да/нет — как у строкового поля, 1–255 символов; иначе
 * null. Одна функция для разбора тела и для строки журнала входящих: у строки журнала и у
 * регистрации один `event_id`, и проведение строки заново даёт повтор.
 */
export function registrationEventId(body: unknown): string | null {
  if (!isObject(body)) return null
  const eventId = scalarText(body.event_id)
  return typeof eventId === 'string' && eventId.length <= MAX_EVENT_ID_LENGTH ? eventId : null
}

/**
 * Время регистрации в ISO 8601, если год по UTC 1–9999; иначе null. `timestamptz` не примет
 * запись toISOString с годом 0, отрицательным или пятизначным — вставка упала бы.
 */
function registeredAtOf(raw: string | null): string | null {
  const time = raw === null ? Number.NaN : Date.parse(raw)
  if (Number.isNaN(time)) return null
  const date = new Date(time)
  const year = date.getUTCFullYear()
  return year >= 1 && year <= 9999 ? date.toISOString() : null
}

/**
 * Код страны из `dial_code` цифрами; «» — не прислан. Нули в начале («00380») — набор, а не код.
 * «+38» — не код страны: так пишут украинский, когда его ноль остался в номере («+38» и «067…»).
 */
function dialDigits(dialCode: string | null): string {
  const code = dialCode?.replace(/\D/g, '').replace(/^0+/, '') ?? ''
  return code === '38' ? '380' : code
}

/**
 * Номер заявки для контакта: как прислан, страна не угадывается (решение владельца 2026-12-24,
 * 13.0.5). Код страны из `dial_code` — слова источника, а не догадка: с ним номер без «+» и «00»
 * становится международным (`0671234567` и `380`, `380671234567` и `+380` — `+380671234567`), если
 * такой номер бывает и он этой страны. Сначала номер берётся с нулём в начале: у Италии ноль — часть
 * номера, а лишний ноль других стран убирает разбор. Номер с добавочным остаётся как прислан: цифры
 * добавочного слились бы с ним. По тем же правилам разбирается просмотр вебинара (webinar-view.ts).
 * null — нет цифр или длиннее PHONE_MAX_LENGTH.
 */
export function registrationPhone(raw: string, dialCode: string | null): string | null {
  const text = phoneText(raw)
  if (text === null) return null
  const code = dialDigits(dialCode)
  const plain = text.normalize('NFKC')
  const digits = plain.replace(/\D/g, '')
  const abroad = /^\D*\+/.test(plain) || digits.startsWith('00')
  // «030/1234567» — разделитель, как и раньше, а не второй номер.
  if (code === '' || abroad || hasExtension(plain.replaceAll('/', ' '))) return text
  const candidates = [
    ...(digits.startsWith(code) ? [`+${digits}`] : []),
    `+${code}${digits}`,
    `+${code}${digits.replace(/^0/, '')}`,
  ]
  for (const candidate of candidates) {
    const parsed = parsePhoneNumberFromString(candidate)
    if (parsed?.isValid() && code.startsWith(parsed.countryCallingCode)) return parsed.number
  }
  return text
}

/**
 * Номер в столбец `registration.phone`: E.164 до 15 цифр, как требует база (0028); null — такого
 * вида у номера нет. Проверка длины не лишняя: немецкие номера бывают длиннее 15 цифр.
 */
export function registrationE164(phone: string | null): string | null {
  const e164 = phone === null ? null : internationalPhone(phone)
  return e164 !== null && /^\+[1-9]\d{6,14}$/.test(e164) ? e164 : null
}

/**
 * Пометки заявки, которые видны из неё самой, — одно правило для ответа, журнала входящих и
 * карточки заявки: `phone` — номер для контакта (registrationPhone), `phoneRaw` — как прислан,
 * `email` — разобранный.
 */
export function contactMarks(sent: {
  phone: string | null
  phoneRaw: string | null
  email: string | null
}): RegistrationMark[] {
  const marks: RegistrationMark[] = []
  if (sent.phoneRaw !== null && registrationE164(sent.phone) === null) marks.push('PHONE_INVALID')
  if (sent.phone === null && sent.email === null) marks.push('CONTACT_KEYS_MISSING')
  return marks
}

/** Тело регистрации (уже разобранный JSON): значения или код ошибки 400. */
export function parseRegistration(body: unknown): RegistrationParse {
  if (!isObject(body)) return { ok: false, code: 'INVALID_REGISTRATION' }
  const eventId = registrationEventId(body)
  if (eventId === null) return { ok: false, code: 'INVALID_EVENT_ID' }
  const known = new Set<string>(REGISTRATION_BODY_FIELDS)
  // Без прототипа: ключ `__proto__` из тела — обычный ключ, а не замена прототипа.
  const extra: Record<string, unknown> = Object.create(null)
  for (const [key, value] of Object.entries(body)) {
    if (!known.has(key)) extra[key] = value
  }
  // Известное поле не той формы (объект, список, null) — в `extra` как есть: не теряется.
  const field = (key: string): string | null => {
    const value = scalarText(body[key])
    if (value === undefined) {
      if (body[key] !== undefined && body[key] !== null) extra[key] = body[key]
      return null
    }
    return value
  }
  const text = Object.fromEntries(
    (Object.keys(REGISTRATION_TEXT_FIELDS) as TextField[]).map((key) => [key, field(key)]),
  ) as Record<TextField, string | null>
  const phoneRaw = field('phone')
  const emailRaw = field('email')
  const phone = phoneRaw === null ? null : registrationPhone(phoneRaw, text.dial_code)
  const email = emailRaw === null ? null : normalizeEmail(emailRaw)
  const warnings: RegistrationWarning[] = contactMarks({ phone, phoneRaw, email })
  if (emailRaw !== null && email === null) warnings.push('EMAIL_INVALID')

  const registeredRaw = field('registered_at')
  const registeredAt = registeredAtOf(registeredRaw)
  if (registeredRaw !== null && registeredAt === null) extra.registered_at = body.registered_at
  const ownerRaw = field('owner_email')
  const language = scalarText(body.language)
  // Объект или список языком быть не может.
  if (language === undefined && body.language !== undefined && body.language !== null) {
    warnings.push('LANGUAGE_UNKNOWN')
  }

  return {
    ok: true,
    value: {
      eventId,
      phone,
      phoneRaw,
      email,
      emailRaw,
      registeredAt,
      ownerEmail: ownerRaw === null ? null : normalizeEmail(ownerRaw),
      ownerEmailRaw: ownerRaw,
      ownerGiven: body.owner_email !== undefined && body.owner_email !== null,
      language: language ?? null,
      text,
      extra: storableJson(extra) as Record<string, unknown>,
      warnings,
    },
  }
}

/** Те же правила строк, JSON и времени — для разбора просмотра вебинара (webinar-view.ts). */
export {
  registeredAtOf as intakeTimeOf,
  scalarText as intakeScalarText,
  storableJson as storableIntakeJson,
}

// ---- Журнал входящих -------------------------------------------------------------------------

/** Канал журнала входящих: приём регистраций и просмотров вебинара (тикет 08). */
export type InboundChannel = 'intake.registration' | 'intake.webinar_view'

/** Итог входящего запроса; 'unmatched' — просмотр вебинара без регистрации (тикет 08). */
export type InboundOutcome = 'accepted' | 'repeat' | 'error' | 'unmatched'

export const INBOUND_OUTCOMES: readonly InboundOutcome[] = [
  'accepted',
  'repeat',
  'error',
  'unmatched',
]

/**
 * Строка журнала входящих в ответе `GET /api/v1/intake-sources/:id/requests` (экран источника,
 * тикет 07): тело запроса — как пришло.
 */
export interface InboundRequestView {
  id: string
  channel: InboundChannel
  sourceId: string | null
  receivedAt: string
  statusCode: number
  outcome: InboundOutcome
  errorCode: string | null
  eventId: string | null
  body: string
  /** id созданного или найденного (registration_id, contact_id, deal_id); у ошибки — null. */
  result: Record<string, unknown> | null
  warnings: string[]
  /** Значения, которые не попали в поля сделки (предупреждение DEAL_FIELDS_SKIPPED). */
  fieldIssues: IntakeFieldIssue[]
  /** Строка журнала, которую провели заново; null — запрос пришёл от источника. */
  replayOf: string | null
}

/** Тело `POST /api/v1/inbound/replay`: провести заново входящие проекта с момента `since`. */
export interface InboundReplayInput {
  /** ISO 8601; не старше 30 дней. */
  since: string
}

/** Ответ 202 на «провести заново»: задача поставлена. */
export interface InboundReplayQueued {
  since: string
  /** Входящие с `since` до этого момента. */
  until: string
}

/**
 * Ошибки «провести заново» и журнала входящих: INVALID_REPLAY — тело не той формы
 * (`details.path`); REPLAY_TOO_OLD — момент старше 30 дней (422); INVALID_INBOUND_QUERY —
 * неверный фильтр или курсор журнала.
 */
export type InboundErrorCode =
  | 'PERMISSION_DENIED'
  | 'INVALID_REPLAY'
  | 'REPLAY_TOO_OLD'
  | 'INVALID_INBOUND_QUERY'
  | 'INTAKE_SOURCE_NOT_FOUND'
