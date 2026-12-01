import type { Database } from '@alpi/db'
import type { Kysely } from 'kysely'
import { type Job, PgBoss } from 'pg-boss'
import { scanDuplicates } from '../duplicates/finder.ts'
import { DUPLICATE_SCAN_QUEUE, type DuplicateScanMessage } from '../duplicates/queue.ts'
import { fanoutEvent } from '../events/fanout.ts'
import { type FanoutMessage, WEBHOOK_FANOUT_QUEUE } from '../events/queue.ts'
import { PGBOSS_SCHEMA } from '../jobs/jobs.ts'

// Фоновые задачи, которые поставил сам pnpm seed (тикет crm-intake/10, доработка после красного
// e2e): приём регистраций и слияние ставят той же транзакцией рассылку события (webhook-fanout) и
// поиск дублей (duplicate-scan) — на данных seed их тысячи. Фоновый процесс API берёт задачу
// очереди по одной за опрос (pg-boss: batchSize 1, пауза опроса 2 с), поэтому живое событие,
// поставленное после запуска API (сделка создана → вебхук), ждало бы за всем хвостом seed
// десятки минут. Seed выполняет свои задачи сам, теми же обработчиками, что фоновый процесс
// (fanoutEvent, scanDuplicates), и API стартует с пустыми очередями.
//
// - Задачи берутся fetch pg-boss (FOR UPDATE SKIP LOCKED): API, запущенный на той же базе,
//   не получит задачу, которую выполняет seed, и наоборот. Задачи, поставленные API во время
//   seed, seed выполнит так же, как выполнил бы API.
// - Задача, обработчик которой упал, отдаётся pg-boss как проваленная (fail): её повторит
//   фоновый процесс API по настройкам очереди. Повтор ставится с паузой — повторная выборка
//   seed его не берёт, и цикл не зацикливается на одной задаче.
// - Доставки (webhook-deliver), которые рассылка создала адресам проекта, остаются API: это
//   запросы наружу с повторами по часам.

/** Задач за одну выборку. */
const BATCH = 200

export interface DrainResult {
  /** Выполненных задач по очередям. */
  done: Record<typeof WEBHOOK_FANOUT_QUEUE | typeof DUPLICATE_SCAN_QUEUE, number>
  /** Задач, чей обработчик упал: их повторит фоновый процесс API. */
  failed: number
}

/**
 * Выполняет ждущие задачи рассылки событий и поиска дублей обработчиками фонового процесса API.
 * Очередь событий должна быть подключена (attachEventQueue): рассылка ставит через неё доставки.
 */
export async function drainSeedJobs(
  connectionString: string,
  db: Kysely<Database>,
): Promise<DrainResult> {
  const boss = new PgBoss({
    connectionString,
    schema: PGBOSS_SCHEMA,
    application_name: 'alpi-seed-drain',
    max: 2,
    migrate: false,
    createSchema: false,
    schedule: false,
    supervise: false,
  })
  boss.on('error', (error) => {
    console.error('pg-boss (seed):', error)
  })
  await boss.start()
  const result: DrainResult = {
    done: { [WEBHOOK_FANOUT_QUEUE]: 0, [DUPLICATE_SCAN_QUEUE]: 0 },
    failed: 0,
  }
  try {
    // Рассылка и поиск дублей новых задач друг другу не ставят; повтор круга — на случай
    // задач, поставленных во время прохода (API на той же базе).
    for (;;) {
      const fanout = await drainQueue<FanoutMessage>(boss, WEBHOOK_FANOUT_QUEUE, (job) =>
        fanoutEvent(db, job.data),
      )
      const scans = await drainQueue<DuplicateScanMessage>(boss, DUPLICATE_SCAN_QUEUE, (job) =>
        scanDuplicates(db, job.data),
      )
      result.done[WEBHOOK_FANOUT_QUEUE] += fanout.done
      result.done[DUPLICATE_SCAN_QUEUE] += scans.done
      result.failed += fanout.failed + scans.failed
      if (fanout.done + fanout.failed + scans.done + scans.failed === 0) return result
    }
  } finally {
    await boss.stop({ graceful: false, timeout: 5_000 })
  }
}

async function drainQueue<T extends object>(
  boss: PgBoss,
  name: string,
  handle: (job: Job<T>) => Promise<unknown>,
): Promise<{ done: number; failed: number }> {
  let done = 0
  let failed = 0
  for (;;) {
    const jobs = await boss.fetch<T>(name, { batchSize: BATCH })
    if (jobs.length === 0) return { done, failed }
    const completed: string[] = []
    for (const job of jobs) {
      try {
        await handle(job)
        completed.push(job.id)
      } catch (error) {
        await boss.fail(name, job.id, {
          message: error instanceof Error ? error.message : String(error),
        })
        failed++
      }
    }
    if (completed.length > 0) await boss.complete(name, completed)
    done += completed.length
  }
}
