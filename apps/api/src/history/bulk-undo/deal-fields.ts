import type { Database } from '@alpi/db'
import { hasStandalone } from '@alpi/shared'
import { sql, type Transaction } from 'kysely'
import type { ChangeAuthor, FieldChange } from '../../change-log/record.ts'
import { recordChanges } from '../../change-log/record.ts'
import { ownerAllowed } from '../../deals/scope.ts'
import { emitDealChanges } from '../../events/deal-events.ts'
import { lockActiveMember } from '../../members/active-member.ts'
import { returnDealTasks } from '../../tasks/deal-transfer.ts'
import {
  type UndoContext,
  type UndoFieldValue,
  type UndoHandlerPart,
  UndoRefusal,
} from '../undo/registry.ts'

// Откат массовых операций со сделками (тикет crm-history/04; .scratch/crm-history/spec.md,
// «Откат массовой операции»): часть обработчика сделки для движка отката тикета 03
// (history/undo/registry.ts) — поля, которые пишут массовые действия (deals/bulk.ts,
// deals/transfer.ts):
//
// | действие                       | поле истории | откат                           |
// |--------------------------------|--------------|---------------------------------|
// | deals.archive, deals.unarchive | archivedAt   | снять архив / поставить обратно |
// | deals.stage                    | stageId      | вернуть прежний этап            |
// | deals.assign, deals.transfer   | ownerId      | вернуть прежнего ответственного |
// | deals.trash                    | deletedAt    | основа сделки (undo/records.ts) |
//
// Какие поля вернуть и к какому значению, решает движок; часть только меняет сделку, пишет
// историю «было → стало» и события сделки (events/deal-events.ts) от имени того, кто откатывает.
// Право «сделки: изменять» и охват по текущему ответственному проверены основой (inScope);
// отказ на записи — UndoRefusal: запись пропускается с причиной, остальные откатываются.
//
// Со сделкой возвращаются задачи, которые перешли с этой операцией (тикет crm-pipedrive-look/85,
// tasks/deal-transfer.ts), — той же записью: сделка не вернулась — задачи остаются где были.
// Задача возвращается к тому, у кого была: у задач слитой сделки это может быть не ответственный
// оставшейся (тикет 86), и условия для него те же — участник и в охвате откатывающего. Отдельных
// строк в отчёте у задач нет.
//
// Решено без владельца — подтвердить:
// - архив ставится обратно с прежним временем архивации (значение «было» из истории);
// - этап возвращается без проверки обязательных полей этапа: это возврат прежнего состояния,
//   а не переход; удалённый этап — STAGE_DELETED, этап другой воронки — STAGE_NOT_IN_PIPELINE;
// - прежний ответственный возвращается, только если у откатывающего есть право «передача
//   сделок» и прежний ответственный в его охвате изменения (иначе NO_PERMISSION), и если тот
//   ещё участник проекта (иначе OWNER_NOT_MEMBER — в том числе после отключения участника);
//   прежний ответственный null — сделка возвращается в общую очередь.

/** Поля сделки, которые возвращает эта часть (имена API, как `change_log.field`). */
export const DEAL_BULK_UNDO_FIELDS = ['archivedAt', 'stageId', 'ownerId'] as const

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/** SQLSTATE триггера deal_stage_live (migrations/0010_deals.ts). */
const STAGE_DELETED = 'DL001'

/** Сделка, как её читает откат: то, что меняется, и то, о чём пишутся события. */
interface DealRow {
  id: string
  pipeline_id: string
  stage_id: string
  status: string
  lost_reason_id: string | null
  owner_id: string | null
  archived_at: Date | string | null
}

/** Изменение сделки по одному полю: новое состояние и строка истории. */
type Step = { next: DealRow; change: FieldChange } | null

const iso = (value: Date | string | null) => (value === null ? null : new Date(value).toISOString())

/** Значение «было» поля archivedAt: null или время ISO 8601; иное — отказ. */
function archivedValue(value: unknown): Date | null {
  if (value === null) return null
  const date = typeof value === 'string' ? new Date(value) : null
  if (!date || Number.isNaN(date.getTime())) throw new UndoRefusal('INVALID_VALUE')
  return date
}

/**
 * Архив. «Одна открытая сделка у контакта в воронке» при снятии архива держит индекс базы
 * deal_one_open_per_contact: его отказ на обновлении — OPEN_DEAL_EXISTS (revertDeal).
 */
function revertArchive(deal: DealRow, value: unknown): Step {
  const target = archivedValue(value)
  // Цель — «в архиве или нет»: уже в нужном состоянии — менять нечего.
  if ((deal.archived_at === null) === (target === null)) return null
  return {
    next: { ...deal, archived_at: target },
    change: { field: 'archivedAt', before: iso(deal.archived_at), after: iso(target) },
  } satisfies Step
}

async function revertStage(trx: Transaction<Database>, deal: DealRow, value: unknown) {
  if (typeof value !== 'string' || !UUID.test(value)) throw new UndoRefusal('INVALID_VALUE')
  const stageId = value.toLowerCase()
  if (deal.stage_id === stageId) return null
  const stage = await trx
    .selectFrom('stage')
    .select(['pipeline_id', 'deleted_at'])
    .where('id', '=', stageId)
    .executeTakeFirst()
  if (!stage || stage.deleted_at !== null) throw new UndoRefusal('STAGE_DELETED')
  if (stage.pipeline_id !== deal.pipeline_id) throw new UndoRefusal('STAGE_NOT_IN_PIPELINE')
  return {
    next: { ...deal, stage_id: stageId },
    change: { field: 'stageId', before: deal.stage_id, after: stageId },
  } satisfies Step
}

/** Может ли откатывающий вернуть сделку или её задачу человеку `ownerId`: его охват изменения. */
const inWriteScope = (ownerId: string | null, { access, viewer }: UndoContext) =>
  ownerAllowed(ownerId, access.permissions.scopes.deals.write, viewer)

async function revertOwner(
  trx: Transaction<Database>,
  deal: DealRow,
  value: unknown,
  ctx: UndoContext,
) {
  if (value !== null && typeof value !== 'string') throw new UndoRefusal('INVALID_VALUE')
  if (deal.owner_id === value) return null
  const { permissions } = ctx.access
  // Смена ответственного — как у массовой передачи (deals/bulk.ts, assignDeals): право
  // «передача сделок», и новый (здесь — прежний) ответственный в охвате изменения.
  if (!hasStandalone(permissions, 'transfer_deals')) throw new UndoRefusal('PERMISSION_DENIED')
  if (!inWriteScope(value, ctx)) {
    throw new UndoRefusal('PERMISSION_DENIED')
  }
  if (value !== null && !(await lockActiveMember(trx, value))) {
    throw new UndoRefusal('OWNER_NOT_MEMBER')
  }
  return {
    next: { ...deal, owner_id: value },
    change: { field: 'ownerId', before: deal.owner_id, after: value },
  } satisfies Step
}

/** Вернуть поля массовых действий сделки `id` (строка заблокирована планом движка). */
async function revertDeal(
  trx: Transaction<Database>,
  id: string,
  values: readonly UndoFieldValue[],
  ctx: UndoContext,
): Promise<void> {
  const before: DealRow = await trx
    .selectFrom('deal')
    .select([
      'id',
      'pipeline_id',
      'stage_id',
      'status',
      'lost_reason_id',
      'owner_id',
      'archived_at',
    ])
    .where('id', '=', id)
    .executeTakeFirstOrThrow()
  let deal = before
  const changes: FieldChange[] = []
  for (const { field, value } of values) {
    let step: Step
    if (field === 'archivedAt') step = revertArchive(deal, value)
    else if (field === 'stageId') step = await revertStage(trx, deal, value)
    else if (field === 'ownerId') step = await revertOwner(trx, deal, value, ctx)
    else throw new Error(`откат сделки: поле ${field} не из массовых действий`)
    if (step) {
      deal = step.next
      changes.push(step.change)
    }
  }
  if (changes.length === 0) return

  const fields = new Set(changes.map((c) => c.field))
  try {
    await trx
      .updateTable('deal')
      .set({
        ...(fields.has('archivedAt') ? { archived_at: deal.archived_at } : {}),
        ...(fields.has('stageId') ? { stage_id: deal.stage_id, stage_changed_at: sql`now()` } : {}),
        ...(fields.has('ownerId') ? { owner_id: deal.owner_id } : {}),
        updated_at: sql`now()`,
      })
      .where('id', '=', id)
      .execute()
  } catch (error) {
    const { constraint, code } = error as { constraint?: unknown; code?: unknown }
    if (constraint === 'deal_one_open_per_contact') throw new UndoRefusal('OPEN_DEAL_EXISTS')
    if (code === STAGE_DELETED) throw new UndoRefusal('STAGE_DELETED')
    throw error
  }
  // Автор истории и событий — тот, кто откатывает; operation_id отката ставит база.
  const author: ChangeAuthor = { db: trx, projectId: ctx.projectId, actorId: ctx.actorId }
  await recordChanges(author, { type: 'deal', id }, changes)
  await emitDealChanges(author, before, deal)
  if (fields.has('ownerId')) {
    await returnDealTasks(
      author,
      ctx.undoId,
      id,
      async (ownerId) => inWriteScope(ownerId, ctx) && (await lockActiveMember(trx, ownerId)),
    )
  }
}

/** Часть обработчика сделки: поля массовых действий. */
export const DEAL_BULK_UNDO_PART: UndoHandlerPart = {
  entityType: 'deal',
  fields: new Set(DEAL_BULK_UNDO_FIELDS),
  revert: revertDeal,
}

/** Части реестра отката тикета 04: после основ записей с корзиной (undo/records.ts). */
export const DEAL_BULK_UNDO_PARTS: readonly UndoHandlerPart[] = [DEAL_BULK_UNDO_PART]
