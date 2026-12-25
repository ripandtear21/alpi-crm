import type { Database } from '@alpi/db'
import { type Kysely, sql } from 'kysely'

// Только для тестов: взаимная блокировка на каждой попытке запроса — без второй транзакции и
// ожидания. Любая новая строка таблицы отвечает той же ошибкой базы, 40P01.

/** Выполняет `fn`, пока каждая запись события (webhook_event) кончается ошибкой 40P01. */
export const deadlockOnEvents = <T>(owner: Kysely<Database>, fn: () => Promise<T>) =>
  deadlockOn(owner, 'webhook_event', fn)

/** То же для новых строк таблицы `table`; `owner` — владелец таблиц. */
export async function deadlockOn<T>(
  owner: Kysely<Database>,
  table: keyof Database,
  fn: () => Promise<T>,
) {
  await sql`
    create function test_deadlock() returns trigger language plpgsql as $$
    begin
      raise exception 'deadlock detected' using errcode = '40P01';
    end $$
  `.execute(owner)
  try {
    await sql`
      create trigger test_deadlock before insert on ${sql.table(table)}
      for each row execute function test_deadlock()
    `.execute(owner)
    return await fn()
  } finally {
    await sql`drop function test_deadlock cascade`.execute(owner)
  }
}
