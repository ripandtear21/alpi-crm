import { MAX_LABELS_PER_DEAL } from '@alpi/shared'
import { sql } from 'kysely'
import { type ChangeAuthor, recordChanges } from '../change-log/record.ts'
import { ok, refuse, UUID } from '../contacts/http.ts'
import {
  type DealContext,
  type DealRow,
  dealLabelIds,
  type Result,
  reloadDeal,
  writableDeal,
} from './store.ts'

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
// - Не больше MAX_LABELS_PER_DEAL (@alpi/shared) меток у сделки: следующая — 422
//   DEAL_LABEL_LIMIT_REACHED.
// - Изменение пишется в историю сделки (change_log) полем `labels`: «было → стало» списками id в
//   порядке справочника, автор — пользователь, ключ или источник заявок (тикет crm-intake/18,
//   intake/deal-targets.ts). «Час оновлення» (`updated_at`) сдвигается.
//   Событий `/v1` о метках нет (spec.md, «Вне эпика»).
// - Гонки: строка сделки — FOR UPDATE (writableDeal) до чтения её меток, поэтому две постановки
//   на одну сделку идут по очереди и предел не проскочить вдвоём; метка — FOR KEY SHARE, её
//   удаление (deal-labels.ts) ждёт конца транзакции.

/** Имя поля истории сделки (change_log.field) для изменения меток. */
export const LABELS_HISTORY_FIELD = 'labels'

/**
 * `labelIds` тела `POST /v1/deals`: undefined — поля нет; иначе — список uuid без повторов (повтор
 * схлопывается) или отказ: не список uuid — 400 INVALID_DEAL, больше MAX_LABELS_PER_DEAL —
 * 422 DEAL_LABEL_LIMIT_REACHED.
 */
export function readLabelIds(raw: unknown): Result<string[] | undefined> {
  if (raw === undefined) return ok(undefined)
  if (!Array.isArray(raw)) return refuse(400, 'INVALID_DEAL', { path: 'labelIds' })
  const ids: string[] = []
  for (const [index, value] of raw.entries()) {
    if (typeof value !== 'string' || !UUID.test(value)) {
      return refuse(400, 'INVALID_DEAL', { path: `labelIds.${index}` })
    }
    const id = value.toLowerCase()
    if (!ids.includes(id)) ids.push(id)
  }
  if (ids.length > MAX_LABELS_PER_DEAL) return refuse(422, 'DEAL_LABEL_LIMIT_REACHED')
  return ok(ids)
}

/**
 * Метки `labelIds` есть в справочнике проекта — заблокированы FOR KEY SHARE до конца
 * транзакции; хоть одной нет — 404 LABEL_NOT_FOUND.
 */
export async function lockLabels(
  ctx: Pick<DealContext, 'db' | 'projectId'>,
  labelIds: readonly string[],
): Promise<Result<null>> {
  if (labelIds.length === 0) return ok(null)
  if (!labelIds.every((id) => UUID.test(id))) return refuse(404, 'LABEL_NOT_FOUND')
  const unique = [...new Set(labelIds.map((id) => id.toLowerCase()))]
  const found = await ctx.db
    .selectFrom('deal_label')
    .select('id')
    .where('project_id', '=', ctx.projectId)
    .where('id', 'in', unique)
    .orderBy('id')
    .forKeyShare()
    .execute()
  return found.length === unique.length ? ok(null) : refuse(404, 'LABEL_NOT_FOUND')
}

/**
 * Ставит метки `labelIds` (заблокированные: lockLabels, у приёма — intake/deal-targets.ts) сделке
 * `dealId` от имени автора: пользователь, ключ или источник заявок.
 * Без записи в историю: её пишет вызывающий (создание сделки историю полей не пишет).
 */
export async function insertDealLabels(
  ctx: ChangeAuthor,
  dealId: string,
  labelIds: readonly string[],
): Promise<void> {
  if (labelIds.length === 0) return
  await ctx.db
    .insertInto('deal_label_link')
    .values(
      labelIds.map((labelId) => ({
        project_id: ctx.projectId,
        deal_id: dealId,
        label_id: labelId.toLowerCase(),
        created_by: ctx.actorId,
        created_by_api_key_id: ctx.actorApiKeyId ?? null,
        created_by_intake_source_id: ctx.actorIntakeSourceId ?? null,
      })),
    )
    .execute()
}

/**
 * Меняет метки заблокированной сделки `id`, у которой стоят `before`: ставит `added`, снимает
 * `removed` (уже проверенные) — с «Часом оновлення» и одной записью истории.
 */
export async function writeDealLabels(
  author: ChangeAuthor,
  id: string,
  {
    before,
    added,
    removed = [],
  }: { before: readonly string[]; added: readonly string[]; removed?: readonly string[] },
): Promise<void> {
  const { db } = author
  if (removed.length > 0) {
    await db
      .deleteFrom('deal_label_link')
      .where('deal_id', '=', id)
      .where('label_id', 'in', [...removed])
      .execute()
  }
  await insertDealLabels(author, id, added)
  await db.updateTable('deal').set({ updated_at: sql`now()` }).where('id', '=', id).execute()
  const after = (await dealLabelIds(db, [id])).get(id) ?? []
  const change = { field: LABELS_HISTORY_FIELD, before, after }
  await recordChanges(author, { type: 'deal', id }, [change])
}

/**
 * Поставить сделке метки `add` и снять `remove` (все — из справочника, иначе 404): одна запись истории
 * `labels` и «Час оновлення». Стоящая и так метка не ставится, отсутствующая не снимается; менять
 * нечего — сделка не трогается. Ответ — строка сделки. Зовут маршруты меток, массовые действия
 * (bulk-change.ts) и их отмена (history/bulk-undo/deal-fields.ts).
 */
export async function changeDealLabels(
  ctx: DealContext,
  dealId: string,
  { add = [], remove = [] }: { add?: readonly string[]; remove?: readonly string[] },
): Promise<Result<DealRow>> {
  const found = await writableDeal(ctx, dealId)
  if (!found.ok) return found
  const { id } = found.value
  const locked = await lockLabels(ctx, [...add, ...remove])
  if (!locked.ok) return locked
  const before = (await dealLabelIds(ctx.db, [id])).get(id) ?? []
  const added = add.map((label) => label.toLowerCase()).filter((label) => !before.includes(label))
  const removed = remove
    .map((label) => label.toLowerCase())
    .filter((label) => before.includes(label))
  if (added.length + removed.length === 0) return found
  if (added.length > 0 && before.length - removed.length + added.length > MAX_LABELS_PER_DEAL) {
    return refuse(422, 'DEAL_LABEL_LIMIT_REACHED')
  }
  await writeDealLabels(ctx, id, { before, added, removed })
  return ok(await reloadDeal(ctx, id))
}

/** Поставить метку: `PUT /v1/deals/:id/labels/:labelId` и массовое действие. */
export const putDealLabel = (ctx: DealContext, dealId: string, labelId: string) =>
  changeDealLabels(ctx, dealId, { add: [labelId] })

/** Снять метку: `DELETE /v1/deals/:id/labels/:labelId` и массовое действие. */
export const deleteDealLabel = (ctx: DealContext, dealId: string, labelId: string) =>
  changeDealLabels(ctx, dealId, { remove: [labelId] })
