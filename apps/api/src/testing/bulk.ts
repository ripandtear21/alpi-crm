import type { Database } from '@alpi/db'
import type { Transaction } from 'kysely'
import { createApp } from '../app.ts'
import type { BulkAction, BulkActionRegistry } from '../bulk/registry.ts'
import type { BulkJobDetails, BulkJobSummary } from '../bulk/routes.ts'
import { type BulkJobMessage, type RunOptions, runBulkJob } from '../bulk/runner.ts'
import { UNDO_REGISTRY } from '../history/bulk-undo/registry.ts'
import type { UndoProgress, UndoStartedResponse } from '../history/routes.ts'
import { HISTORY_UNDO_ACTION, undoBulkAction } from '../history/undo/action.ts'
import type { ApiHarness, RequestOptions, SignedInUser } from './api-harness.ts'

// Только для тестов: массовые операции от запуска маршрутом до конца. Очереди нет — задачу операции
// выполняет тот же исполнитель (bulk/runner.ts), сразу и столько раз, сколько попросит тест.

/** Операции с действиями `registry` и их отмена поверх приложения стенда `h`. */
export function bulkOperations(
  h: ApiHarness,
  registry: Iterable<readonly [string, BulkAction]>,
  project: string,
) {
  const messages = new Map<string, BulkJobMessage>()
  const actions: BulkActionRegistry = new Map([
    ...registry,
    [HISTORY_UNDO_ACTION, undoBulkAction(UNDO_REGISTRY)],
  ])
  const enqueue = async (_trx: Transaction<Database>, message: BulkJobMessage) => {
    messages.set(message.bulkJobId, message)
  }
  const app = createApp({ auth: h.auth, db: h.appDb, bulk: { actions, enqueue } })

  async function json<T>(answer: Response | Promise<Response>, status: number): Promise<T> {
    const res = await answer
    const text = await res.text()
    if (res.status !== status) throw new Error(`ответ ${res.status}, а не ${status}: ${text}`)
    return JSON.parse(text) as T
  }

  /** Запрос запуска. */
  const launch = (
    who: Pick<SignedInUser, 'call'>,
    action: string,
    ids: readonly string[],
    params: Record<string, unknown> = {},
    options: RequestOptions = {},
  ) =>
    who.call(app, 'POST', '/v1/bulk-jobs', {
      project,
      body: { action, selection: { ids }, params },
      ...options,
    })

  /** Прогон задачи операции; `registry` — другой набор действий (сбой посередине). */
  const run = (jobId: string, options: RunOptions = {}, registry = actions) =>
    runBulkJob(h.appDb, registry, messages.get(jobId) as BulkJobMessage, options)

  const details = (who: SignedInUser, jobId: string) =>
    json<BulkJobDetails>(who.call(app, 'GET', `/v1/bulk-jobs/${jobId}`, { project }), 200)

  /** Операция от имени `who`, выполненная до конца; её итог с журналом ошибок. */
  async function bulk(
    who: SignedInUser,
    action: string,
    ids: readonly string[],
    params?: Record<string, unknown>,
  ): Promise<BulkJobDetails> {
    const { id } = await json<BulkJobSummary>(launch(who, action, ids, params), 202)
    await run(id, { batchSize: 2 })
    return details(who, id)
  }

  const operationOf = async (jobId: string) =>
    (
      await h.owner
        .selectFrom('history_operation')
        .select('id')
        .where('bulk_job_id', '=', jobId)
        .executeTakeFirstOrThrow()
    ).id

  /** Отмена операции задачи `jobId` от имени `who`, выполненная до конца; её отчёт. */
  async function undo(who: SignedInUser, jobId: string): Promise<UndoProgress> {
    const path = `/v1/history/operations/${await operationOf(jobId)}/undo`
    const started = await json<UndoStartedResponse>(who.call(app, 'POST', path, { project }), 202)
    await run(started.bulkJobId, { batchSize: 2 })
    return json<UndoProgress>(
      who.call(app, 'GET', `/v1/history/undos/${started.undoId}?limit=200`, { project }),
      200,
    )
  }

  return { app, actions, launch, run, details, bulk, operationOf, undo }
}
