import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import EmbeddedPostgres from 'embedded-postgres'

export { migrationsAfter } from './migrations.ts'

export interface TestDatabase {
  /** Строка подключения суперпользователя к базе `postgres`. */
  connectionString: string
  /** Гасит PostgreSQL и удаляет временную папку с данными. */
  stop(): Promise<void>
}

export interface StartTestDatabaseOptions {
  /**
   * Порт сервера. По умолчанию — свободный порт; задают тесты сбоя запуска. Если заданный порт
   * занят, запуск не повторяется: вызывающему нужен именно он.
   */
  port?: number
  /** Откуда брать порт, когда `port` не задан. По умолчанию — `findFreePort`; подменяют тесты. */
  findPort?: () => Promise<number>
  /** Где создать временную папку `alpi-pg-*`. По умолчанию — системная временная папка. */
  parentDir?: string
}

/**
 * Поднимает настоящий PostgreSQL (npm-пакет embedded-postgres, без Docker) во временной
 * папке на свободном порту. Вызывать в beforeAll, `stop()` — в afterAll.
 *
 * Найденный порт освобождается до запуска PostgreSQL, и его может занять другой процесс. Тогда —
 * и только тогда — запуск повторяется с новой папкой на новом порту.
 */
export async function startTestDatabase(
  options: StartTestDatabaseOptions = {},
): Promise<TestDatabase> {
  const findPort = options.findPort ?? findFreePort
  /** Журналы попыток, после которых запуск повторили. */
  const retried: string[] = []
  for (;;) {
    // Порт — до создания папки: если его не получить, удалять будет нечего.
    const port = options.port ?? (await findPort())
    const root = await mkdtemp(path.join(options.parentDir ?? tmpdir(), 'alpi-pg-'))
    const log: string[] = []
    try {
      return await launch(root, port, log)
    } catch (error) {
      const text = log.join('\n')
      const attempt = `Попытка ${retried.length + 1}, порт ${port}:\n${text}`
      const canRetry = options.port === undefined && retried.length < MAX_RETRIES
      if (!canRetry || !isPortBusy(log, port)) {
        const journal = retried.length > 0 ? [...retried, attempt].join('\n') : text
        throw new Error(`embedded PostgreSQL не запустился:\n${journal}`, { cause: error })
      }
      retried.push(attempt)
      // Повтор не молчит: частые повторы — повод искать, кто занимает порты.
      console.warn(`Порт заняли до запуска PostgreSQL, берём другой. ${attempt}`)
    }
  }
}

/** Сколько раз повторить запуск, если найденный порт заняли. */
const MAX_RETRIES = 3

/**
 * Сервер не запустился, потому что порт занят. Признак — подсказка PostgreSQL к ошибке bind: она
 * выводится только при EADDRINUSE, а при других ошибках bind её нет. Причину в самой строке
 * «could not bind» (`%m`) пишет операционная система, её текст зависит от системы и языка.
 * Подсказка — всегда на английском: embedded-postgres задаёт серверу lc_messages en_US, C.UTF-8
 * или C при любом LANG (по английской строке он узнаёт и о готовности сервера).
 */
function isPortBusy(log: string[], port: number): boolean {
  // Журнал приходит кусками, и граница куска может попасть внутрь строки.
  return log.join('').includes(`Is another postmaster already running on port ${port}?`)
}

/**
 * Одна попытка запуска в папке `root`. При сбое удаляет папку и отклоняется с исходной ошибкой;
 * вывод initdb и сервера — в `log`.
 */
async function launch(root: string, port: number, log: string[]): Promise<TestDatabase> {
  const user = 'postgres'
  const password = 'postgres'
  const pg = new EmbeddedPostgres({
    databaseDir: path.join(root, 'data'),
    port,
    user,
    password,
    authMethod: 'scram-sha-256',
    // Кодировка, сравнение строк и lower()/upper() — одни при любом LANG. Без флагов initdb берёт
    // их из локали: без LANG база получалась SQL_ASCII, где нет правила сравнения pg_unicode_fast
    // (deals/board.ts), а lower() не меняет кириллицу. Поставщик builtin — сам PostgreSQL, поэтому
    // его C.UTF-8 есть и там, где такой локали нет у системы (Windows).
    // datcollate и datctype флаги не задают: они по-прежнему из LANG и LC_*. По datctype pg_trgm
    // решает, что буква, а что нет: без LANG (datctype = C) у кириллицы нет ни одной триграммы.
    initdbFlags: ['--encoding=UTF8', '--locale-provider=builtin', '--builtin-locale=C.UTF-8'],
    // Только адрес из строки подключения. При localhost серверу хватало одного из адресов: если
    // порт заняли на 127.0.0.1, он запускался на ::1, а тесты подключались к чужому процессу.
    postgresFlags: ['-c', 'listen_addresses=127.0.0.1'],
    // Папку удаляет наш removeDir с повторами: при persistent: false её удаляет сама
    // библиотека внутри pg.stop() без повторов, и на Windows тесты падали на EBUSY.
    persistent: true,
    // Вывод initdb и сервера копим и показываем только при ошибке запуска.
    onLog: (message) => log.push(String(message)),
    onError: (message) => log.push(String(message)),
  })

  try {
    await pg.initialise()
    await pg.start()
  } catch (error) {
    // Если сервер уже завершился (например, порт занят), pg.stop() ждёт событие exit,
    // которое уже прошло, и не вернётся никогда — поэтому ожидание ограничено.
    await withTimeout(pg.stop(), STOP_AFTER_FAILED_START_MS).catch(() => {})
    // Ошибка удаления не должна заслонить причину сбоя: она уходит в журнал.
    await removeDir(root).catch((rmError: unknown) => {
      log.push(`Не удалось удалить временную папку ${root}: ${String(rmError)}`)
    })
    throw error
  }

  return {
    connectionString: `postgres://${user}:${password}@127.0.0.1:${port}/postgres`,
    async stop() {
      await pg.stop()
      // Неудалённая временная папка — не провал тестов: на Windows под нагрузкой файлы базы
      // бывают заняты дольше, чем ждут повторы removeDir, и verify падал при зелёных тестах.
      await removeDir(root).catch((rmError: unknown) => {
        console.warn(`Не удалось удалить временную папку ${root}: ${String(rmError)}`)
      })
    },
  }
}

/** Порт, свободный на 127.0.0.1 в момент вызова. До запуска сервера его могут занять. */
export function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      server.close(() => {
        if (address && typeof address === 'object') {
          resolve(address.port)
        } else {
          reject(new Error('Не удалось получить свободный порт'))
        }
      })
    })
  })
}

/** Сколько ждать остановки сервера после неудачного запуска. */
const STOP_AFTER_FAILED_START_MS = 5_000

/** Отклоняется, если `promise` не завершился за `ms`; таймер снимается сразу после исхода. */
async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Не завершилось за ${ms} мс`)), ms)
  })
  try {
    return await Promise.race([promise, timeout])
  } finally {
    clearTimeout(timer)
  }
}

// На Windows файлы базы могут быть заняты ещё несколько мгновений после остановки сервера.
function removeDir(dir: string): Promise<void> {
  return rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
}
