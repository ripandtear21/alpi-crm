import { type Database, withProject } from '@alpi/db'
import { type Kysely, sql, type Transaction } from 'kysely'
import { bulkOperationId, closeOperation, describeOperation } from '../history/operation.ts'
import { loadMemberAccess, type MemberAccess } from '../roles/access.ts'
import { PROJECT_TEAMS, resolveViewer } from '../roles/scope.ts'
import { notifyMovedTasks } from '../tasks/deal-transfer.ts'
import {
  type BulkAction,
  type BulkActionRegistry,
  type BulkContext,
  type BulkJobInfo,
  BulkRecordError,
  BulkSelectionError,
  bulkAllowed,
  isConcurrencyFailure,
} from './registry.ts'

// Выполнение массовой операции (тикет crm-deals/04). Вызывает обработчик очереди pg-boss
// (apps/api/src/jobs/jobs.ts); каждая порция — своя транзакция проекта (withProject), поэтому
// прогресс виден по мере работы, а повтор задачи после сбоя продолжает с первой
// необработанной записи: изменения порции и её прогресс фиксируются вместе.
//
// Операция истории (тикет crm-history/01): каждая порция кладёт описание операции `bulk` с одним
// id на всю массовую операцию; строки истории и созданное в порции получают этот id (триггеры
// migrations/0031). Конец операции ставится вместе с концом массовой операции (`done`, `failed`).
//
// Откат операций (тикет crm-history/03, history/undo/action.ts) — тоже массовое действие: оно
// описывает себя операцией `undo` (`operation`), отклонённые по правам записи пишет в свой отчёт
// (`denied`) и после последней порции пишет итог в журнал (`finish`).
//
// Взаимная блокировка и ошибка сериализации на записи (тикет crm-build/25) — не отказ записи: порция
// откатывается целиком, и её повторяет очередь (jobs/jobs.ts, BULK_RETRY_LIMIT). Изменения, история,
// события и прогресс порции — одна транзакция, поэтому дважды запись не обрабатывается.
//
// С передачей сделок переходят их открытые задачи (тикет crm-pipedrive-look/85). Уведомление о
// них — одно на операцию, вместе с её концом (`done`, `failed`): порций может быть много.

/** Сообщение очереди: какая операция какого проекта. */
export interface BulkJobMessage {
  projectId: string
  bulkJobId: string
}

/** Записей в порции. */
export const BULK_BATCH_SIZE = 100

/** Наибольшая длина текста ошибки в журнале (столбец bulk_job_error.message). */
const MAX_MESSAGE = 500
/** Пределы столбцов bulk_job_error (migrations/0007_jobs_bulk.ts). */
const MAX_RECORD_ID = 100
const ERROR_CODE = /^[A-Z][A-Z0-9_]{0,59}$/

/**
 * Почему операция остановилась целиком (`bulk_job.failure`): коды для клиента.
 * - ACTION_NOT_REGISTERED — действия больше нет в реестре;
 * - PERMISSION_DENIED — фильтр нечем развернуть: у инициатора нет прав на действие;
 * - INITIATOR_BANNED — учётную запись инициатора заблокировал владелец системы;
 * - PROCESSING_FAILED — задача упала после всех повторов pg-boss (в том числе процесс убит, и
 *   срок задачи истёк): её отметку ставит обработчик очереди мёртвых задач (jobs/jobs.ts);
 * - RECORDS_BUSY — то же, но последней попытке помешала одновременная транзакция: записи меняет
 *   кто-то ещё, и запустить действие можно снова (тикет crm-build/25);
 * - FILTER_UNAVAILABLE — фильтр не разворачивается правами инициатора на момент старта: поле
 *   условия с запуска ушло в архив или стало скрытым (BulkSelectionError из `select`).
 */
export type BulkJobFailure =
  | 'ACTION_NOT_REGISTERED'
  | 'PERMISSION_DENIED'
  | 'INITIATOR_BANNED'
  | 'PROCESSING_FAILED'
  | 'RECORDS_BUSY'
  | 'FILTER_UNAVAILABLE'

export interface RunOptions {
  batchSize?: number
  /** Сигнал остановки обработчика: проверяется между порциями. */
  signal?: AbortSignal
}

/**
 * Выполняет операцию до конца. Закончилась (`done`) или остановлена целиком (`failed`) —
 * повторный вызов ничего не делает. Ошибка базы или действия вне записи (например, в
 * `inScope`), а на записи — взаимная блокировка или ошибка сериализации пробрасывается: порция
 * откатывается, и повтор задачи начнёт её заново.
 */
export async function runBulkJob(
  db: Kysely<Database>,
  actions: BulkActionRegistry,
  message: BulkJobMessage,
  options: RunOptions = {},
): Promise<void> {
  const batchSize = options.batchSize ?? BULK_BATCH_SIZE
  const action = await withProject(db, message.projectId, (trx) =>
    prepare(trx, actions, message.bulkJobId),
  )
  if (!action) return
  while (
    await withProject(db, message.projectId, (trx) =>
      runPortion(trx, action, message.bulkJobId, batchSize),
    )
  ) {
    if (options.signal?.aborted) {
      throw new Error('обработчик остановлен: операция продолжится с той же записи при повторе')
    }
  }
}

/**
 * Останавливает операцию целиком; законченную (`done`, `failed`) не трогает. Операция истории,
 * если порции успели что-то записать, закрывается: откатить можно то, что успели сделать.
 *
 * Остановленный откат (тикет crm-history/03, `history.undo`) снимает свою пометку `undone_by` с
 * откатываемых операций: их можно откатить снова и доделать. Что первый откат успел вернуть,
 * повторный увидит как более позднюю правку другой операции и не тронет (решено без владельца —
 * подтвердить). Пометка снимается под блокировкой строк операций: одновременный новый запуск
 * отката ждёт и видит уже снятую.
 */
export async function failBulkJob(
  trx: Transaction<Database>,
  bulkJobId: string,
  failure: BulkJobFailure,
): Promise<void> {
  const stopped = await trx
    .updateTable('bulk_job')
    .set({ status: 'failed', failure, finished_at: sql`now()` })
    .where('id', '=', bulkJobId)
    .where('status', 'in', ['queued', 'running'])
    .returning('id')
    .executeTakeFirst()
  await closeOperation(trx, { bulkJobId })
  if (stopped) {
    await notifyMovedTasks(trx, bulkJobId)
    await trx
      .updateTable('history_operation')
      .set({ undone_by: null })
      .where('undone_by', 'in', (eb) =>
        eb
          .selectFrom('history_operation as undo')
          .select('undo.id')
          .where('undo.bulk_job_id', '=', bulkJobId)
          .where('undo.kind', '=', 'undo'),
      )
      .execute()
  }
}

/** Разворачивает выбор в список записей при первом запуске; null — делать нечего. */
async function prepare(
  trx: Transaction<Database>,
  actions: BulkActionRegistry,
  bulkJobId: string,
): Promise<BulkAction | null> {
  const job = await trx
    .selectFrom('bulk_job')
    .select(['id', 'project_id', 'initiator_id', 'action', 'selection', 'params'])
    .select(['record_ids', 'status'])
    .where('id', '=', bulkJobId)
    .forUpdate()
    .executeTakeFirst()
  if (!job || job.status === 'done' || job.status === 'failed') return null
  const action = actions.get(job.action)
  if (!action) {
    await failBulkJob(trx, job.id, 'ACTION_NOT_REGISTERED')
    return null
  }
  if (await isBanned(trx, job.initiator_id)) {
    await failBulkJob(trx, job.id, 'INITIATOR_BANNED')
    return null
  }
  if (job.record_ids !== null) return action

  let ids: string[]
  const selection = job.selection
  if (Array.isArray(selection.ids)) {
    ids = selection.ids.map(String)
  } else {
    // Фильтр разворачивается правами инициатора на момент старта.
    const access = await loadMemberAccess(trx, job.initiator_id)
    if (!access || !allowed(access, action)) {
      await failBulkJob(trx, job.id, 'PERMISSION_DENIED')
      return null
    }
    const ctx = await context(trx, job, access)
    try {
      ids = await action.select(trx, (selection.filter ?? {}) as Record<string, unknown>, ctx)
    } catch (error) {
      // Отказ выбора по правам и каталогу инициатора бросается до запроса выборки: транзакция
      // цела, отметка «failed» в ней записывается. Прочие ошибки — повтор задачи.
      if (!(error instanceof BulkSelectionError)) throw error
      await failBulkJob(trx, job.id, 'FILTER_UNAVAILABLE')
      return null
    }
  }
  ids = [...new Set(ids)]
  await trx
    .updateTable('bulk_job')
    .set({
      record_ids: ids,
      total: ids.length,
      status: 'running',
      started_at: sql`now()`,
      ...(ids.length === 0 ? { status: 'done', finished_at: sql`now()` } : {}),
    })
    .where('id', '=', job.id)
    .execute()
  return ids.length === 0 ? null : action
}

/** Одна порция; true — записи ещё остались. */
async function runPortion(
  trx: Transaction<Database>,
  action: BulkAction,
  bulkJobId: string,
  batchSize: number,
): Promise<boolean> {
  const job = await trx
    .selectFrom('bulk_job')
    .select([
      'id',
      'project_id',
      'initiator_id',
      'params',
      'status',
      'processed',
      'total',
      // Массивы PostgreSQL нумеруются с 1, срез [a:b] включает обе границы.
      sql<string[] | null>`record_ids[processed + 1 : processed + ${batchSize}]`.as('portion'),
    ])
    .where('id', '=', bulkJobId)
    .forUpdate()
    .executeTakeFirst()
  if (job?.status !== 'running') return false
  // Заблокированный пользователь не действует нигде: операция останавливается целиком.
  if (await isBanned(trx, job.initiator_id)) {
    await failBulkJob(trx, job.id, 'INITIATOR_BANNED')
    return false
  }
  const info: BulkJobInfo = {
    bulkJobId: job.id,
    projectId: job.project_id,
    initiatorId: job.initiator_id,
    params: job.params,
  }
  // Откат (тикет crm-history/03) описывает себя операцией `undo`, остальные — `bulk`.
  await describeOperation(
    trx,
    action.operation
      ? await action.operation(trx, info)
      : {
          kind: 'bulk',
          id: await bulkOperationId(trx, job.id),
          bulkJobId: job.id,
          actorId: job.initiator_id,
        },
  )
  const portion = job.portion ?? []
  const errors: { position: number; record_id: string; code: string; message: string | null }[] = []
  const fail = (index: number, code: string, message: string | null = null) => {
    // Код и id приходят и от действия: приводим к пределам столбцов, иначе вставка журнала
    // падала бы и роняла порцию на каждом повторе. Неподходящий код — FAILED, сам он — в тексте.
    const valid = ERROR_CODE.test(code)
    const text = valid ? message : [code, message].filter(Boolean).join(': ')
    errors.push({
      position: job.processed + index,
      record_id: (portion[index] ?? '').slice(0, MAX_RECORD_ID),
      code: valid ? code : 'FAILED',
      message: text ? text.slice(0, MAX_MESSAGE) : null,
    })
  }

  // Права — по текущей роли инициатора: роль могли сменить или участие отключить.
  const access = await loadMemberAccess(trx, job.initiator_id)
  // Отклонённые записи действие с `denied` записывает само (откат — в свой отчёт).
  if (!access || !allowed(access, action)) {
    if (action.denied) await action.denied(trx, portion, 'PERMISSION_DENIED', info)
    else {
      portion.forEach((_, i) => {
        fail(i, 'PERMISSION_DENIED')
      })
    }
  } else {
    const ctx = await context(trx, job, access)
    const inScope = await action.inScope(trx, portion, ctx)
    const outOfScope: string[] = []
    for (const [i, id] of portion.entries()) {
      if (!inScope.has(id)) {
        if (action.denied) outOfScope.push(id)
        else fail(i, 'OUT_OF_SCOPE')
        continue
      }
      // Точка сохранения на запись: ошибка откатывает только её изменения.
      await sql`savepoint bulk_record`.execute(trx)
      try {
        await action.apply(trx, id, ctx)
      } catch (error) {
        if (isConcurrencyFailure(error)) {
          console.error(`массовая операция ${job.id}: запись ${id}, порция откатывается`, error)
          throw error
        }
        await sql`rollback to savepoint bulk_record`.execute(trx)
        if (error instanceof BulkRecordError) {
          fail(i, error.code, error.message === error.code ? null : error.message)
        } else {
          // Текст чужой ошибки (базы, библиотеки) пользователю не показываем: он в журнале сервера.
          console.error(`массовая операция ${job.id}: запись ${id}`, error)
          fail(i, 'FAILED')
        }
      }
      await sql`release savepoint bulk_record`.execute(trx)
    }
    if (outOfScope.length > 0) await action.denied?.(trx, outOfScope, 'OUT_OF_SCOPE', info)
  }

  if (errors.length > 0) {
    await trx
      .insertInto('bulk_job_error')
      .values(errors.map((e) => ({ ...e, project_id: job.project_id, bulk_job_id: job.id })))
      .execute()
  }
  const processed = job.processed + portion.length
  const finished = portion.length === 0 || processed >= (job.total ?? 0)
  await trx
    .updateTable('bulk_job')
    .set((eb) => ({
      processed,
      failed: eb('failed', '+', errors.length),
      ...(finished ? { status: 'done' as const, finished_at: sql`now()` } : {}),
    }))
    .where('id', '=', job.id)
    .execute()
  if (finished) {
    await action.finish?.(trx, info)
    await notifyMovedTasks(trx, job.id)
    await closeOperation(trx, { bulkJobId: job.id })
  }
  return !finished
}

async function isBanned(trx: Transaction<Database>, userId: string): Promise<boolean> {
  const user = await trx
    .selectFrom('user')
    .select('banned')
    .where('id', '=', userId)
    .executeTakeFirst()
  return user?.banned ?? true
}

function allowed(access: MemberAccess, action: BulkAction): boolean {
  return bulkAllowed(access.permissions, action)
}

async function context(
  trx: Transaction<Database>,
  job: {
    id: string
    project_id: string
    initiator_id: string
    params: Record<string, unknown>
  },
  access: MemberAccess,
): Promise<BulkContext> {
  return {
    bulkJobId: job.id,
    projectId: job.project_id,
    initiatorId: job.initiator_id,
    access,
    viewer: await resolveViewer(trx, job.initiator_id, PROJECT_TEAMS),
    params: job.params,
  }
}
