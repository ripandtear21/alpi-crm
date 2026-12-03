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
//   фоновый процесс API по настройкам очереди. Повтор ставится с паузой, но проход дольше паузы
//   выберет задачу снова. Выборка pg-boss уже засчитывает попытку (retry_count растёт при
//   выборке, plans.js fetchNextJob), поэтому такую задачу seed выполняет как обычный повтор —
//   попытка не пропадает без запуска обработчика (тикет crm-filters/26).
// - Повтор очередь не останавливает: свежие задачи в той же и следующих выборках seed выполняет
//   дальше. Повтор возвращается не больше одного раза за проход: если обработчик упал и на нём,
//   seed отдаёт задачу pg-boss проваленной только после прохода — до того она в состоянии active,
//   и выборка её не возвращает; следующие повторы — фоновому процессу API. Отдача привязана к
//   попытке выборки (id и retryCount): попытку, которую взял кто-то другой, seed не трогает.
//   Исключение — обслуживание pg-boss API на той же базе: если проход держит повтор дольше срока
//   задачи (expireInSeconds очереди, 5 мин), оно вернёт её в повтор, и seed может выбрать её снова.
// - Предохранитель (тикет crm-filters/26): проход ограничен по времени (DRAIN_LIMIT_MS) — если API
//   на той же базе ставит задачи без конца, seed падает с понятной ошибкой, а не висит.
// - Доставки (webhook-deliver), которые рассылка создала адресам проекта, остаются API: это
//   запросы наружу с повторами по часам.

/** Задач за одну выборку. */
const BATCH = 200

/** Предел прохода по времени, мс. На полном объёме seed задач тысячи, обработчики — запросы в базу. */
const DRAIN_LIMIT_MS = 30 * 60 * 1000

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
  const pass: Pass = { seen: new Set(), held: [], deadline: Date.now() + DRAIN_LIMIT_MS }
  try {
    // Рассылка и поиск дублей новых задач друг другу не ставят; повтор круга — на случай
    // задач, поставленных во время прохода (API на той же базе).
    for (;;) {
      const fanout = await drainQueue<FanoutMessage>(boss, pass, WEBHOOK_FANOUT_QUEUE, (job) =>
        fanoutEvent(db, job.data),
      )
      const scans = await drainQueue<DuplicateScanMessage>(
        boss,
        pass,
        DUPLICATE_SCAN_QUEUE,
        (job) => scanDuplicates(db, job.data),
      )
      result.done[WEBHOOK_FANOUT_QUEUE] += fanout.done
      result.done[DUPLICATE_SCAN_QUEUE] += scans.done
      result.failed += fanout.failed + scans.failed
      if (fanout.done + fanout.failed + scans.done + scans.failed === 0) return result
    }
  } finally {
    // И после упавшего прохода (срок, база): удержанные повторы — фоновому процессу API.
    try {
      await releaseHeld(boss, pass)
    } finally {
      await boss.stop({ graceful: false, timeout: 5_000 })
    }
  }
}

/** Повтор, обработчик которого упал и на нём: задача ждёт отдачи pg-boss после прохода. */
interface Held {
  name: string
  /** Попытка выборки: отдача не тронет задачу, если её попытку уже взял кто-то другой. */
  attempt: { id: string; retryCount: number }
  message: string
}

/** Состояние прохода: задачи, уже выбранные в нём, удержанные повторы и срок. */
interface Pass {
  seen: Set<string>
  held: Held[]
  deadline: number
}

/** Отдаёт удержанные повторы pg-boss проваленными: дальше их повторяет фоновый процесс API. */
async function releaseHeld(boss: PgBoss, pass: Pass): Promise<void> {
  for (const held of pass.held) {
    await boss.fail(held.name, held.attempt, { message: held.message })
  }
}

/** Выполняет задачи очереди `name`, пока она отдаёт задачи. */
async function drainQueue<T extends object>(
  boss: PgBoss,
  pass: Pass,
  name: string,
  handle: (job: Job<T>) => Promise<unknown>,
): Promise<{ done: number; failed: number }> {
  let done = 0
  let failed = 0
  for (;;) {
    if (Date.now() > pass.deadline) {
      throw new Error(
        `seed: фоновые задачи не закончились за ${DRAIN_LIMIT_MS / 60_000} мин (очередь ${name}, ` +
          `выбрано задач ${pass.seen.size}) — их ставят быстрее, чем seed успевает выполнять`,
      )
    }
    const jobs = await boss.fetch<T>(name, { batchSize: BATCH })
    if (jobs.length === 0) break
    const completed: string[] = []
    for (const job of jobs) {
      // Повтор задачи, уже выбранной в этом проходе: выборка засчитала попытку, seed её выполняет,
      // а свежие задачи за ним — дальше, очередь не останавливается.
      const repeat = pass.seen.has(job.id)
      pass.seen.add(job.id)
      try {
        await handle(job)
        completed.push(job.id)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        failed++
        // Упал и повтор — задача остаётся active до конца прохода, чтобы выборка не вернула её
        // в третий раз; первый провал отдаётся сразу, и API повторит задачу по паузе очереди.
        if (repeat) {
          pass.held.push({ name, attempt: { id: job.id, retryCount: job.retryCount }, message })
        } else {
          await boss.fail(name, job.id, { message })
        }
      }
    }
    if (completed.length > 0) await boss.complete(name, completed)
    done += completed.length
  }
  return { done, failed }
}
