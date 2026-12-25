import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { type Kysely, sql } from 'kysely'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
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
function migrate(user = 'alpi_api'): Promise<{ code: number; output: string }> {
  const app = new URL(testDb.connectionString)
  app.username = user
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
    expect(run.output).not.toContain('Собираю статистику')
    expect(await projectStatistics()).toEqual(before)
  })

  it('таблица с ошибкой — остальное собрано, код 0, в выводе её имя и код ошибки без текста', async () => {
    await brokenKey('return $1')
    await sql`create table broken as select 1 as v`.execute(owner)
    await sql`create index on broken (broken_key(v))`.execute(owner)
    await brokenKey("raise exception 'вигадана помилка'")
    await rollBackLast()
    const run = await migrate()
    await sql`drop table broken`.execute(owner)
    expect(run.output).toContain('Success: ')
    expect(run.output).toMatch(
      /Статистика базы собрана не вся, за [\d.]+ с\. Не собрана: broken \(ошибка базы P0001\)\. /,
    )
    expect(run.output).not.toContain('вигадана помилка')
    expect(run.output).toContain('Роль приложения «alpi_api» готова')
    expect(run.code).toBe(0)
  })

  it('роль входа не создалась — статистика уже собрана, ошибка видна', async () => {
    await rollBackLast()
    const run = await migrate('postgres')
    expect(run.output).toContain('Статистика базы собрана за ')
    expect(run.output).toContain('совпадает со служебной ролью')
    expect(run.code).not.toBe(0)
  })
})

describe('занятые таблицы и потеря соединения', () => {
  /** Пустые таблицы: сбор доходит до них последними, большие идут раньше. */
  const EMPTY = Array.from({ length: 12 }, (_, i) => `zz_empty_${String(i).padStart(2, '0')}`)
  let db: Kysely<Database>
  let lines: string[]
  const log = (message: string) => lines.push(message)

  beforeAll(async () => {
    for (const name of EMPTY) await sql`create table ${sql.table(name)} (v int)`.execute(owner)
  })

  beforeEach(() => {
    db = createDb(testDb.connectionString)
    lines = []
  })

  afterEach(async () => {
    await db?.destroy()
  })

  /** Пока идёт `work`, таблицы `names` держит другая транзакция. */
  const holding = (names: string[], work: () => Promise<void>) =>
    owner.transaction().execute(async (trx) => {
      for (const name of names) {
        await sql`lock table ${sql.table(name)} in share update exclusive mode`.execute(trx)
      }
      await work()
    })

  /** Таблицы, статистику которых собирали командой после `since`. */
  async function collectedSince(since: Date): Promise<string[]> {
    const { rows } = await sql<{ name: string }>`
      select relname as name from pg_stat_user_tables where last_analyze > ${since} order by 1
    `.execute(owner)
    return rows.map((row) => row.name)
  }
  const now = async () => {
    const { rows } = await sql<{ at: Date }>`select clock_timestamp() as at`.execute(owner)
    return rows[0]?.at ?? new Date()
  }

  it('таблица занята — остальные собраны, занятая названа', async () => {
    const since = await now()
    const started = performance.now()
    await holding(['project'], () => analyzeDatabase(db, log))
    expect(performance.now() - started).toBeLessThan(10_000)
    expect(lines).toEqual([
      'Собираю статистику базы…',
      expect.stringMatching(/^Статистика базы собрана не вся, .* project \(ошибка базы 55P03\)\. /),
    ])
    const collected = await collectedSince(since)
    expect(collected).toEqual(expect.arrayContaining(['contact', 'deal', ...EMPTY]))
    expect(collected).not.toContain('project')
  })

  it('занято много таблиц — вместе их ждут не дольше общего предела, свободные собраны', async () => {
    const busy = EMPTY.slice(0, 11)
    const free = EMPTY.slice(11)
    const since = await now()
    const started = performance.now()
    // По секунде на таблицу вышло бы 11 секунд.
    await holding(busy, () => analyzeDatabase(db, log, { table: 1_000, total: 1_500 }))
    expect(performance.now() - started).toBeLessThan(6_000)
    expect(lines.at(-1)?.match(/zz_empty_\d+ \(ошибка базы 55P03\)/g)).toHaveLength(11)
    expect(await collectedSince(since)).toEqual(expect.arrayContaining(['deal', ...free]))
  })

  it('соединение потеряно — дальше не идёт, названа первая причина', async () => {
    const since = await now()
    const [first = ''] = EMPTY
    await holding([first], async () => {
      const collecting = analyzeDatabase(db, log)
      const kill = () =>
        sql`select pg_terminate_backend(pid) from pg_stat_activity
          where wait_event_type = 'Lock' and query like 'lock table%'`.execute(owner)
      while ((await kill()).rows.length === 0) await new Promise((next) => setTimeout(next, 20))
      await collecting
    })
    expect(lines.at(-1)).toContain(
      `Не собрана: ${first} (ошибка базы 57P01), соединение потеряно, ещё таблиц — 11. `,
    )
    const collected = await collectedSince(since)
    expect(collected).toContain('deal')
    expect(collected.filter((name) => EMPTY.includes(name))).toEqual([])
  })

  it('нет прав на таблицы — «собрана» о них не сказано', async () => {
    const url = new URL(testDb.connectionString)
    url.username = 'alpi_api'
    url.password = 'vygadanyi-parol'
    const appDb = createDb(url.href)
    try {
      await analyzeDatabase(appDb, log)
    } finally {
      await appDb.destroy()
    }
    expect(lines.at(-1)).toMatch(/^Статистика базы собрана не вся, .* deal \(нет прав\)/)
  })
})
