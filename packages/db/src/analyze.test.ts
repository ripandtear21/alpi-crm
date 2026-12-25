import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { analyzeDatabase } from './analyze.ts'
import { createDb, type Database } from './index.ts'
import { createMigrator } from './migrate.ts'
import { startTestDatabase, type TestDatabase } from './testing/index.ts'

// Статистика базы после миграций (тикет crm-build/44): настоящая команда сервера cli/migrate.ts.
// Тесты идут по порядку и продолжают состояние одной базы.

const CLI = fileURLToPath(new URL('./cli/migrate.ts', import.meta.url))

let testDb: TestDatabase
let owner: Kysely<Database>

beforeAll(async () => {
  testDb = await startTestDatabase()
  owner = createDb(testDb.connectionString)
})

afterAll(async () => {
  await owner?.destroy()
  await testDb?.stop()
})

/** Команда миграций, как в docker-compose: служебная роль и роль входа API. */
function migrate(): Promise<{ code: number; output: string }> {
  const app = new URL(testDb.connectionString)
  app.username = 'alpi_api'
  app.password = 'vygadanyi-parol'
  const env = {
    ...process.env,
    MIGRATION_DATABASE_URL: testDb.connectionString,
    DATABASE_URL: app.href,
  }
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI], { env }, (error, stdout, stderr) => {
      resolve({ code: error ? Number(error.code) : 0, output: `${stdout}${stderr}` })
    })
  })
}

/** Откатывает последнюю миграцию: для следующей команды она новая. */
async function rollBackLast() {
  const { error, results } = await createMigrator(owner).migrateDown()
  expect(error).toBeUndefined()
  expect(results).toHaveLength(1)
}

/** Строк в таблице проектов по статистике и когда её собрали командой, а не автоочисткой. */
async function projectStatistics() {
  const { rows } = await sql<{ tuples: number; collected: string | null }>`
    select c.reltuples::int as tuples, s.last_analyze::text as collected
    from pg_class c join pg_stat_user_tables s on s.relid = c.oid
    where c.oid = 'public.project'::regclass
  `.execute(owner)
  return rows[0]
}

/** Функция индекса таблицы broken: ANALYZE считает выражение индекса и падает вместе с ней. */
const brokenKey = (body: string) =>
  sql`create or replace function broken_key(int) returns int immutable language plpgsql
    as ${sql.lit(`begin ${body}; end`)}`.execute(owner)

describe('статистика базы после миграций', () => {
  it('применились миграции — статистика свежая', async () => {
    expect((await migrate()).code).toBe(0)
    await owner
      .insertInto('project')
      .values(['a', 'b', 'c'].map((code) => ({ code, name: code })))
      .execute()
    await rollBackLast()
    const run = await migrate()
    expect(run.code, run.output).toBe(0)
    expect(run.output).toContain('Статистика базы собрана за ')
    expect(await projectStatistics()).toEqual({ tuples: 3, collected: expect.any(String) })
  })

  it('новых миграций нет — статистика не собирается', async () => {
    const before = await projectStatistics()
    const run = await migrate()
    expect(run.code, run.output).toBe(0)
    expect(run.output).toContain('Новых миграций нет')
    expect(run.output).not.toContain('Статистика базы')
    expect(await projectStatistics()).toEqual(before)
  })

  it('сбор не удался — миграции применены, роль готова, код 0, причина в выводе', async () => {
    await brokenKey('return $1')
    await sql`create table broken as select 1 as v`.execute(owner)
    await sql`create index on broken (broken_key(v))`.execute(owner)
    await brokenKey("raise exception 'вигадана помилка'")
    await rollBackLast()
    const run = await migrate()
    await sql`drop table broken`.execute(owner)
    expect(run.output).toContain('Success: ')
    expect(run.output).toContain('Роль приложения «alpi_api» готова')
    expect(run.output).toContain('Статистика базы не собрана: вигадана помилка')
    expect(run.code).toBe(0)
  })

  it('таблица занята — сбор не ждёт без конца, предел ожидания на соединении не остаётся', async () => {
    const db = createDb(testDb.connectionString)
    const lines: string[] = []
    try {
      await owner.transaction().execute(async (trx) => {
        await sql`lock table project in share update exclusive mode`.execute(trx)
        await analyzeDatabase(db, (message) => lines.push(message))
      })
      expect(lines).toEqual([expect.stringMatching(/^Статистика базы не собрана: .*lock timeout/)])
      // Соединение у `db` одно: запросы шли по очереди.
      const { rows } = await sql<{ lock_timeout: string }>`show lock_timeout`.execute(db)
      expect(rows).toEqual([{ lock_timeout: '0' }])
    } finally {
      await db.destroy()
    }
  })
})
