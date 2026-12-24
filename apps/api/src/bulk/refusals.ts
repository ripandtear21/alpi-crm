import type { BulkRecordCode } from '@alpi/shared'
import type { ContactsErrorCode } from '../contacts/contacts.ts'
import type { Outcome } from '../contacts/http.ts'
import { unknownKey } from '../deals/deals.ts'
import type { DealsErrorCode } from '../deals/store.ts'
import type { TasksErrorCode } from '../tasks/store.ts'
import { type BulkProblem, BulkRecordError } from './registry.ts'

// Отказ функции карточки → отказ массового действия, которое её зовёт (deals/bulk-change.ts,
// tasks/bulk.ts): до запуска — 400 с кодом, на записи — строка журнала ошибок с тем же кодом.

/**
 * Отказы карточек, до которых массовые действия не доходят: корзина, люди и товары сделки, поля
 * контакта, фильтр списка, результат задачи (массовое «виконано» его не ставит). Новый код карточки идёт либо сюда, либо в BULK_RECORD_CODES — с текстом
 * на двух языках: без этого не соберётся CardOutcome.
 */
type CardOnlyCode =
  | 'UPSELL_PIPELINE_MISSING'
  | 'CONTACT_IN_TRASH'
  | 'DEAL_ALREADY_TAKEN'
  | 'NOT_IN_TRASH'
  | 'PARTICIPANT_EXISTS'
  | 'PARTICIPANT_NOT_FOUND'
  | 'CONTACT_IS_PRIMARY'
  | 'CONTACT_IS_PARTICIPANT'
  | 'PRODUCT_NOT_FOUND'
  | 'PRODUCT_ARCHIVED'
  | 'PRICE_REQUIRED'
  | 'LINE_NOT_FOUND'
  | 'DEAL_HAS_NO_PRODUCTS'
  | 'PRODUCTS_TOTAL_TOO_LARGE'
  | 'PRODUCTS_TOTAL_NEGATIVE'
  | 'DISCOUNT_TOO_LARGE'
  | 'INVALID_CONTACT'
  | 'INVALID_PHONE'
  | 'INVALID_EMAIL'
  | 'CONTACT_NOT_FOUND'
  | 'CONTACT_MERGED'
  | 'CONTACT_HAS_DEALS'
  | 'CONTACT_LANGUAGE_ARCHIVED'
  | 'TASK_RESULT_ARCHIVED'
  | 'ORGANIZATION_NOT_FOUND'
  | 'FILTER_NOT_FOUND'
  | 'FILTER_TYPE_MISMATCH'

type CardCode = DealsErrorCode | ContactsErrorCode | TasksErrorCode | BulkRecordCode

/** Ответ функции карточки; какой-то её код не назван ни там, ни там — `never`. */
export type CardOutcome<T> = Outcome<
  T,
  CardCode extends BulkRecordCode | CardOnlyCode ? CardCode : never
>

/** Отказ в запуске: код для экрана, в тексте — код и место ошибки (без названий и значений). */
export const problemOf = (code: BulkRecordCode, path?: unknown): BulkProblem => ({
  code,
  detail: typeof path === 'string' && path !== '' ? `${code}: ${path}` : code,
})

export const problemFrom = (result: CardOutcome<unknown>): BulkProblem | null =>
  result.ok ? null : problemOf(result.code as BulkRecordCode, result.details?.path)

/** Лишний параметр — отказ: опечатка в названии не должна молча изменить меньше заказанного. */
export function extraParam(
  code: BulkRecordCode,
  params: Record<string, unknown>,
  allowed: readonly string[],
): BulkProblem | null {
  const extra = unknownKey(params, allowed)
  return extra === null ? null : problemOf(code, extra)
}

/** Значение ответа функции карточки; отказ — ошибка записи с тем же кодом и текстом `text`. */
export function applied<T>(
  result: CardOutcome<T>,
  text?: (code: string, details: unknown) => string | undefined,
): T {
  if (result.ok) return result.value
  const { code, details } = result
  throw new BulkRecordError(code as BulkRecordCode, text?.(code, details))
}

/** Данные операции, проверенные при запуске; не разобрались — строку bulk_job меняли в обход API. */
export function parsedParams<T>(result: CardOutcome<T>): T {
  if (result.ok) return result.value
  throw new Error(`массовое действие: неверные параметры (${result.code})`)
}
