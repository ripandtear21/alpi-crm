import type { Database } from '@alpi/db'
import { sql, type Transaction } from 'kysely'

// Предел времени запроса к базе (тикет crm-build/24): один медленный список или поиск не держит
// соединение пула бесконечно, и запросы остальных людей не ждут за ним.
//
// - Под пределом — чтение людей и ключей API: запросы GET и HEAD в транзакции проекта
//   (middleware/project-context.ts). Предел — у каждой команды SQL, statement_timeout PostgreSQL,
//   и только до конца этой транзакции: соединение возвращается в пул без него.
// - Не под пределом — всё, что нельзя обрывать на середине: запись (массовые действия, слияния,
//   откат), порции выгрузки CSV (свои транзакции, export/), фоновые задачи, загрузка из Pipedrive,
//   миграции — они не идут через транзакцию запроса или идут не чтением.
// - JIT у чтений выключен: база включает его по оценке цены, а у правил охвата (contacts/scope.ts)
//   она завышена в разы, и компиляция шла бы дольше самого запроса.
// - Ответ — 503 QUERY_TIMEOUT: данные целы, запрос стоит сузить или повторить.

/** Сколько может идти одна команда SQL запроса на чтение, мс. Цель экранов — до 1 с. */
export const READ_QUERY_TIMEOUT_MS = 10_000

const READ_METHODS = new Set(['GET', 'HEAD'])

/** Настройки чтения транзакции `trx`: предел команды и без JIT; у записи — ничего. */
export async function limitReadQueries(
  trx: Transaction<Database>,
  method: string,
  timeoutMs: number,
): Promise<void> {
  if (!READ_METHODS.has(method)) return
  await sql`select set_config('statement_timeout', ${String(timeoutMs)}, true),
    set_config('jit', 'off', true)`.execute(trx)
}

/** SQLSTATE query_canceled: команду остановил предел времени (или администратор базы). */
const QUERY_CANCELED = '57014'

export const isQueryTimeout = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && 'code' in error && error.code === QUERY_CANCELED
