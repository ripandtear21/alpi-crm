import { type Kysely, type RawBuilder, sql } from 'kysely'
import pg from 'pg'
import type { Database } from './schema.ts'

/** Сколько ждать занятую таблицу и сколько — все занятые вместе, мс: за сбором стоит запуск CRM. */
const WAIT = { table: 5_000, total: 15_000 }
const LATER =
  'Данные на месте, но списки могут открываться дольше, пока PostgreSQL не соберёт её сам'

/**
 * Собирает статистику всех таблиц: по ней PostgreSQL выбирает план запроса (тикет crm-build/44).
 * Нужна сразу после загрузки и миграций: сам PostgreSQL соберёт её, только когда изменится 10 %
 * строк таблицы, а до этого сортировка сделок по контакту может идти вдвое дольше.
 *
 * `db` — служебная роль, владелец таблиц: на чужие таблицы у неё нет права MAINTAIN. Чтению и записи
 * сбор не мешает. Таблица, у которой он не вышел, остальных не останавливает и названа в `log`;
 * ошибкой он не заканчивается: данные к этому времени записаны.
 */
export async function analyzeDatabase(
  db: Kysely<Database>,
  log: (message: string) => void,
  wait: typeof WAIT = WAIT,
): Promise<void> {
  log('Собираю статистику базы…')
  const started = performance.now()
  let tables: Table[]
  try {
    tables = await listTables(db)
  } catch (error) {
    log(`Статистика базы не собрана: ${reasonOf(error)}. ${LATER}`)
    return
  }
  const skipped: string[] = []
  let left = wait.total
  for (const [i, { schema, name, allowed }] of tables.entries()) {
    const title = schema === 'public' ? name : `${schema}.${name}`
    if (!allowed) {
      skipped.push(`${title} (нет прав)`)
      continue
    }
    // Общее ожидание кончилось — свободные таблицы собираются дальше, занятые пропускаются сразу.
    const waitMs = Math.ceil(Math.max(10, Math.min(wait.table, left)))
    const { waited, error } = await analyzeTable(db, sql.id(schema, name), waitMs)
    left -= waited
    if (error === undefined) continue
    skipped.push(`${title} (${reasonOf(error)})`)
    if (!connectionLost(error)) continue
    const rest = tables.length - i - 1
    if (rest > 0) skipped.push(`соединение потеряно, ещё таблиц — ${rest}`)
    break
  }
  const spent = `за ${((performance.now() - started) / 1000).toFixed(1)} с`
  log(
    skipped.length === 0
      ? `Статистика базы собрана ${spent}`
      : `Статистика базы собрана не вся, ${spent}. Не собрана: ${skipped.join(', ')}. ${LATER}`,
  )
}

interface Table {
  schema: string
  name: string
  allowed: boolean
}

/** Таблицы базы, кроме служебных таблиц PostgreSQL и временных; большие — первыми. */
async function listTables(db: Kysely<Database>): Promise<Table[]> {
  const { rows } = await sql<Table>`
    select n.nspname as schema, c.relname as name,
      has_table_privilege(c.oid, 'MAINTAIN') as allowed
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where c.relkind in ('r', 'p') and c.relpersistence <> 't'
      and n.nspname <> 'information_schema' and n.nspname !~ '^pg_'
    order by pg_relation_size(c.oid) desc, n.nspname, c.relname
  `.execute(db)
  return rows
}

/** Собирает статистику таблицы; `waited` — сколько ждала, пока её отпустят, мс. */
async function analyzeTable(
  db: Kysely<Database>,
  table: RawBuilder<unknown>,
  waitMs: number,
): Promise<{ waited: number; error?: unknown }> {
  let waited = 0
  let first: unknown
  try {
    await db.transaction().execute(async (trx) => {
      try {
        await sql`set local lock_timeout = ${sql.lit(waitMs)}`.execute(trx)
        // Та же блокировка, что у ANALYZE. Отдельной командой — чтобы отличить ожидание от работы.
        // Автоочистке, которая держит таблицу, PostgreSQL через секунду велит уступить.
        const asked = performance.now()
        try {
          await sql`lock table ${table} in share update exclusive mode`.execute(trx)
        } finally {
          waited = performance.now() - asked
        }
        await sql`analyze ${table}`.execute(trx)
      } catch (error) {
        first = error
        throw error
      }
    })
    return { waited }
  } catch (error) {
    // Соединение оборвалось — откат тоже не проходит, и его ошибка заслонила бы причину.
    return { waited, error: first ?? error }
  }
}

/** Ошибка базы — только SQLSTATE: в её тексте бывают значения записи (персональные данные). */
function reasonOf(error: unknown): string {
  const code = (error as { code?: unknown } | null | undefined)?.code
  if (typeof code === 'string') return `ошибка базы ${code}`
  return error instanceof Error ? error.message : String(error)
}

/** База сама закрыла соединение (классы 08 и 57P) или ответа от неё нет. */
const connectionLost = (error: unknown) =>
  !(error instanceof pg.DatabaseError) || /^(08|57P)/.test(error.code ?? '')
