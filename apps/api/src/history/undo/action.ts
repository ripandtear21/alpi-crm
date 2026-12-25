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
import type { OperationDescription } from '../operation.ts'
import {
  HISTORY_UNDO_ACTION,
  mayUndo,
  operationAction,
  orderedRecords,
  parseRecordKey,
  type RecordRef,
  recordKey,
  skipWhole,
  subjectOf,
  type UndoSubject,
  undoContext,
} from './engine.ts'
import { emitOperationUndone } from './events.ts'
import { lockPortion } from './locks.ts'
import type { UndoContext, UndoRegistry } from './registry.ts'
import { reportedKeys, undoCounts, writeItems } from './report.ts'
import { type UndoneRows, undoneEdits } from './undone.ts'
import { executeUnit, refusalCode, unitsOf } from './units.ts'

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

/** Группы записей порции (units.ts). */
interface PortionUnits {
  /** Ключ записи → вся её группа: в ней бывают и записи других порций. */
  units: Map<string, RecordRef[]>
  /** Записи этих групп, которые уже в отчёте: группа выполняется целиком на первой из них. */
  done: Set<string>
  /** Строки истории этих записей, которые отмене не мешают (undone.ts). */
  undone: UndoneRows
}

/** Действие отката с обработчиками видов записей `registry`. */
export function undoBulkAction(registry: UndoRegistry): BulkAction {
  const portions = new WeakMap<BulkContext, Promise<PortionState>>()
  const portionUnits = new WeakMap<BulkContext, PortionUnits>()

  function stateOf(trx: Transaction<Database>, bulk: BulkContext): Promise<PortionState> {
    const state = portions.get(bulk) ?? portionState(trx, bulk)
    portions.set(bulk, state)
    return state
  }

  /**
   * Какие операции отменили позже — одним чтением их отчётов на порцию. Ошибка базы порцию не
   * останавливает: строки мешают отмене, как правка человека, и записи остаются как есть.
   */
  async function undoneIn(
    trx: Transaction<Database>,
    bulk: BulkContext,
    refs: readonly RecordRef[],
  ): Promise<UndoneRows> {
    const { ctx, operationIds } = await stateOf(trx, bulk)
    await sql`savepoint undo_undone`.execute(trx)
    try {
      const undone = await undoneEdits(trx, registry, ctx, operationIds, refs)
      await sql`release savepoint undo_undone`.execute(trx)
      return undone
    } catch (error) {
      if (isConcurrencyFailure(error)) throw error
      await sql`rollback to savepoint undo_undone`.execute(trx)
      await sql`release savepoint undo_undone`.execute(trx)
      console.error(`откат ${ctx.undoId}: операции, отменённые позже`, error)
      return new Set()
    }
  }

  async function portionState(trx: Transaction<Database>, bulk: BulkContext) {
    const undo = await undoOf(trx, bulk)
    const operationIds = await targetsOf(trx, undo.id)
    let subject: UndoSubject = { kind: 'api_key' }
    if (undo.undo_of_id) {
      subject = subjectOf(
        await trx
          .selectFrom('history_operation')
          .select(['kind', 'actor_id', operationAction.as('action')])
          .where('id', '=', undo.undo_of_id)
          .executeTakeFirstOrThrow(),
      )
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
      return (await orderedRecords(trx, registry, await targetsOf(trx, undo.id))).map(recordKey)
    },
    // Записи вне прав не отдаются каркасу: они идут в отчёт отката (apply).
    async inScope(trx, ids, bulk) {
      const refs = ids.map(parseRecordKey).filter((ref) => ref !== null)
      const undoId = undoIdOf(bulk.params)
      const units = await unitsOf(trx, registry, await targetsOf(trx, undoId), refs)
      const members = new Map([...units.values()].flat().map((ref) => [recordKey(ref), ref]))
      const done = await reportedKeys(trx, undoId, [...members.values()])
      await lockPortion(trx, undoId, [...members.values()])
      // Под блокировками: значения, с которыми сверяются отменённые операции, уже не изменятся.
      const undone = await undoneIn(trx, bulk, [...members.values()])
      portionUnits.set(bulk, { units, done, undone })
      return new Set(ids)
    },
    async apply(trx, key, bulk) {
      const ref = parseRecordKey(key)
      if (!ref) throw new BulkRecordError('INVALID_RECORD', `запись отката: ${key}`)
      const { ctx, operationIds, allowed } = await stateOf(trx, bulk)
      const { units, done, undone } = portionUnits.get(bulk) ?? {
        units: new Map(),
        done: new Set(),
        undone: new Set(),
      }
      if (done.has(key)) return
      if (!allowed) {
        await writeItems(trx, ctx.projectId, ctx.undoId, [skipWhole(ref, 'NO_PERMISSION')])
        return
      }
      const unit: RecordRef[] = units.get(key) ?? [ref]
      for (const member of unit) done.add(recordKey(member))
      // Ошибка базы вне точки сохранения группы (отказ чтения в planRecords) — тоже отказ записи в
      // отчёте, а не FAILED в журнале операции. Взаимная блокировка — не отказ: каркас откатывает
      // порцию, и очередь её повторяет (тикет crm-build/25).
      await sql`savepoint undo_apply`.execute(trx)
      try {
        await executeUnit(trx, registry, ctx, operationIds, unit, undone)
        await sql`release savepoint undo_apply`.execute(trx)
      } catch (error) {
        if (isConcurrencyFailure(error)) throw error
        await sql`rollback to savepoint undo_apply`.execute(trx)
        await sql`release savepoint undo_apply`.execute(trx)
        console.error(`откат ${ctx.undoId}: ${key}`, error)
        const detail = refusalCode(error)
        const items = unit.map((member) => skipWhole(member, 'REFUSED', { detail }))
        await writeItems(trx, ctx.projectId, ctx.undoId, items)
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
      // Запись группы, которую выполнила прошлая порция, уже в отчёте.
      const done = await reportedKeys(trx, undoId, refs)
      await writeItems(
        trx,
        job.projectId,
        undoId,
        refs.flatMap((ref) => (done.has(recordKey(ref)) ? [] : [skipWhole(ref, 'NO_PERMISSION')])),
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
