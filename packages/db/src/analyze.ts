import { type Kysely, sql } from 'kysely'
import type { Database } from './schema.ts'

/**
 * Собирает статистику всех таблиц: по ней PostgreSQL выбирает план запроса (тикет crm-build/44).
 * Нужна сразу после загрузки и миграций: сам PostgreSQL соберёт её, только когда изменится 10 %
 * строк таблицы, а до этого сортировка сделок по контакту может идти вдвое дольше.
 *
 * `db` — служебная роль: ANALYZE доступен владельцу таблиц, чужие таблицы он молча пропускает.
 * Чтению и записи он не мешает. Не вышло — только строка в `log`: данные к этому времени записаны.
 */
export async function analyzeDatabase(
  db: Kysely<Database>,
  log: (message: string) => void,
): Promise<void> {
  const started = performance.now()
  try {
    await db.connection().execute(async (conn) => {
      // Таблицу держит автоочистка — PostgreSQL прервёт её через секунду (deadlock_timeout) и
      // уступит место. Держит что-то другое — не ждать без конца: за сбором стоит запуск CRM.
      await sql`set lock_timeout = '5s'`.execute(conn)
      try {
        await sql`analyze`.execute(conn)
      } finally {
        await sql`reset lock_timeout`.execute(conn)
      }
    })
    log(`Статистика базы собрана за ${((performance.now() - started) / 1000).toFixed(1)} с`)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    log(
      `Статистика базы не собрана: ${reason}. Данные на месте, но списки могут открываться дольше, пока PostgreSQL не соберёт её сам`,
    )
  }
}
