// Валюты проекта (тикет crm-build/38; .scratch/crm-mvp/spec.md, 13.0.5, пункт 34). Раньше это были три
// кода в коде и в проверках базы. Записи, фильтры и API хранят код ISO 4217; у каждого проекта свой
// список: порядок, валюта по умолчанию, архив. Таблица —
// packages/db/migrations/0096_project_currencies.ts, API — apps/api/src/currencies.
//
// Названия и число знаков после запятой не хранятся: их знает `Intl` по коду (apps/web, format.ts).

/** Код валюты ISO 4217 — тот, что в списке проекта; есть ли он там, знает база. */
export type CurrencyCode = string

/** Начальный список каждого проекта (его снимок — в миграции 0096). */
export const STARTER_CURRENCIES = ['EUR', 'UAH', 'USD'] as const

/** Валюта в ответах API `/api/v1/currencies`. */
export interface ProjectCurrency {
  code: CurrencyCode
  /** Порядок в списке: 1, 2, 3… */
  position: number
  /** Валюта новой сделки, для которой её не назвали; она одна и не бывает в архиве. */
  isDefault: boolean
  /** Время архивации в ISO 8601; архивную валюту нельзя выбрать для новой суммы. */
  archivedAt: string | null
  /** Валюту хоть раз записали: удалить нельзя, только убрать в архив. */
  used: boolean
}

/** Коды отказов API валют, вдобавок к PERMISSION_DENIED. */
export type CurrenciesErrorCode =
  | 'INVALID_INPUT'
  | 'INVALID_ORDER'
  | 'NOT_FOUND'
  /** Валюта уже использовалась: удалить нельзя, только убрать в архив. */
  | 'CURRENCY_IN_USE'
  /** Валюта по умолчанию: сначала назначают другую, потом убирают эту. */
  | 'CURRENCY_DEFAULT'
  /** Архивную валюту по умолчанию не назначить. */
  | 'CURRENCY_ARCHIVED'

/**
 * Что сделало добавление: `added` — валюта новая, `restored` — вернулась из архива, `exists` — уже
 * действовала, ничего не изменилось.
 */
export type CurrencyAddOutcome = 'added' | 'restored' | 'exists'

/**
 * Есть ли у НБУ курс валюты: `published` — есть, `not_published` — НБУ ответил, что курса нет,
 * `unavailable` — НБУ не ответил, и это неизвестно. Валюта добавляется в любом случае.
 */
export type CurrencyRateState = 'published' | 'not_published' | 'unavailable'

/** Ответ `POST /api/v1/currencies`. */
export interface AddedCurrency {
  currency: ProjectCurrency
  outcome: CurrencyAddOutcome
  rate: CurrencyRateState
}

const CODE = /^[A-Z]{3}$/

/** Похоже ли на код валюты (только вид: есть ли такая в проекте, знает база). */
export const isCurrencyCode = (value: unknown): value is CurrencyCode =>
  typeof value === 'string' && CODE.test(value)
