import type { Database } from '@alpi/db'
import { sql, type Transaction } from 'kysely'
import { isConcurrencyFailure } from '../../bulk/registry.ts'
import { dealTriggerCode } from '../../deals/store.ts'
import {
  planRecords,
  type RecordPlan,
  type RecordRef,
  recordKey,
  settlePlans,
  skipWhole,
} from './engine.ts'
import { type UndoContext, UndoRefusal, type UndoRegistry } from './registry.ts'
import { writeItems } from './report.ts'
import type { UndoneEdits } from './undone.ts'

// Выполнение отката по группам записей (тикет crm-history/16). Обычно группа — одна запись. Контакты,
// между которыми ключ перенёс телефон или email, — одна группа (registry.ts, `units`): она
// выполняется целиком, в одной точке сохранения и одной транзакции, даже если порция кончилась
// посередине. Отказ одной записи отменяет сделанное в группе; группа считается заново уже с этим
// отказом — номер не забирают у одного контакта, если другой его не получил.

/** Код отказа записи: UndoRefusal — его код, ошибка базы — DB_<SQLSTATE>, прочее — FAILED. */
export function refusalCode(error: unknown): string {
  if (error instanceof UndoRefusal && /^[A-Z][A-Z0-9_]{0,59}$/.test(error.code)) return error.code
  const state = (error as { code?: unknown } | null)?.code
  if (typeof state === 'string' && /^[0-9A-Z]{5}$/.test(state)) {
    // Отказ триггера сделки — тем же кодом, что у правки сделки.
    return dealTriggerCode(error) ?? `DB_${state}`
  }
  return 'FAILED'
}

/** Группа каждой записи `refs` (registry.ts, `units`): ключ записи → все записи её группы. */
export async function unitsOf(
  trx: Transaction<Database>,
  registry: UndoRegistry,
  operationIds: readonly string[],
  refs: readonly RecordRef[],
): Promise<Map<string, RecordRef[]>> {
  const found = new Map<string, RecordRef[]>(refs.map((ref) => [recordKey(ref), [ref]]))
  for (const entityType of new Set(refs.map((ref) => ref.entityType))) {
    const ids = refs.flatMap((ref) => (ref.entityType === entityType ? [ref.entityId] : []))
    for (const unit of (await registry.get(entityType)?.units?.(trx, ids, operationIds)) ?? []) {
      const members = unit.map((entityId) => ({ entityType, entityId }))
      for (const member of members) found.set(recordKey(member), members)
    }
  }
  return found
}

/**
 * План записи, которая получила отказ: она идёт в отчёт целиком с REFUSED (или NO_PERMISSION, если
 * модуль отказал по правам); пропуски полей из плана остаются.
 */
function refusedPlan(ctx: UndoContext, plan: RecordPlan, error: unknown): RecordPlan {
  const code = refusalCode(error)
  if (!(error instanceof UndoRefusal)) {
    console.error(`откат ${ctx.undoId}: ${recordKey(plan.ref)}`, error)
  }
  const whole =
    code === 'PERMISSION_DENIED'
      ? skipWhole(plan.ref, 'NO_PERMISSION')
      : skipWhole(plan.ref, 'REFUSED', { detail: code })
  return {
    ref: plan.ref,
    // Строка записи целиком (перенесённая история Pipedrive) уступает строке отказа: у записи одна
    // такая строка.
    items: [...plan.items.filter((i) => i.outcome === 'skipped' && i.field !== null), whole],
    action: { kind: 'none' },
  }
}

/** Выполнить планы по порядку; ответ — план первой записи, которая получила отказ, или null. */
async function runPlans(
  trx: Transaction<Database>,
  registry: UndoRegistry,
  ctx: UndoContext,
  plans: readonly RecordPlan[],
): Promise<RecordPlan | null> {
  for (const [index, plan] of plans.entries()) {
    const handler = registry.get(plan.ref.entityType)
    const { entityId } = plan.ref
    try {
      if (plan.action.kind === 'trash') await handler?.trash?.(trx, entityId, ctx)
      if (plan.action.kind === 'revert') {
        await handler?.revert?.(trx, entityId, plan.action.values, ctx, plans.slice(index + 1))
      }
    } catch (error) {
      if (isConcurrencyFailure(error)) throw error
      return refusedPlan(ctx, plan, error)
    }
  }
  return null
}

/**
 * Откатить группу `refs` и записать её строки отчёта; `undone` — операции, отменённые позже, у записей
 * порции (undone.ts). Взаимная блокировка и ошибка сериализации —
 * не отказ: пробрасываются и откатывают порцию.
 */
export async function executeUnit(
  trx: Transaction<Database>,
  registry: UndoRegistry,
  ctx: UndoContext,
  operationIds: readonly string[],
  refs: readonly RecordRef[],
  undone: UndoneEdits,
): Promise<void> {
  let plans = await planRecords(trx, registry, ctx, operationIds, refs, { lock: true, undone })
  // Каждый проход, кроме последнего, добавляет одну запись с отказом: цикл конечен.
  for (;;) {
    const settled = await settlePlans(trx, registry, operationIds, plans, undone.rows)
    await sql`savepoint undo_unit`.execute(trx)
    const failed = await runPlans(trx, registry, ctx, settled)
    if (failed === null) {
      await sql`release savepoint undo_unit`.execute(trx)
      const items = settled.flatMap((plan) => plan.items)
      await writeItems(trx, ctx.projectId, ctx.undoId, items)
      return
    }
    await sql`rollback to savepoint undo_unit`.execute(trx)
    await sql`release savepoint undo_unit`.execute(trx)
    plans = plans.map((plan) => (recordKey(plan.ref) === recordKey(failed.ref) ? failed : plan))
  }
}
