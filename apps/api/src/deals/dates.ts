import { isCalendarDay } from '@alpi/shared'
import { type Outcome, ok, refuse } from '../contacts/http.ts'
import type { DealsErrorCode } from './store.ts'

// Даты создания, выигрыша и проигрыша сделки (тикет crm-deals/28; решение владельца 2026-12-24,
// .scratch/crm-mvp/spec.md, 13.0.5, пункт 15): разбор и границы — одни для создания, «выиграть»,
// «проиграть» и правки (deals.ts).
//
// - Дата — момент ISO 8601 с поясом (`Z` или `+02:00`); без пояса — отказ: чей он, API не угадывает.
//   Экран переводит введённое из пояса проекта сам.
// - Год — в границах любой даты CRM (DATE_YEAR_MIN, packages/shared); позже «сейчас» — отказ, с
//   запасом FUTURE_TOLERANCE_MS на расхождение часов.
// - Выигрыш и проигрыш раньше создания — можно: в перенесённых данных так бывает.

/** Насколько часы клиента могут спешить (решение исполнителя). */
export const FUTURE_TOLERANCE_MS = 5 * 60_000

const MOMENT =
  /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,9})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/

type DateResult<T> = Outcome<T, DealsErrorCode>

/** Момент из тела запроса в виде ISO в UTC; `path` — поле, для отказа. */
export function readMoment(value: unknown, path: string, now = Date.now()): DateResult<string> {
  const day = typeof value === 'string' ? MOMENT.exec(value)?.[1] : undefined
  if (!isCalendarDay(day)) return refuse(400, 'INVALID_DEAL', { path })
  const at = new Date(value as string)
  if (at.getTime() > now + FUTURE_TOLERANCE_MS) return refuse(422, 'DEAL_DATE_IN_FUTURE', { path })
  return ok(at.toISOString())
}

/**
 * Дата выигрыша бывает только у выигранной сделки, проигрыша — у проигранной (проверки deal_won_at и
 * deal_lost_at, migrations/0010): отказ, если прислана другая.
 */
export function dateStatusProblem(status: string, dates: { wonAt?: string; lostAt?: string }) {
  const path =
    dates.wonAt !== undefined && status !== 'won'
      ? 'wonAt'
      : dates.lostAt !== undefined && status !== 'lost'
        ? 'lostAt'
        : null
  return path === null ? null : refuse(422, 'DEAL_DATE_STATUS_MISMATCH', { path })
}

/**
 * Та же дата, что в базе, — до миллисекунд, как в ответах API: база хранит микросекунды, и присланное
 * обратно значение не считается правкой.
 */
export const sameMoment = (stored: Date | string | null, sent: string) =>
  stored !== null && new Date(stored).getTime() === Date.parse(sent)
