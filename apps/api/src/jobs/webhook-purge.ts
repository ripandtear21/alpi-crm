import { type Database, withProject } from '@alpi/db'
import { WEBHOOK_RETENTION_DAYS } from '@alpi/shared'
import type { Kysely } from 'kysely'

// Ночная очистка журнала доставки (тикет crm-api/06): события старше 30 дней удаляются, их
// доставки и попытки уходят вместе с ними (внешние ключи on delete cascade, миграция 0024).
// Проекты — по одному, каждый в своём withProject (row-level security показывает только его
// строки). Сбой одного проекта не останавливает остальные; после обхода он пробрасывается, и
// задача повторится.
//
// Порядок блокировок (тикет crm-build/43) — как у всех, кто меняет доставки (recordAttempt в
// events/deliver.ts, lockEndpoint в webhook-endpoints/routes.ts): сначала адреса, потом доставки.
// Удаление события берёт событие, а за ним каскадом доставки. Доставщик, записывая неудачу, меняет
// доставку дважды, и второй раз внешний ключ берёт её событие: доставка, потом событие. Без адресов
// впереди это взаимная блокировка (40P01), и очистка или запись попытки обрывалась.

const DAY_MS = 24 * 60 * 60 * 1000

/**
 * Событий в одной транзакции: адреса проекта заняты до её конца, и запись попыток ждёт. Долгое
 * ожидание исчерпало бы срок задачи доставки, и событие ушло бы второй раз.
 */
const PURGE_BATCH = 1000

/** Удаляет до `limit` событий проекта старше `cutoff`; возвращает их число. */
async function purgeBatch(trx: Kysely<Database>, cutoff: Date, limit: number): Promise<number> {
  await trx
    .selectFrom('webhook_endpoint')
    .select('id')
    .orderBy('id')
    // Не FOR UPDATE: рассылка (fanout.ts) вставляет доставки новых событий, не дожидаясь очистки.
    .forNoKeyUpdate()
    .execute()
  const result = await trx
    .deleteFrom('webhook_event')
    .where('id', 'in', (eb) =>
      eb
        .selectFrom('webhook_event')
        .select('id')
        .where('created_at', '<', cutoff)
        .orderBy('created_at')
        .limit(limit),
    )
    .executeTakeFirst()
  return Number(result.numDeletedRows)
}

/**
 * Удаляет события старше 30 дней от `now` во всех проектах; возвращает их число. `batch` — другой
 * только в тестах.
 */
export async function purgeWebhookLog(
  db: Kysely<Database>,
  now: Date = new Date(),
  batch = PURGE_BATCH,
): Promise<number> {
  const cutoff = new Date(now.getTime() - WEBHOOK_RETENTION_DAYS * DAY_MS)
  const projects = await db.selectFrom('project').select('id').orderBy('id').execute()
  const failures: unknown[] = []
  let deleted = 0
  for (const { id } of projects) {
    try {
      let count: number
      do {
        count = await withProject(db, id, (trx) => purgeBatch(trx, cutoff, batch))
        deleted += count
      } while (count === batch)
    } catch (error) {
      console.error(`журнал доставки событий проекта ${id} не очищен`, error)
      failures.push(error)
    }
  }
  if (failures.length > 0) {
    throw new AggregateError(failures, `журнал доставки не очищен в ${failures.length} проектах`)
  }
  return deleted
}
