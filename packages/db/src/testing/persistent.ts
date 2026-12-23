import type { ChildProcess } from 'node:child_process'
import { rename, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import EmbeddedPostgres from 'embedded-postgres'
import { INITDB_FLAGS, LOOPBACK_FLAGS, withTimeout } from './server.ts'

// Постоянная база локального стенда (тикет crm-pipedrive-sync/30): тот же embedded PostgreSQL, что
// в тестах, но папку данных задаёт вызывающий, и остановка её не удаляет.

export interface PersistentDatabase {
  port: number
  /** Сервер завершился — сам или после `stop`. */
  exited: Promise<void>
  /** Гасит PostgreSQL (fast shutdown: данные дописаны на диск). Папка остаётся. */
  stop(): Promise<void>
}

export interface PersistentDatabaseOptions {
  /** Папка данных. Её нет — создаётся новая база. */
  dataDir: string
  port: number
  /** Служебная роль — владелец таблиц: ею идут миграции, API под ней не работает. */
  user: string
  /** Пароль служебной роли: действует с создания базы, потом должен быть тем же. */
  password: string
  /** Вывод initdb и сервера. */
  onLog(message: string): void
}

/** Сколько ждать остановки: контрольная точка большой базы на занятом диске — не секунды. */
const STOP_TIMEOUT_MS = 120_000

/**
 * Поднимает базу в `dataDir`. Новая база создаётся в соседней папке `<dataDir>.new` и
 * переименовывается целой: оборванный initdb не оставляет папку, похожую на базу. Временный файл
 * пароля для initdb библиотека пишет в `os.tmpdir()` — вызывающий процесс задаёт закрытый TMPDIR и
 * umask 077.
 */
export async function startPersistentDatabase(
  options: PersistentDatabaseOptions,
): Promise<PersistentDatabase> {
  const { dataDir, port, user, password, onLog } = options
  const server = (databaseDir: string) =>
    new EmbeddedPostgres({
      databaseDir,
      port,
      user,
      password,
      authMethod: 'scram-sha-256',
      initdbFlags: INITDB_FLAGS,
      // Без unix-сокета: по умолчанию он в общей папке /tmp.
      postgresFlags: [...LOOPBACK_FLAGS, '-c', 'unix_socket_directories='],
      persistent: true,
      onLog: (message) => onLog(String(message)),
      onError: (message) => onLog(String(message)),
    })

  if (!(await exists(dataDir))) {
    const fresh = `${path.resolve(dataDir)}.new`
    await rm(fresh, { recursive: true, force: true })
    await server(fresh).initialise()
    await rename(fresh, dataDir)
  }
  const pg = server(dataDir)
  try {
    await pg.start()
  } catch (error) {
    // Сервер завершился сам, не приняв соединений: причина — в его выводе.
    throw new Error('PostgreSQL не запустился', { cause: error })
  }
  // Процесс сервера библиотека наружу не отдаёт, а её stop() после его выхода ждал бы вечно.
  const { process: child } = pg as unknown as { process: ChildProcess }
  const gone = () => child.exitCode !== null || child.signalCode !== null
  return {
    port,
    exited: new Promise((resolve) => {
      if (gone()) resolve()
      else child.once('exit', () => resolve())
    }),
    stop: async () => {
      if (!gone()) await withTimeout(pg.stop(), STOP_TIMEOUT_MS)
    },
  }
}

async function exists(file: string): Promise<boolean> {
  return stat(file).then(
    () => true,
    (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return false
      throw error
    },
  )
}
