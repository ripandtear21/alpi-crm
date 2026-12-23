import { createDb, type Database } from '@alpi/db'
import {
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type QueryResult,
  sql,
} from 'kysely'

// Только для тестов: обрыв процесса загрузки на любой её записи (тикет crm-pipedrive-sync/31).
// Точка обрыва — перед фиксацией каждой транзакции, которая что-то записала (и каждого
// самостоятельного запроса, который пишет), перед записью каждого файла архива и посреди неё, при
// чтении списка — внутри части записей и на границе частей. Обрыв перед
// записью N — это и обрыв после записи N-1: других состояний на диске у загрузки нет. Точки
// считает сама загрузка, списка в тестах нет, поэтому новый шаг попадает в перебор сам.

export const CRASH_MESSAGE = 'обрыв теста'

export class Crash {
  /** Пройденные точки: шаг загрузки (последняя строка её вывода) и что записывалось. */
  readonly points: string[] = []
  /** Шаг загрузки — для имён точек. */
  phase = ''
  #dead = false
  readonly #at: number | null

  /** `at` — номер точки обрыва с нуля; null — только посчитать точки. */
  constructor(at: number | null = null) {
    this.#at = at
  }

  /** Процесса уже нет: ни один запрос и файл после обрыва не проходит. */
  alive(): void {
    if (this.#dead) throw new Error(CRASH_MESSAGE)
  }

  /** Точка `what`, одна на шаг загрузки. */
  once(what: string): void {
    this.alive()
    if (!this.points.includes(`${this.phase} | ${what}`)) this.reach(what)
  }

  /** Точка перед записью `what`. */
  reach(what: string): void {
    this.alive()
    if (this.points.push(`${this.phase} | ${what}`) - 1 !== this.#at) return
    this.#dead = true
    throw new Error(CRASH_MESSAGE)
  }
}

/** Что меняет запрос: первые слова без значений; чтение — null. */
const writes = (text: string) =>
  /\b(?:insert into|update|delete from) "?[a-z_]+"?|\bpipedrive_account_issue_[a-z]+/i.exec(
    text,
  )?.[0] ?? null

/** Соединение `conn`: фиксация транзакции, которая что-то записала, — точка обрыва. */
class CrashConnection implements DatabaseConnection {
  readonly #conn: Kysely<Database>
  readonly #crash: Crash
  #inside = false
  /** Что записала транзакция — для имени точки. */
  #wrote = new Set<string>()

  constructor(conn: Kysely<Database>, crash: Crash) {
    this.#conn = conn
    this.#crash = crash
  }

  async begin(): Promise<void> {
    this.#crash.alive()
    this.#inside = true
    this.#wrote.clear()
    await sql`begin`.execute(this.#conn)
  }

  /** Обрыв откатывает транзакцию, как её откатила бы база. */
  async commit(): Promise<void> {
    this.#crash.alive()
    const { rows } = await sql<{ id: string | null }>`
      select pg_current_xact_id_if_assigned()::text as id
    `.execute(this.#conn)
    if (rows[0]?.id != null) this.#crash.reach([...this.#wrote].join(', ') || 'запрос')
    await sql`commit`.execute(this.#conn)
    this.#inside = false
  }

  /** Проходит и после обрыва: возвращает соединение чистым. */
  async rollback(): Promise<void> {
    this.#inside = false
    await sql`rollback`.execute(this.#conn)
  }

  async executeQuery<R>(query: CompiledQuery): Promise<QueryResult<R>> {
    this.#crash.alive()
    if (this.#inside) {
      const wrote = writes(query.sql)
      if (wrote) this.#wrote.add(wrote)
      return this.#conn.executeQuery<R>(query)
    }
    // Запрос без транзакции: его фиксация — такая же точка.
    await this.begin()
    try {
      const result = await this.executeQuery<R>(query)
      await this.commit()
      return result
    } catch (error) {
      await this.rollback()
      throw error
    }
  }

  streamQuery(): never {
    throw new Error('потоковые запросы загрузке не нужны')
  }
}

class CrashDriver {
  readonly #db: Kysely<Database>
  readonly #crash: Crash
  readonly #release = new Map<CrashConnection, () => void>()

  constructor(db: Kysely<Database>, crash: Crash) {
    this.#db = db
    this.#crash = crash
  }

  async init(): Promise<void> {}

  acquireConnection(): Promise<CrashConnection> {
    return new Promise((resolve, reject) => {
      this.#db
        .connection()
        .execute(
          (conn) =>
            new Promise<void>((release) => {
              const connection = new CrashConnection(conn, this.#crash)
              this.#release.set(connection, release)
              resolve(connection)
            }),
        )
        .catch(reject)
    })
  }

  beginTransaction = (connection: CrashConnection) => connection.begin()
  commitTransaction = (connection: CrashConnection) => connection.commit()
  rollbackTransaction = (connection: CrashConnection) => connection.rollback()

  async releaseConnection(connection: CrashConnection): Promise<void> {
    this.#release.get(connection)?.()
    this.#release.delete(connection)
  }

  destroy = () => this.#db.destroy()
}

/** Подключение, чьи записи — точки обрыва `crash`. */
export function crashDb(connectionString: string, crash: Crash): Kysely<Database> {
  return new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createQueryCompiler: () => new PostgresQueryCompiler(),
      createIntrospector: (db) => new PostgresIntrospector(db),
      createDriver: () => new CrashDriver(createDb(connectionString), crash) as unknown as Driver,
    },
  })
}

/** Загрузки, чьи файлы архива — точки обрыва: папка архива → обрыв. */
const archives = new Map<string, Crash>()
export function crashArchive(root: string, crash: Crash | null): void {
  if (crash) archives.set(root, crash)
  else archives.delete(root)
}

type Archive = typeof import('../archive.ts')

/**
 * archive.ts с точками обрыва, для `vi.mock` в файле теста: перед записью файла списка, посреди неё
 * (временный файл уже начат), внутри части читаемого списка и на её границе — `step` записей.
 * Чтения одного списка на одном шаге загрузки — одна пара точек: других состояний на диске у них
 * нет.
 */
export function crashingArchive<T extends Archive>(archive: T, step = 2): T {
  type Items = Iterable<unknown> | AsyncIterable<unknown>
  async function* torn(crash: Crash, list: string, items: Items) {
    let n = 0
    for await (const item of items) {
      if (n === 1) crash.reach(`файл ${list}, посреди записи`)
      n += 1
      yield item
    }
  }
  const crashing =
    (write: Archive['writeList']): Archive['writeList'] =>
    async (root, run, list, items, secret) => {
      const crash = archives.get(root)
      if (!crash) return write(root, run, list, items, secret)
      crash.reach(`файл ${list}`)
      return write(root, run, list, torn(crash, list, items), secret)
    }
  async function* listItems(...args: Parameters<Archive['listItems']>) {
    const [root, , list] = args
    const crash = archives.get(root)
    let n = 0
    for await (const item of archive.listItems(...args)) {
      crash?.alive()
      yield item
      n += 1
      if (n === 1) crash?.once(`чтение ${list}, внутри части`)
      if (n === step) crash?.once(`чтение ${list}, граница части`)
    }
  }
  return {
    ...archive,
    writeList: crashing(archive.writeList),
    appendList: crashing(archive.appendList),
    listItems,
  }
}
