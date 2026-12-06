import { sql } from 'kysely'
import { recordChanges } from '../change-log/record.ts'
import { ok, refuse, UUID } from '../contacts/http.ts'
import {
  type DealContext,
  type DealRow,
  type DealView,
  dealLabelIds,
  dealView,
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
  ctx: DealContext,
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
 * Ставит метки `labelIds` (проверенные lockLabels) сделке `dealId` от имени автора запроса.
 * Без записи в историю: её пишет вызывающий (создание сделки историю полей не пишет).
 */
export async function insertDealLabels(
  ctx: DealContext,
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
      })),
    )
    .execute()
}

/** Сделка, которую можно менять, её метка из справочника и метки сделки до изменения. */
interface LabelTarget {
  row: DealRow
  labelId: string
  before: string[]
}

/** Общее начало PUT и DELETE: сделка (404, 403), потом метка (404). */
async function labelTarget(
  ctx: DealContext,
  dealId: string,
  labelId: string,
): Promise<Result<LabelTarget>> {
  const found = await writableDeal(ctx, dealId)
  if (!found.ok) return found
  if (!UUID.test(labelId)) return refuse(404, 'LABEL_NOT_FOUND')
  const label = labelId.toLowerCase()
  const locked = await lockLabels(ctx, [label])
  if (!locked.ok) return locked
  const before = (await dealLabelIds(ctx.db, [found.value.id])).get(found.value.id) ?? []
  return ok({ row: found.value, labelId: label, before })
}

/** После изменения меток: «Час оновлення», история `labels` и ответ — сделка. */
async function labelsChanged(ctx: DealContext, target: LabelTarget): Promise<DealView> {
  await ctx.db
    .updateTable('deal')
    .set({ updated_at: sql`now()` })
    .where('id', '=', target.row.id)
    .execute()
  const after = await dealView(ctx, await reloadDeal(ctx, target.row.id))
  await recordChanges(ctx, { type: 'deal', id: target.row.id }, [
    { field: LABELS_HISTORY_FIELD, before: target.before, after: after.labelIds },
  ])
  return after
}

/** `PUT /v1/deals/:id/labels/:labelId` — поставить метку. */
export async function putDealLabel(
  ctx: DealContext,
  dealId: string,
  labelId: string,
): Promise<Result<DealView>> {
  const target = await labelTarget(ctx, dealId, labelId)
  if (!target.ok) return target
  const { row, before } = target.value
  if (before.includes(target.value.labelId)) return ok(await dealView(ctx, row))
  if (before.length >= MAX_LABELS_PER_DEAL) return refuse(422, 'DEAL_LABEL_LIMIT_REACHED')
  await insertDealLabels(ctx, row.id, [target.value.labelId])
  return ok(await labelsChanged(ctx, target.value))
}

/** `DELETE /v1/deals/:id/labels/:labelId` — снять метку. */
export async function deleteDealLabel(
  ctx: DealContext,
  dealId: string,
  labelId: string,
): Promise<Result<DealView>> {
  const target = await labelTarget(ctx, dealId, labelId)
  if (!target.ok) return target
  const { row, before } = target.value
  if (!before.includes(target.value.labelId)) return ok(await dealView(ctx, row))
  await ctx.db
    .deleteFrom('deal_label_link')
    .where('deal_id', '=', row.id)
    .where('label_id', '=', target.value.labelId)
    .execute()
  return ok(await labelsChanged(ctx, target.value))
}
