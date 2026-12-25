// Работающий локальный стенд (тикет crm-pipedrive-sync/30) — отдельный процесс, его запускает и
// останавливает `pnpm stand up` (local-stand.ts). Устроен как стенд e2e (e2e/support/stack.ts),
// но с постоянной базой и без тестовых данных: PostgreSQL в папке стенда, миграции, роль входа,
// проекты alpi и franch, API и собранный клиент — всё на 127.0.0.1.
//
// Остановка — конец stdin: его закрывает local-stand.ts по Ctrl+C, а если окно терминала закрыли
// или процесс убили — сама ОС. Сигналы терминала сюда не доходят (своя группа процессов), поэтому
// порядок остановки всегда один: клиент, API (дожидается запросов и задач), PostgreSQL.
import { type ChildProcess, spawn } from 'node:child_process'
import { closeSync, createWriteStream, openSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { inspect } from 'node:util'
import {
  analyzeDatabase,
  assertRestrictedRole,
  createDb,
  ensureAppLoginRole,
  migrateToLatest,
} from '@alpi/db'
import { type PersistentDatabase, startPersistentDatabase } from '@alpi/db/testing'
import {
  databaseUrls,
  describeProcess,
  ensureStand,
  lockStand,
  requestedDir,
  SERVICE_DB_USER,
  type StandPaths,
  saveRun,
  standSecrets,
  unlockStand,
} from './local-stand-dir.ts'
import { ensureStandProjects } from './local-stand-projects.ts'
import { freePort, listen, serveWeb, waitForHealth } from './stand-web.ts'

const API_ENTRY = fileURLToPath(new URL('../index.ts', import.meta.url))
const WEB_DIST = fileURLToPath(new URL('../../../web/dist', import.meta.url))
/** Постоянный порт, чтобы адрес CRM не менялся; занят — берётся свободный. */
const WEB_PORT = 4780
/** Сколько ждать API: он дожидается запросов (10 с) и фоновых задач. */
const API_STOP_MS = 40_000

// Всё, что создают стенд, PostgreSQL и API, — только для владельца папки.
process.umask(0o077)

const say = (message: string) => console.log(message)
let paths: StandPaths | undefined
let locked = false
let database: Promise<PersistentDatabase> | undefined
let api: ChildProcess | undefined
let web: Server | undefined
let stopping: Promise<void> | undefined

function stop(code: number): Promise<void> {
  stopping ??= (async () => {
    let exitCode = code
    say('Останавливаю стенд…')
    web?.closeAllConnections()
    web?.close()
    if (api && api.exitCode === null && api.signalCode === null) {
      const child = api
      const exited = new Promise((resolve) => child.once('exit', resolve))
      child.kill('SIGTERM')
      const timer = setTimeout(() => child.kill('SIGKILL'), API_STOP_MS)
      await exited
      clearTimeout(timer)
    }
    // База, которая ещё запускается, сначала должна запуститься: иначе её процесс остался бы.
    const db = await database?.catch(() => undefined)
    try {
      await db?.stop()
      if (paths && locked) await unlockStand(paths)
      if (exitCode === 0) say('Стенд остановлен, база закрыта. Данные остались в папке стенда.')
    } catch {
      exitCode = 1
      say('База закрывается дольше обычного: подождите минуту до следующего запуска.')
    }
    // embedded-postgres при выходе пишет, что его обработчик не выполнится: база уже остановлена
    // выше, и владельцу это сообщение ни к чему.
    console.error = () => {}
    process.exit(exitCode)
  })()
  return stopping
}

process.stdin.on('end', () => void stop(0))
process.stdin.on('error', () => void stop(0))
process.stdin.resume()
process.on('SIGTERM', () => void stop(0))
process.on('SIGINT', () => void stop(0))
// Окно терминала закрыли: вывод некуда писать, но остановка должна дойти до конца.
process.stdout.on('error', () => {})
process.stderr.on('error', () => {})

try {
  await start()
} catch (error) {
  if (!stopping) {
    say(`Стенд не запустился: ${error instanceof Error ? error.message : String(error)}`)
    if (paths && locked) say(`Подробности — в журнале ${paths.log}`)
  }
  await stop(1)
}

async function start(): Promise<void> {
  const stand = await ensureStand(requestedDir(process.env))
  paths = stand
  const run = await lockStand(stand)
  locked = true
  const secrets = await standSecrets(stand, true)
  // Журнал — только последнего запуска; дальше в него дописывают и база, и API.
  await writeFile(stand.log, '', { mode: 0o600 })
  const log = createWriteStream(stand.log, { flags: 'a' })

  // Временные файлы базы и API (первый — пароль для initdb) — в закрытой папке стенда.
  process.env.TMPDIR = stand.tmp

  say('Поднимаю базу…')
  database = startPersistentDatabase({
    dataDir: stand.data,
    port: await freePort(),
    user: SERVICE_DB_USER,
    password: secrets.servicePassword,
    onLog: (message) => log.write(message),
  })
  const db = await database
  void db.exited.then(() => {
    if (stopping) return
    say(`База данных завершилась сама. Журнал: ${stand.log}`)
    say('Данные на месте. Поднимите стенд ещё раз: pnpm stand up')
    void stop(1)
  })
  const urls = databaseUrls(secrets, db.port)
  const serviceDb = createDb(urls.service)
  try {
    const applied = await migrateToLatest(serviceDb)
    if (applied.length > 0) say(`Применено миграций: ${applied.length}`)
    await ensureAppLoginRole(serviceDb, { user: urls.appUser, password: secrets.appPassword })
    const appDb = createDb(urls.app)
    try {
      await assertRestrictedRole(appDb)
    } finally {
      await appDb.destroy()
    }
    await ensureStandProjects(serviceDb)
    if (applied.length > 0) await analyzeDatabase(serviceDb, say)
  } catch (error) {
    log.write(`${inspect(error)}\n`)
    throw new Error('база не подготовлена', { cause: error })
  } finally {
    await serviceDb.destroy()
  }

  const apiPort = await freePort()
  // Отвечает сразу: открытая вкладка CRM не должна повиснуть, пока поднимается API (он — 502).
  web = createServer((req, res) => serveWeb(req, res, { apiPort, webDist: WEB_DIST }))
  const webPort = await listen(web, WEB_PORT).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'EADDRINUSE' || !web) throw error
    return listen(web)
  })
  const webUrl = `http://127.0.0.1:${webPort}`
  const logFd = openSync(stand.log, 'a', 0o600)
  // Остановили, пока поднималась база: API уже не запускается, иначе его некому было бы погасить.
  if (stopping) return
  api = spawn(process.execPath, [API_ENTRY], {
    cwd: path.dirname(API_ENTRY),
    // Окружение local-stand.ts уже очищено: ни токена Pipedrive, ни ключа вебхуков в нём нет, и
    // API не ставит опрос Pipedrive и не отправляет события.
    env: {
      ...process.env,
      NODE_ENV: 'development',
      PORT: String(apiPort),
      API_HOST: '127.0.0.1',
      DATABASE_URL: urls.app,
      BETTER_AUTH_SECRET: secrets.authSecret,
      BETTER_AUTH_URL: webUrl,
      STORAGE_DIR: stand.files,
      TRUSTED_PROXIES: '',
    },
    stdio: ['ignore', logFd, logFd],
  })
  closeSync(logFd)
  api.once('exit', (code) => {
    if (stopping) return
    say(`API завершился сам (код ${code}). Журнал: ${stand.log}`)
    void stop(1)
  })
  if (api.pid !== undefined) run.api = await describeProcess(api.pid)
  await saveRun(stand, run)
  await waitForHealth(`http://127.0.0.1:${apiPort}/health`, () => stopping !== undefined)
  await saveRun(stand, { ...run, webUrl, dbPort: db.port })

  say('')
  say(`CRM открыта: ${webUrl}`)
  say(`Папка с данными: ${stand.root}`)
  say('Остановить: Ctrl+C в этом окне. Остальные команды — в другом окне терминала.')
}
