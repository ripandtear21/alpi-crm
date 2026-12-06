import { ok } from '../contacts/http.ts'
import type { DealContext, DealView, Result } from './store.ts'

// Метки на сделке (тикет crm-pipedrive-look/42; .scratch/crm-pipedrive-look/spec.md, «Модель
// данных» — метки, «Подтверждено владельцем 2026-12-04»): поставить и снять по одной, сессией и
// ключом API. Справочник меток — apps/api/src/deal-labels (тикет 41).
//
// - `PUT /v1/deals/:id/labels/:labelId` — поставить; уже стоит — тот же ответ, без записи.
// - `DELETE /v1/deals/:id/labels/:labelId` — снять; не стояла — 200, без записи.
// - Ответ — сделка (store.ts, DealView) с `labelIds` в порядке справочника.
// - Право — «сделки: изменять» (маршрут) и сделка в охвате изменения (store.ts, writableDeal):
//   вне охвата чтения — 404, вне охвата изменения — 403; в корзине и слитая — 404. Закрытые и
//   архивные сделки — как правка полей: можно.
// - Метка — из справочника проекта запроса: чужая, удалённая, не uuid — 404 LABEL_NOT_FOUND.
// - Не больше MAX_LABELS_PER_DEAL меток у сделки: следующая — 422 DEAL_LABEL_LIMIT_REACHED.
// - Изменение пишется в историю сделки (change_log) полем `labels`: «было → стало» списками id в
//   порядке справочника, автор — пользователь или ключ. «Час оновлення» (`updated_at`) сдвигается.
//   Событий `/v1` о метках нет (spec.md, «Вне эпика»).
// - Гонки: строка сделки — FOR UPDATE (writableDeal) до чтения её меток, поэтому две постановки
//   на одну сделку идут по очереди и предел не проскочить вдвоём; метка — FOR KEY SHARE, её
//   удаление (deal-labels.ts) ждёт конца транзакции.

/** Не больше стольких меток у сделки (spec.md, «Подтверждено владельцем 2026-12-04»). */
export const MAX_LABELS_PER_DEAL = 20

/** Имя поля истории сделки (change_log.field) для изменения меток. */
export const LABELS_HISTORY_FIELD = 'labels'

/**
 * `labelIds` тела `POST /v1/deals`: undefined — поля нет; иначе — список uuid без повторов (повтор
 * схлопывается) или отказ: не список uuid — 400 INVALID_DEAL, больше MAX_LABELS_PER_DEAL —
 * 422 DEAL_LABEL_LIMIT_REACHED.
 */
export function readLabelIds(raw: unknown): Result<string[] | undefined> {
  // Ранняя проверка: без поля создание идёт как раньше, с полем — не реализовано.
  if (raw === undefined) return ok(undefined)
  throw new Error('не реализовано: ранняя проверка тикета 42')
}

/**
 * Метки `labelIds` есть в справочнике проекта — заблокированы FOR KEY SHARE до конца
 * транзакции; хоть одной нет — 404 LABEL_NOT_FOUND.
 */
export async function lockLabels(
  _ctx: DealContext,
  _labelIds: readonly string[],
): Promise<Result<null>> {
  throw new Error('не реализовано: ранняя проверка тикета 42')
}

/**
 * Ставит метки `labelIds` (проверенные lockLabels) новой сделке `dealId` от имени автора запроса.
 * Без записи в историю: создание сделки историю полей не пишет.
 */
export async function insertDealLabels(
  _ctx: DealContext,
  _dealId: string,
  _labelIds: readonly string[],
): Promise<void> {
  throw new Error('не реализовано: ранняя проверка тикета 42')
}

/** `PUT /v1/deals/:id/labels/:labelId` — поставить метку. */
export async function putDealLabel(
  _ctx: DealContext,
  _dealId: string,
  _labelId: string,
): Promise<Result<DealView>> {
  throw new Error('не реализовано: ранняя проверка тикета 42')
}

/** `DELETE /v1/deals/:id/labels/:labelId` — снять метку. */
export async function deleteDealLabel(
  _ctx: DealContext,
  _dealId: string,
  _labelId: string,
): Promise<Result<DealView>> {
  throw new Error('не реализовано: ранняя проверка тикета 42')
}
