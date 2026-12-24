import { normalizeEmail, phoneLinkKey } from '../phone.ts'
import {
  intakeScalarText,
  intakeTimeOf,
  registrationEventId,
  registrationPhone,
  storableIntakeJson,
} from './registration.ts'

// Просмотр вебинара (тикет crm-intake/08; .scratch/crm-intake/spec.md, «Просмотры вебинара»;
// GLOSSARY.md, «Просмотр вебинара»): тело `POST /api/intake/webinar-views` и ответ.
//
// Просмотр хранится всегда, с регистрацией или без (тикет crm-intake/17, таблица webinar_view).
//
// Платформа вебинаров ещё не выбрана (пункт 17): до неё — общий формат ниже, имена полей
// решены без владельца — подтвердить. Любые другие ключи верхнего уровня (процент, нажатые
// кнопки и т. п.) хранятся как есть (решено без владельца — подтвердить). Тело отклоняется (400) только без `event_id`, без телефона (от 9 цифр) и верного
// email или без `webinar`; неверные «начал», «вышел» и «минут» — в `view_extra` как прислано.

/** Через сколько дней удаляется просмотр, для которого клиент так и не нашёлся. */
export const UNLINKED_VIEW_RETENTION_DAYS = 365

/** Наибольшее число минут просмотра (столбец registration.view_minutes, миграция 0030). */
export const MAX_VIEW_MINUTES = 100_000

/** Известные ключи тела просмотра; остальные — в `view_extra`. */
export const WEBINAR_VIEW_BODY_FIELDS = [
  'event_id',
  'phone',
  'dial_code',
  'email',
  'webinar',
  'started_at',
  'finished_at',
  'minutes',
] as const

/**
 * Ошибки запроса просмотра (вдобавок к INTAKE_KEY_INVALID и RATE_LIMITED):
 * - INVALID_WEBINAR_VIEW — тело не объект JSON;
 * - INVALID_EVENT_ID — `event_id` нет или он не 1–255 символов;
 * - CONTACT_KEYS_REQUIRED — нет ни телефона (от 9 цифр), ни верного email: просмотр не к кому
 *   привязать;
 * - WEBINAR_REQUIRED — нет `webinar`;
 * - INTERNAL — сбой обработки (500): ничего не записано, строка журнала — осталась.
 */
export type WebinarViewErrorCode =
  | 'INVALID_WEBINAR_VIEW'
  | 'INVALID_EVENT_ID'
  | 'CONTACT_KEYS_REQUIRED'
  | 'WEBINAR_REQUIRED'
  | 'INTERNAL'

/**
 * Ответ на просмотр — всегда 200. `matched: true` — просмотр записан в регистрацию
 * `registration_id`; `matched: false` — контакт или его регистрация на этот вебинар не найдены:
 * просмотр хранится без регистрации (тикет crm-intake/17). Повтор `event_id` — тот же ответ.
 */
export interface WebinarViewAccepted {
  registration_id: string | null
  matched: boolean
}

/** Разобранное тело просмотра. */
export interface ParsedWebinarView {
  eventId: string
  /**
   * Номер по правилам заявки (registrationPhone, с `dial_code`), не короче 9 цифр; null — не
   * прислан или по нему не найти контакт.
   */
  phone: string | null
  /** Email в нижнем регистре; null — не прислан или не разобран. */
  email: string | null
  /** Телефон, код страны и email, как пришли: их хранит просмотр, для которого нет клиента. */
  sent: { phone: string | null; dialCode: string | null; email: string | null }
  webinar: string
  /** ISO 8601; null — не прислано или не разобрано (тогда как прислано — в `extra`). */
  startedAt: string | null
  finishedAt: string | null
  /** Целое 0–100 000; null — не прислано или не число (тогда как прислано — в `extra`). */
  minutes: number | null
  extra: Record<string, unknown>
}

export type WebinarViewParse =
  | { ok: true; value: ParsedWebinarView }
  | {
      ok: false
      code: Exclude<WebinarViewErrorCode, 'INTERNAL'>
    }

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** Минуты: число или строка с числом 0–100 000, дробное округляется; иначе null. */
function minutesOf(value: unknown): number | null {
  const number =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim() !== ''
        ? Number(value)
        : Number.NaN
  if (!Number.isFinite(number) || number < 0 || number > MAX_VIEW_MINUTES) return null
  return Math.round(number)
}

/** Номер просмотра `raw` с кодом страны `dialCode`; null — не прислан или по нему не найти контакт. */
export function viewPhone(raw: string | null, dialCode: string | null): string | null {
  const phone = raw === null ? null : registrationPhone(raw, dialCode)
  return phone !== null && phoneLinkKey(phone) !== null ? phone : null
}

/** Просмотр, для которого нет клиента, в ответе `GET /api/v1/intake-sources/:id/unlinked-views`. */
export interface UnlinkedViewItem {
  id: string
  receivedAt: string
  webinar: string
  startedAt: string | null
  finishedAt: string | null
  minutes: number | null
  extra: Record<string, unknown>
  /** Как пришли от источника. */
  phone: string | null
  dialCode: string | null
  email: string | null
  eventId: string | null
}

/** Тело просмотра (уже разобранный JSON): значения или код ошибки 400. */
export function parseWebinarView(body: unknown): WebinarViewParse {
  if (!isObject(body)) return { ok: false, code: 'INVALID_WEBINAR_VIEW' }
  const eventId = registrationEventId(body)
  if (eventId === null) return { ok: false, code: 'INVALID_EVENT_ID' }
  const known = new Set<string>(WEBINAR_VIEW_BODY_FIELDS)
  // Без прототипа: ключ `__proto__` из тела — обычный ключ, а не замена прототипа.
  const extra: Record<string, unknown> = Object.create(null)
  for (const [key, value] of Object.entries(body)) {
    if (!known.has(key)) extra[key] = value
  }
  // Известное поле не той формы (объект, список) — в `extra` как есть: не теряется.
  const field = (key: string): string | null => {
    const value = intakeScalarText(body[key])
    if (value === undefined) {
      if (body[key] !== undefined && body[key] !== null) extra[key] = body[key]
      return null
    }
    return value
  }
  const phoneRaw = field('phone')
  const emailRaw = field('email')
  // Номер короче 9 цифр контакт не находит (contacts/match.ts): просмотр не к кому привязать.
  const dialCode = field('dial_code')
  const phone = viewPhone(phoneRaw, dialCode)
  const email = emailRaw === null ? null : normalizeEmail(emailRaw)
  if (phone === null && email === null) return { ok: false, code: 'CONTACT_KEYS_REQUIRED' }
  const webinar = field('webinar')
  if (webinar === null) return { ok: false, code: 'WEBINAR_REQUIRED' }

  // Неверное значение не теряется: как прислано — в `extra`.
  const time = (key: 'started_at' | 'finished_at'): string | null => {
    const raw = field(key)
    const value = intakeTimeOf(raw)
    if (raw !== null && value === null) extra[key] = body[key]
    return value
  }
  const minutes = minutesOf(body.minutes)
  if (minutes === null && body.minutes !== undefined && body.minutes !== null) {
    extra.minutes = body.minutes
  }
  return {
    ok: true,
    value: {
      eventId,
      phone,
      email,
      sent: { phone: phoneRaw, dialCode, email: emailRaw },
      webinar,
      startedAt: time('started_at'),
      finishedAt: time('finished_at'),
      minutes,
      extra: storableIntakeJson(extra) as Record<string, unknown>,
    },
  }
}
