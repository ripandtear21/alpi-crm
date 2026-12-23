import type { Database } from '@alpi/db'
import { type Kysely, sql, type Transaction } from 'kysely'
import { audit } from '../../audit/record.ts'
import {
  type BulkAction,
  type BulkContext,
  type BulkJobInfo,
  BulkRecordError,
  isConcurrencyFailure,
} from '../../bulk/registry.ts'
import { lockReturningTasks } from '../../tasks/deal-transfer.ts'
import type { OperationDescription } from '../operation.ts'
import {
  executePlan,
  HISTORY_UNDO_ACTION,
  mayUndo,
  parseRecordKey,
  planRecords,
  recordKey,
  refusalCode,
  touchedRecords,
  type UndoSubject,
  undoContext,
} from './engine.ts'
import { emitOperationUndone } from './events.ts'
import type { UndoContext, UndoRegistry } from './registry.ts'
import { type PlannedItem, undoCounts, writeItems } from './report.ts'

// Действие исполнителя массовых операций `history.undo` (тикет crm-history/03): откат идёт
// фоновой задачей bulk_job с id отката в `params.undoId` и записями «вид:id» в выборе, порциями
// и с прогрессом, как массовая операция. Запускает его только движок (engine.ts, startUndo):
// действие внутреннее, общий маршрут `POST /v1/bulk-jobs` его не знает.
//
// Права: каркас проверяет только участие откатывающего (authorize); на каждой порции действие
// заново проверяет право на откат (инициатор с «массовыми операциями» или администратор; ключ —
// администратор), на каждой записи — право и охват по её виду (обработчик). Всё, что не
// откатилось по правам, — в отчёт с NO_PERMISSION, а не в журнал ошибок операции.

export { HISTORY_UNDO_ACTION }

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** id отката из параметров задачи. */
function undoIdOf(params: Record<string, unknown>): string {
  const { undoId } = params
  if (typeof undoId !== 'string' || !UUID.test(undoId)) {
    throw new Error('откат: в параметрах задачи нет undoId')
  }
  return undoId
}

/** Откат задачи `job`: строка операции `undo` именно этой задачи и этого инициатора. */
async function undoOf(trx: Kysely<Database>, job: Omit<BulkJobInfo, 'projectId'>) {
  const undoId = undoIdOf(job.params)
  const undo = await trx
    .selectFrom('history_operation')
    .select([
      'id',
      'kind',
      'actor_id',
      'bulk_job_id',
      'undo_of_id',
      'undo_api_key_id',
      'undo_from',
      'undo_to',
    ])
    .where('id', '=', undoId)
    .executeTakeFirst()
  if (
    !undo ||
    undo.kind !== 'undo' ||
    undo.bulk_job_id !== job.bulkJobId ||
    undo.actor_id !== job.initiatorId
  ) {
    throw new Error(`откат ${undoId}: операция отката не принадлежит задаче ${job.bulkJobId}`)
  }
  return undo
}

/** Откатываемые операции отката `undoId` (помечены при запуске). */
async function targetsOf(trx: Kysely<Database>, undoId: string): Promise<string[]> {
  const rows = await trx
    .selectFrom('history_operation')
    .select('id')
    .where('undone_by', '=', undoId)
    .execute()
  return rows.map((r) => r.id)
}

/** Состояние порции: считается один раз на порцию (каркас создаёт контекст на каждую порцию). */
interface PortionState {
  ctx: UndoContext
  operationIds: string[]
  /** Право на откат у откатывающего сейчас. */
  allowed: boolean
}

/** Действие отката с обработчиками видов записей `registry`. */
export function undoBulkAction(registry: UndoRegistry): BulkAction {
  const portions = new WeakMap<BulkContext, Promise<PortionState>>()

  async function portionState(trx: Transaction<Database>, bulk: BulkContext) {
    const undo = await undoOf(trx, bulk)
    const operationIds = await targetsOf(trx, undo.id)
    let subject: UndoSubject = { kind: 'api_key' }
    if (undo.undo_of_id) {
      const target = await trx
        .selectFrom('history_operation')
        .select(['kind', 'actor_id'])
        .where('id', '=', undo.undo_of_id)
        .executeTakeFirstOrThrow()
      if (target.kind === 'bulk') subject = { kind: 'bulk', initiatorId: target.actor_id ?? '' }
    }
    return {
      ctx: await undoContext(trx, undo.id, bulk.initiatorId, bulk.access),
      operationIds,
      allowed: mayUndo(bulk.access, bulk.initiatorId, subject),
    }
  }

  return {
    internal: true,
    // Каркас проверяет участие и блокировку; право на откат и на записи — само действие.
    authorize: () => true,
    validate: () => 'откат запускается только маршрутами отката',
    async select(trx, _filter, ctx) {
      const undo = await undoOf(trx, ctx)
      return (await touchedRecords(trx, await targetsOf(trx, undo.id))).map(recordKey)
    },
    // Записи вне прав не отдаются каркасу: они идут в отчёт отката (apply).
    async inScope(trx, ids, bulk) {
      await lockContacts(trx, ids)
      // Со сделками вернутся их задачи (bulk-undo/deal-fields.ts): блокировки — до первой записи.
      await lockReturningTasks(trx, undoIdOf(bulk.params), await portionDeals(trx, ids))
      return new Set(ids)
    },
    async apply(trx, key, bulk) {
      const ref = parseRecordKey(key)
      if (!ref) throw new BulkRecordError('INVALID_RECORD', `запись отката: ${key}`)
      let state = portions.get(bulk)
      if (!state) {
        state = portionState(trx, bulk)
        portions.set(bulk, state)
      }
      const { ctx, operationIds, allowed } = await state
      if (!allowed) {
        await writeItems(trx, ctx.projectId, ctx.undoId, [wholeSkip(ref, 'NO_PERMISSION')])
        return
      }
      // Ошибка базы вне точки сохранения executePlan (отказ чтения в planRecords) — тоже отказ
      // записи в отчёте, а не FAILED в журнале операции. Взаимная блокировка — не отказ: каркас
      // откатывает порцию, и очередь её повторяет (тикет crm-build/25).
      await sql`savepoint undo_apply`.execute(trx)
      try {
        const [plan] = await planRecords(trx, registry, ctx, operationIds, [ref], { lock: true })
        if (plan) await executePlan(trx, registry, ctx, plan)
        await sql`release savepoint undo_apply`.execute(trx)
      } catch (error) {
        if (isConcurrencyFailure(error)) throw error
        await sql`rollback to savepoint undo_apply`.execute(trx)
        await sql`release savepoint undo_apply`.execute(trx)
        console.error(`откат ${ctx.undoId}: ${key}`, error)
        await writeItems(trx, ctx.projectId, ctx.undoId, [
          wholeSkip(ref, 'REFUSED', refusalCode(error)),
        ])
      }
    },
    async operation(trx, job): Promise<OperationDescription> {
      const undo = await undoOf(trx, job)
      return {
        kind: 'undo',
        id: undo.id,
        actorId: job.initiatorId,
        bulkJobId: job.bulkJobId,
        target: undo.undo_of_id
          ? { operationId: undo.undo_of_id }
          : {
              apiKeyId: undo.undo_api_key_id ?? '',
              from: new Date(undo.undo_from ?? 0),
              to: new Date(undo.undo_to ?? 0),
            },
      }
    },
    async denied(trx, ids, _code, job) {
      const undoId = undoIdOf(job.params)
      const refs = ids.map(parseRecordKey).filter((r) => r !== null)
      await writeItems(
        trx,
        job.projectId,
        undoId,
        refs.map((ref) => wholeSkip(ref, 'NO_PERMISSION')),
      )
    },
    async finish(trx, job) {
      const undoId = undoIdOf(job.params)
      const counts = await undoCounts(trx, undoId)
      await audit.record(trx, job.projectId, {
        action: 'history.undone',
        actorId: job.initiatorId,
        ip: null,
        entity: { type: 'history_operation', id: undoId },
        details: { bulkJobId: job.bulkJobId, counts },
      })
      // Внешней автоматизации — одно событие в конце отката той же транзакцией (тикет 06).
      await emitOperationUndone(trx, job, undoId, counts)
    },
  }
}

/**
 * Контакты порции — до её сделок и в порядке id (тикет crm-history/15): откат идёт от сделок к
 * контактам, а слияние, корзина контакта и правка сделки блокируют контакт раньше сделки
 * (deals/store.ts, lockDeals) — порция, в которой есть и сделки, и контакты, сцепилась бы с ними
 * (40P01).
 */
async function lockContacts(trx: Transaction<Database>, keys: readonly string[]): Promise<void> {
  const ids = keys.flatMap((key) => {
    const ref = parseRecordKey(key)
    return ref?.entityType === 'contact' ? [ref.entityId] : []
  })
  if (ids.length === 0) return
  await trx
    .selectFrom('contact')
    .select('id')
    .where('id', 'in', ids)
    .orderBy('id')
    .forUpdate()
    .execute()
}

/**
 * Все сделки порции (тикет crm-build/25): её записи и сделки её строк товаров, заметок и файлов.
 * Вложения идут в порядке своих id, и `apply` брал бы их сделки вразнобой.
 */
async function portionDeals(trx: Transaction<Database>, keys: readonly string[]) {
  const refs = keys.map(parseRecordKey).filter((ref) => ref !== null)
  const idsOf = (type: string) =>
    refs.filter((ref) => ref.entityType === type).map((ref) => ref.entityId)
  const { rows } = await sql<{ id: string }>`
    select deal_id as id from deal_product where id = any(${idsOf('deal_product')}::uuid[])
    union select deal_id from note where id = any(${idsOf('note')}::uuid[]) and deal_id is not null
    union select deal_id from file where id = any(${idsOf('file')}::uuid[]) and deal_id is not null
  `.execute(trx)
  return [...new Set([...idsOf('deal'), ...rows.map((row) => row.id)])]
}

/** Пропуск записи целиком: вне прав (NO_PERMISSION) или отказ (REFUSED с кодом). */
function wholeSkip(
  ref: { entityType: string; entityId: string },
  reason: 'NO_PERMISSION' | 'REFUSED',
  detail: string | null = null,
): PlannedItem {
  return {
    entityType: ref.entityType,
    entityId: ref.entityId,
    field: null,
    outcome: 'skipped',
    reason,
    detail,
    laterEdit: null,
    laterChangeId: null,
    mergedIntoId: null,
  }
}
