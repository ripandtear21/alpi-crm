import { setTimeout } from 'node:timers/promises'
import type { Database } from '@alpi/db'
import { type Kysely, sql } from 'kysely'
import { isConcurrencyFailure } from '../bulk/registry.ts'
import { type Outcome, refuse } from '../contacts/http.ts'

// Повтор изменения, которому помешала одновременная транзакция (тикет crm-build/27): массовые
// действия с задачами (tasks/bulk.ts) и смена ответственного сделки (deals/deals.ts). Слияние
// отвечает отказом сразу (merge/store.ts, deadlockRefusal), порции массовых операций повторяет
// очередь (bulk/runner.ts).

/** Наибольшее число попыток вместе с первой. */
export const BUSY_ATTEMPTS = 5

/**
 * Сколько после первой помехи начинаются новые попытки, мс. Взаимную блокировку база замечает
 * через секунду ожидания (deadlock_timeout), поэтому попытка, начатая последней, кончается отказом
 * примерно через 3 с после первой помехи.
 */
const BUSY_RETRY_FOR_MS = 2000

/** Наименьшая пауза перед второй попыткой, мс; перед каждой следующей она длиннее. */
const BUSY_PAUSE_MS = 50

/** Пауза после неудачной попытки `attempt`: случайная, чтобы два повтора не шли в ногу. */
const pauseMs = (attempt: number) => attempt * BUSY_PAUSE_MS * (1 + Math.random())

/**
 * Изменение `change` в точке сохранения. Помешала одновременная транзакция (isConcurrencyFailure) —
 * попытка откатывается целиком, вместе с историей, событиями и уведомлениями, и после паузы идёт
 * заново. Пауза нужна тому, кто ждал наши записи: без неё следующая попытка успевает взять их
 * раньше, чем он проснётся, и сцепляется с ним снова. Попытки кончились — 503 RECORDS_BUSY, не
 * записано ничего.
 *
 * 503, а не 409: ответ 4xx сохраняется для повтора с тем же `Idempotency-Key`
 * (http/idempotency.ts), и клиент сутки получал бы прежний отказ.
 *
 * У точки сохранения своё имя: внутри `change` бывает inSavepoint (roles/roles.ts), её точка после
 * ошибки остаётся, и откат к одноимённой не отпустил бы записи, взятые до неё.
 *
 * `retryForMs` — предел начала новых попыток; другой — только в тестах.
 */
export async function retryBusy<T, Code extends string>(
  db: Kysely<Database>,
  change: () => Promise<Outcome<T, Code>>,
  retryForMs = BUSY_RETRY_FOR_MS,
): Promise<Outcome<T, Code | 'RECORDS_BUSY'>> {
  await sql`savepoint busy_retry`.execute(db)
  let retryUntil: number | undefined
  for (let attempt = 1; ; attempt++) {
    try {
      const outcome = await change()
      await sql`release savepoint busy_retry`.execute(db)
      return outcome
    } catch (error) {
      if (!isConcurrencyFailure(error)) throw error
      await sql`rollback to savepoint busy_retry`.execute(db)
      retryUntil ??= performance.now() + retryForMs
      const pause = pauseMs(attempt)
      if (attempt === BUSY_ATTEMPTS || performance.now() + pause > retryUntil) {
        console.warn(`API: записи заняты, попыток: ${attempt}`, error)
        return refuse(503, 'RECORDS_BUSY')
      }
      await setTimeout(pause)
    }
  }
}
