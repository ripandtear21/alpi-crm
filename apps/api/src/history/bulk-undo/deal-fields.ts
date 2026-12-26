import type { Database } from '@alpi/db'
import { hasStandalone, pipelineAllowed } from '@alpi/shared'
import { sql, type Transaction } from 'kysely'
import type { ChangeAuthor, FieldChange } from '../../change-log/record.ts'
import { recordChanges } from '../../change-log/record.ts'
import { changeDealLabels, LABELS_HISTORY_FIELD } from '../../deals/labels.ts'
import { personInScope } from '../../deals/scope.ts'
import { dealContextOf, dealLabelIds, dealTriggerCode } from '../../deals/store.ts'
import { emitDealChanges } from '../../events/deal-events.ts'
import { lockActiveMember } from '../../members/active-member.ts'
import { returnDealTasks } from '../../tasks/deal-transfer.ts'
import { CLOSING_FIELDS } from '../key-undo/fields.ts'
import { anyOf, type LaterRow, laterEdit, type RecordPlan } from '../undo/engine.ts'
import { refused } from '../undo/records.ts'
import {
  type UndoContext,
  type UndoFieldValue,
  type UndoHandlerPart,
  UndoRefusal,
} from '../undo/registry.ts'
import type { UndoneRows } from '../undo/undone.ts'

// Откат массовых операций со сделками (тикет crm-history/04; .scratch/crm-history/spec.md,
// «Откат массовой операции»): часть обработчика сделки для движка отката тикета 03
// (history/undo/registry.ts) — поля, которые пишут массовые действия (deals/bulk.ts,
// deals/transfer.ts):
//
// | действие                       | поле истории | откат                           |
// |--------------------------------|--------------|---------------------------------|
// | deals.archive, deals.unarchive | archivedAt   | снять архив / поставить обратно |
// | deals.stage                    | stageId      | вернуть прежний этап            |
// | deals.move (bulk-change.ts)    | pipelineId,  | вернуть воронку и этап вместе   |
// |                                | stageId      |                                 |
// | deals.label_add, label_remove  | labels       | снять поставленную, поставить   |
// |                                |              | снятую                          |
// | deals.assign, deals.transfer   | ownerId      | вернуть прежнего ответственного |
// | deals.trash                    | deletedAt    | основа сделки (undo/records.ts) |
//
// Остальные массовые действия (статус, сумма, дата закрытия, своё поле; тикет crm-deals/29) возвращают
// части key-undo/fields.ts и custom.ts, созданные задачи — owners.ts.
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
//   а не переход; удалённый этап — STAGE_DELETED, этап другой воронки — STAGE_NOT_IN_PIPELINE. Так же
//   возвращается и перенос, в том числе в архивную воронку; поля, которые он заполнил (свои и, с тикета
//   crm-fields/12, сумма, дата закрытия, организация, ответственный, метки), пустеют только вместе с
//   возвратом. Так же — у смены этапа и выигрыша с заполнением (тикет crm-deals/35). После операции
//   этап, воронку или статус сделки меняли, пусть и не те, что писала операция, — заполненное остаётся:
//   там, где сделка теперь, оно может быть обязательным (keepFilled);
// - метка возвращается сама по себе, а не весь прежний набор: остальные метки сделки могла поменять
//   синхронизация Pipedrive, у неё строк истории нет. Снятую метку удалили из справочника — вернуть
//   нечего, LABEL_NOT_FOUND; удалили поставленную — её на сделке уже нет, отмена проходит (тикет
//   crm-tasks/17);
// - прежний ответственный возвращается, только если у откатывающего есть право «передача
//   сделок» и прежний ответственный в его охвате изменения (иначе NO_PERMISSION), и если тот
//   участник проекта (иначе OWNER_NOT_MEMBER). Отключённому сделка возвращается тоже: отмена
//   передачи ставит всё как было, а его записи видны в счётчике и передаются снова (тикет
//   crm-build/28; прежде — OWNER_NOT_MEMBER, отменено 2026-12-24, 13.0.5);
//   прежний ответственный null — сделка возвращается в общую очередь. Сделку, которую человек взял из
//   очереди себе своей же операцией (перенос с заполнением, тикет crm-fields/12), он возвращает туда и
//   без «передачи сделок»: взять её он мог тоже без неё.

/** Поля сделки, которые возвращает эта часть (имена API, как `change_log.field`). */
export const DEAL_BULK_UNDO_FIELDS = ['archivedAt', 'pipelineId', 'stageId', 'ownerId'] as const

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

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

/** Архив: вернуть отметку или снять её. */
function revertArchive(deal: DealRow, value: unknown): Step {
  const target = archivedValue(value)
  // Цель — «в архиве или нет»: уже в нужном состоянии — менять нечего.
  if ((deal.archived_at === null) === (target === null)) return null
  return {
    next: { ...deal, archived_at: target },
    change: { field: 'archivedAt', before: iso(deal.archived_at), after: iso(target) },
  } satisfies Step
}

/**
 * Этап `value` воронки `pipelineId` — вместе с самой воронкой, если перенос её сменил. В воронку,
 * закрытую роли откатывающего, сделка не возвращается, как и переносится (тикет crm-build/33).
 */
async function revertStage(
  trx: Transaction<Database>,
  deal: DealRow,
  value: unknown,
  pipelineId: unknown,
  { viewer }: UndoContext,
): Promise<{ next: DealRow; changes: FieldChange[] } | null> {
  if (typeof value !== 'string' || !UUID.test(value)) throw new UndoRefusal('INVALID_VALUE')
  const stageId = value.toLowerCase()
  if (deal.stage_id === stageId) return null
  const stage = await trx
    .selectFrom('stage')
    .select(['pipeline_id', 'deleted_at'])
    .where('id', '=', stageId)
    .executeTakeFirst()
  if (!stage || stage.deleted_at !== null) throw new UndoRefusal('STAGE_DELETED')
  if (!pipelineAllowed(viewer.pipelines, stage.pipeline_id)) {
    throw new UndoRefusal('PERMISSION_DENIED')
  }
  if (stage.pipeline_id !== pipelineId) throw new UndoRefusal('STAGE_NOT_IN_PIPELINE')
  return {
    next: { ...deal, pipeline_id: stage.pipeline_id, stage_id: stageId },
    changes: [
      ...(stage.pipeline_id === deal.pipeline_id
        ? []
        : [{ field: 'pipelineId', before: deal.pipeline_id, after: stage.pipeline_id }]),
      { field: 'stageId', before: deal.stage_id, after: stageId },
    ],
  }
}

/** Может ли откатывающий вернуть сделку или её задачу человеку `ownerId`: его охват изменения. */
const inWriteScope = (ownerId: string | null, { access, viewer }: UndoContext) =>
  personInScope(ownerId, access.permissions.scopes.deals.write, viewer)

/** Взял ли откатывающий сделку из общей очереди себе той самой операцией, которую отменяет. */
async function tookFromQueue(
  trx: Transaction<Database>,
  deal: DealRow,
  { undoId, actorId }: UndoContext,
): Promise<boolean> {
  if (deal.owner_id !== actorId) return false
  const { rows } = await sql`
    select from change_log c
    join history_operation o on o.project_id = c.project_id and o.id = c.operation_id
      and o.undone_by = ${undoId} and o.actor_id = ${actorId}
    where c.entity_type = 'deal' and c.entity_id = ${deal.id} and c.field = 'ownerId'
      and c.before = 'null'::jsonb
    limit 1
  `.execute(trx)
  return rows.length > 0
}

async function revertOwner(
  trx: Transaction<Database>,
  deal: DealRow,
  value: unknown,
  ctx: UndoContext,
) {
  if (value !== null && typeof value !== 'string') throw new UndoRefusal('INVALID_VALUE')
  if (deal.owner_id === value) return null
  if (value === null && (await tookFromQueue(trx, deal, ctx))) {
    return {
      next: { ...deal, owner_id: null },
      change: { field: 'ownerId', before: deal.owner_id, after: null },
    } satisfies Step
  }
  const { permissions } = ctx.access
  // Смена ответственного — как у массовой передачи (deals/bulk.ts, assignDeals): право
  // «передача сделок», и новый (здесь — прежний) ответственный в охвате изменения.
  if (!hasStandalone(permissions, 'transfer_deals')) throw new UndoRefusal('PERMISSION_DENIED')
  if (!inWriteScope(value, ctx)) {
    throw new UndoRefusal('PERMISSION_DENIED')
  }
  if (value !== null && !(await lockActiveMember(trx, value, { allowDisabled: true }))) {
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
  const pipeline = values.find(({ field }) => field === 'pipelineId')
  for (const { field, value } of values) {
    let step: Step
    // Воронка — вместе с этапом: движок отдаёт их только парой (bulkLinked).
    if (field === 'pipelineId') continue
    if (field === 'stageId') {
      const place = await revertStage(trx, deal, value, pipeline?.value ?? deal.pipeline_id, ctx)
      deal = place?.next ?? deal
      changes.push(...(place?.changes ?? []))
      continue
    }
    if (field === 'archivedAt') step = revertArchive(deal, value)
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
        ...(fields.has('stageId')
          ? {
              pipeline_id: deal.pipeline_id,
              stage_id: deal.stage_id,
              stage_changed_at: sql`now()`,
            }
          : {}),
        ...(fields.has('ownerId') ? { owner_id: deal.owner_id } : {}),
        updated_at: sql`now()`,
      })
      .where('id', '=', id)
      .execute()
  } catch (error) {
    const code = dealTriggerCode(error)
    throw code === undefined ? error : new UndoRefusal(code)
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
      async (ownerId) =>
        inWriteScope(ownerId, ctx) &&
        (await lockActiveMember(trx, ownerId, { allowDisabled: true })),
    )
  }
}

/** Поля самого действия — места сделки и её итога; прочие поля той же операции оно заполнило. */
const PLACE_FIELDS: ReadonlySet<string | null> = new Set([
  'stageId',
  'pipelineId',
  ...CLOSING_FIELDS,
])

const isFilled = (field: string | null) => field !== null && !PLACE_FIELDS.has(field)

/** Действия, которые вместе с местом или итогом сделки заполняют её пустые поля (deals/bulk-fill.ts). */
const FILLING_ACTIONS = ['deals.move', 'deals.stage', 'deals.win']

/** Откатывается ли операция с одним из действий FILLING_ACTIONS. */
async function isFilling(
  trx: Transaction<Database>,
  operationIds: readonly string[],
): Promise<boolean> {
  const row = await trx
    .selectFrom('history_operation')
    .innerJoin('bulk_job', 'bulk_job.id', 'history_operation.bulk_job_id')
    .select('history_operation.id')
    .where(anyOf('history_operation.id', operationIds))
    .where('bulk_job.action', 'in', FILLING_ACTIONS)
    .limit(1)
    .executeTakeFirst()
  return row !== undefined
}

/**
 * Сделки из `ids`, у которых после операций `operationIds` сменили этап, воронку или статус, — с
 * последней такой строкой истории. Воронка без этапа не меняется, поэтому отдельно её не ищем. «После» —
 * как у движка отката: не раньше последней строки операций у этой сделки, по времени вставки. Строки
 * `undone` — операций, которые уже отменили, и их отмен — не считаются.
 */
async function movedAfter(
  trx: Transaction<Database>,
  ids: readonly string[],
  operationIds: readonly string[],
  undone: UndoneRows,
): Promise<Map<string, LaterRow>> {
  const { rows } = await sql<LaterRow>`
    with own as (
      select entity_id, max(coalesce(recorded_at, occurred_at)) as last_at
      from change_log
      where entity_type = 'deal' and ${anyOf('entity_id', ids)}
        and ${anyOf('operation_id', operationIds)}
      group by entity_id
    )
    select distinct on (c.entity_id) c.id, c.entity_id, c.field,
      coalesce(c.recorded_at, c.occurred_at) as occurred_at,
      c.actor_id, c.actor_api_key_id, c.actor_intake_source_id
    from change_log c
    join own on own.entity_id = c.entity_id
    where c.entity_type = 'deal' and ${anyOf('c.entity_id', ids)} and c.source is null
      and c.field in ('stageId', 'status')
      and coalesce(c.recorded_at, c.occurred_at) >= own.last_at
      and (c.operation_id is null or not ${anyOf('c.operation_id', operationIds)})
      and c.id <> all(${[...undone]}::uuid[])
    order by c.entity_id, coalesce(c.recorded_at, c.occurred_at) desc, c.id desc
  `.execute(trx)
  return new Map(rows.map((row) => [row.entity_id, row]))
}

/**
 * Заполненное переносом, сменой этапа или выигрышем остаётся, если место или итог сделки меняли после
 * операции (`moved`) — даже когда сама операция этого поля не писала — или итог не возвращается по другой
 * причине: статус записала синхронизация, причины проигрыша больше нет. Иначе сделка стояла бы на этапе или
 * выигранной с пустым обязательным полем. Этап и статус самой операции отмена при этом возвращает, если их
 * никто не менял.
 */
function keepFilled(plan: RecordPlan, moved: LaterRow | undefined): RecordPlan {
  const { action } = plan
  if (action.kind !== 'revert') return plan
  const stays =
    moved === undefined
      ? plan.items.find((i) => i.field === 'status' && i.outcome === 'skipped')
      : { reason: 'CHANGED_AFTER' as const, laterEdit: laterEdit(moved), laterChangeId: moved.id }
  if (!stays) return plan
  const values = action.values.filter(({ field }) => !isFilled(field))
  return {
    ...plan,
    items: plan.items.map((i) =>
      isFilled(i.field) && i.outcome === 'reverted'
        ? { ...i, ...stays, field: i.field, outcome: 'skipped', change: null }
        : i,
    ),
    action: values.length > 0 ? { kind: 'revert', values } : { kind: 'none' },
  }
}

/** Часть обработчика сделки: поля массовых действий. */
export const DEAL_BULK_UNDO_PART: UndoHandlerPart = {
  entityType: 'deal',
  fields: new Set(DEAL_BULK_UNDO_FIELDS),
  bulkFields: new Set(['pipelineId']),
  bulkLinked: [['pipelineId', 'stageId']],
  async current(trx, ids) {
    const rows = await trx
      .selectFrom('deal')
      .select(['id', 'pipeline_id', 'stage_id', 'owner_id', 'archived_at'])
      .where('id', 'in', [...ids])
      .execute()
    return new Map(
      rows.map((row) => [
        row.id,
        new Map([
          ['archivedAt', iso(row.archived_at)],
          ['pipelineId', row.pipeline_id],
          ['stageId', row.stage_id],
          ['ownerId', row.owner_id],
        ]),
      ]),
    )
  },
  async settle(trx, plans, operationIds, undone) {
    const ids = plans.flatMap(({ ref, action }) =>
      action.kind === 'revert' && action.values.some(({ field }) => isFilled(field))
        ? [ref.entityId]
        : [],
    )
    if (ids.length === 0 || !(await isFilling(trx, operationIds))) return [...plans]
    const moved = await movedAfter(trx, ids, operationIds, undone)
    return plans.map((plan) => keepFilled(plan, moved.get(plan.ref.entityId)))
  },
  revert: revertDeal,
}

/** Метка, которую поставило или сняло массовое действие. */
const DEAL_LABELS_UNDO_PART: UndoHandlerPart = {
  entityType: 'deal',
  fields: new Set([LABELS_HISTORY_FIELD]),
  bulkFields: new Set([LABELS_HISTORY_FIELD]),
  async current(trx, ids) {
    const labels = await dealLabelIds(trx, ids)
    return new Map(ids.map((id) => [id, new Map([[LABELS_HISTORY_FIELD, labels.get(id) ?? []]])]))
  },
  async revert(trx, id, _values, ctx) {
    const { rows } = await sql<{ before: string[]; after: string[] }>`
      select c.before, c.after from change_log c
      join history_operation o on o.project_id = c.project_id and o.id = c.operation_id
        and o.undone_by = ${ctx.undoId}
      where c.entity_type = 'deal' and c.entity_id = ${id} and c.field = ${LABELS_HISTORY_FIELD}
    `.execute(trx)
    const [change] = rows
    if (!change) throw new UndoRefusal('INVALID_VALUE')
    const { before, after } = change
    // Поставленной метки на сделке уже нет — снимать нечего, даже если её удалили и из справочника.
    const current = (await dealLabelIds(trx, [id])).get(id) ?? []
    refused(
      await changeDealLabels(dealContextOf(trx, ctx), id, {
        add: before.filter((label) => !after.includes(label)),
        remove: after.filter((label) => !before.includes(label) && current.includes(label)),
      }),
    )
  },
}

/** Части реестра отката тикета 04: после основ записей с корзиной (undo/records.ts). */
export const DEAL_BULK_UNDO_PARTS: readonly UndoHandlerPart[] = [
  DEAL_BULK_UNDO_PART,
  DEAL_LABELS_UNDO_PART,
]
