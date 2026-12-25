import type { IntakeSourceField, IntakeSourceFieldInput } from './source-fields.ts'

// Источники регистраций и ключи источников (тикет crm-intake/03; GLOSSARY.md, «Источник
// регистраций», «Ключ источника»): формат ключа и общие типы API `/api/v1/intake-sources` и
// экрана «Налаштування → Джерела».
//
// Ключ источника — не ключ API: он только принимает регистрации и просмотры вебинара
// (`/api/intake/...`), читать и менять данные проекта не может. Префикс другой, чтобы проверка
// ключа API (`alpi_` и ровно 43 символа) его не узнала.

/** Начало каждого ключа источника: по нему ключ узнают в логах и сканерах утечек. */
export const INTAKE_KEY_PREFIX = 'alpi_src_'

/** Случайных байт в ключе (после префикса — base64url без `=`). */
export const INTAKE_KEY_BYTES = 32

/** Ключ целиком: префикс и 43 символа base64url (32 байта). */
export const INTAKE_KEY_PATTERN = /^alpi_src_[A-Za-z0-9_-]{43}$/

/** Сколько первых символов ключа хранится и показывается в списке источников. */
export const INTAKE_KEY_SHOWN_PREFIX_LENGTH = 12

/** Наибольшая длина названия источника. */
export const MAX_INTAKE_SOURCE_NAME_LENGTH = 100

/** Запросов приёма в минуту на один источник (пункт 19 ответов владельца). */
export const INTAKE_RATE_LIMIT = 600

/** Похожа ли строка на ключ источника (только форма, не проверка ключа). */
export function isIntakeKey(value: string): boolean {
  return INTAKE_KEY_PATTERN.test(value)
}

/**
 * Куда источник кладёт регистрацию (тикет crm-intake/13): `open_deal` — в открытую сделку контакта
 * в воронке источника (из нескольких — в последнюю изменённую), нет её — в новую; `new_deal` —
 * всегда в новую. Повтор `event_id` в обоих режимах сделку не создаёт.
 */
export const INTAKE_DEAL_MODES = ['open_deal', 'new_deal'] as const
export type IntakeDealMode = (typeof INTAKE_DEAL_MODES)[number]

export function isIntakeDealMode(value: unknown): value is IntakeDealMode {
  return INTAKE_DEAL_MODES.some((mode) => mode === value)
}

/** Источник регистраций в ответах API. Ключа здесь нет никогда. */
export interface IntakeSourceSummary {
  id: string
  name: string
  /** Воронка источника: в неё встают новые сделки приёма. */
  pipeline: { id: string; name: string }
  /** Этап новой сделки; null — первый этап воронки. Удалённый (`deleted`) приём заменяет первым. */
  stage: { id: string; name: string; deleted: boolean } | null
  dealMode: IntakeDealMode
  /** Соответствия «ключ заявки → поле сделки» по порядку. */
  fields: IntakeSourceField[]
  /** Первые 12 символов ключа. */
  keyPrefix: string
  createdAt: string
  createdBy: { id: string; name: string }
  /** Последний принятый запрос по ключу (с точностью до минуты); null — запросов не было. */
  lastUsedAt: string | null
  /** null — источник включён и принимает запросы. */
  disabledAt: string | null
  disabledBy: { id: string; name: string } | null
}

/**
 * Ответ на создание и смену ключа: источник и его ключ. Ключ показывается только здесь, один
 * раз: в базе — лишь его отпечаток.
 */
export interface IntakeSourceWithKey {
  source: IntakeSourceSummary
  key: string
}

/** Тело `POST /api/v1/intake-sources`. */
export interface IntakeSourceCreateInput {
  name: string
  pipelineId: string
  /** Не передан — `open_deal`. */
  dealMode?: IntakeDealMode
}

/** Тело `PATCH /api/v1/intake-sources/:id`: меняется только переданное, ключ источника — нет. */
export interface IntakeSourceUpdateInput {
  name?: string
  /** Другая воронка без `stageId` — новые сделки на её первом этапе. */
  pipelineId?: string
  /** Этап воронки источника; null — первый. */
  stageId?: string | null
  dealMode?: IntakeDealMode
  /** Все соответствия источника: чего в списке нет, удаляется. Только вместе с `fieldsBefore`. */
  fields?: IntakeSourceFieldInput[]
  /**
   * id соответствий по порядку, какими их видел тот, кто правит. В базе уже другие —
   * INTAKE_SOURCE_FIELDS_CHANGED: иначе чужая правка пропала бы молча.
   */
  fieldsBefore?: string[]
}

/** Ответ `GET /api/v1/intake-sources/:id/keys`: ключи из последних заявок источника, без значений. */
export interface IntakeSourceKeys {
  keys: string[]
}

/**
 * Коды ошибок API источников (вдобавок к PERMISSION_DENIED). INVALID_INTAKE_SOURCE — тело
 * запроса не той формы, `details.path` — какое поле; PIPELINE_NOT_FOUND — воронки нет в
 * проекте или она в архиве; STAGE_NOT_FOUND — этапа нет в воронке источника или он удалён;
 * FIELD_NOT_FOUND — действующего поля сделки с таким id нет или роль его не видит;
 * CURRENCY_ARCHIVED — валюта новой суммы в архиве (тикет crm-build/38);
 * INTAKE_SOURCE_FIELDS_CHANGED — соответствия с тех пор изменил другой человек;
 * INTAKE_SOURCE_NAME_TAKEN — название занято другим источником
 * проекта; INTAKE_SOURCE_DISABLED — источник уже отключён; INTAKE_SOURCE_ENABLED — источник
 * уже включён.
 */
export type IntakeSourcesErrorCode =
  | 'INVALID_INTAKE_SOURCE'
  | 'INTAKE_SOURCE_NOT_FOUND'
  | 'INTAKE_SOURCE_NAME_TAKEN'
  | 'INTAKE_SOURCE_FIELDS_CHANGED'
  | 'INTAKE_SOURCE_DISABLED'
  | 'INTAKE_SOURCE_ENABLED'
  | 'PIPELINE_NOT_FOUND'
  | 'STAGE_NOT_FOUND'
  | 'FIELD_NOT_FOUND'
  | 'CURRENCY_ARCHIVED'
  | 'PERMISSION_DENIED'

/**
 * Ответ запросу приёма без действующего ключа источника: неизвестный, отключённый, старый
 * после смены ключ и отсутствие ключа — одинаковый 401.
 */
export type IntakeRequestErrorCode = 'INTAKE_KEY_INVALID'

export * from './registration.ts'
export * from './replay-status.ts'
export * from './source-fields.ts'
export * from './webinar-view.ts'
