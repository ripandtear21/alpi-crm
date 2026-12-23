import type { Database } from '@alpi/db'
import { sql, type Transaction } from 'kysely'
import { sqlState } from '../roles/roles.ts'

// Предел времени запроса к базе (тикет crm-build/24): один медленный список или поиск не держит
// соединение пула бесконечно, и запросы остальных людей не ждут за ним.
//
// - Под пределом — чтение людей и ключей API: запросы SAFE_METHODS в транзакции проекта
//   (middleware/project-context.ts). Предел — у каждой команды SQL, statement_timeout PostgreSQL,
//   и только до конца этой транзакции: соединение возвращается в пул без него.
// - Не под пределом — всё, что нельзя обрывать на середине: запись (массовые действия, слияния,
//   откат), порции выгрузки CSV (свои транзакции, export/), фоновые задачи, загрузка из Pipedrive,
//   миграции — они не идут через транзакцию запроса или идут не чтением.
// - JIT у чтений выключен: база включает его по оценке цены, а у правил охвата (contacts/scope.ts)
//   она завышена в разы, и компиляция шла бы дольше самого запроса.
// - Памяти на набор связанных записей (hash_mem_multiplier) у чтений больше обычных 8 МБ: набор,
//   который в неё не помещается, база перебирает заново для каждой строки. 64 МБ — это больше
//   миллиона связей «задача — человек» (filters/compile.ts); занимает их только большой набор.
//   Та же память — у выгрузки CSV и у выбора массовой операции по фильтру (roomForSets).
// - Ответ — 503 QUERY_TIMEOUT: данные целы, запрос стоит сузить или повторить.

/** Сколько может идти одна команда SQL запроса на чтение, мс. Цель экранов — до 1 с. */
export const READ_QUERY_TIMEOUT_MS = 10_000

const HASH_MEM_MULTIPLIER = '16'

/** Память на наборы связанных записей фильтра — чтению без предела времени (CSV, выбор операции). */
export async function roomForSets(trx: Transaction<Database>): Promise<void> {
  await sql`select set_config('hash_mem_multiplier', ${HASH_MEM_MULTIPLIER}, true)`.execute(trx)
}

/** Настройки чтения транзакции `trx`: предел команды, без JIT и память на наборы. */
export async function limitReadQueries(
  trx: Transaction<Database>,
  timeoutMs: number,
): Promise<void> {
  await sql`select set_config('statement_timeout', ${String(timeoutMs)}, true),
    set_config('jit', 'off', true),
    set_config('hash_mem_multiplier', ${HASH_MEM_MULTIPLIER}, true)`.execute(trx)
}

/** SQLSTATE query_canceled: команду остановил предел времени (или администратор базы). */
const QUERY_CANCELED = '57014'

export const isQueryTimeout = (error: unknown): boolean => sqlState(error) === QUERY_CANCELED
