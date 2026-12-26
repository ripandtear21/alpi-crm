import { execFile } from 'node:child_process'
import {
  lstat,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  utimes,
  writeFile,
} from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'

// Временные папки тестов и уборка тех, что остались от прерванных прогонов (тикет crm-build/32).
//
// Главное — не удалить чужое и живое. Папка убирается, только если верно всё: имя дал mkdtemp этой
// обвязки, внутри лишь то, что она создаёт, владелец — тот же пользователь, больше двух часов в ней
// ничего не появлялось, её прогон завершился и сервера нет. Нет записи о прогоне — ждём сутки:
// прогон мог просто спать вместе с компьютером. Любое сомнение — папка остаётся, в выводе
// предупреждение. Ошибка уборки тесты не роняет.
//
// Процессы узнаём у `ps`: ключи -ww, -o и -p и формат lstart при LC_ALL=C у macOS и Linux одни.
// Временная папка macOS — за ссылкой (/var → /private/var), поэтому путь сверяется в обоих видах.
// На Windows нет ни `ps`, ни владельца папки: там уборки нет.

/** Вид временных папок: своё начало имени и всё, что обвязка кладёт внутрь. */
export interface TempDirKind {
  prefix: string
  contents: RegExp
}

export const DATABASE_DIRS: TempDirKind = { prefix: 'alpi-pg-', contents: /^data$/ }

/** Кто создал папку: номер процесса и время его запуска (номер система выдаёт повторно). */
interface Owner {
  pid: number
  started: string
}

const OWNER_FILE = 'owner.json'
const HOUR_MS = 60 * 60 * 1000
const MIN_AGE_MS = 2 * HOUR_MS
/** Для папки без записи о прогоне: завершился он или нет, не узнать. */
const MIN_AGE_UNKNOWN_MS = 24 * HOUR_MS
/** Дольше новую папку не берём: остальные уберёт следующий запуск, а тесты не ждут. */
const BUDGET_MS = 10_000
const STOP_SERVER_MS = 10_000
/** Конец имени папки, которую убирают; число — номер убирающего процесса. */
const REMOVING = /-removing-\d+$/

let self: Owner | undefined

/** Новая папка вида `kind` с записью, какой процесс её создал. */
export async function createTempDir(parentDir: string, kind: TempDirKind): Promise<string> {
  const dir = await mkdtemp(path.join(parentDir, kind.prefix))
  if (process.getuid === undefined) return dir
  try {
    if (!self) {
      const info = await processInfo(process.pid)
      if (!info) throw new Error('ps не видит этот процесс')
      self = { pid: process.pid, started: info.started }
    }
    await writeFile(path.join(dir, OWNER_FILE), JSON.stringify(self), { flag: 'wx' })
  } catch (error) {
    // Без записи папка всё равно годится; её работающий сервер уборка не остановит.
    console.warn(`Во временной папке ${dir} нет записи о прогоне: ${message(error)}`)
  }
  return dir
}

/**
 * Убирает в `parentDir` папки вида `kind` от прерванных прогонов. Не отклоняется. `stopServerMs` —
 * сколько ждать завершения одного сервера.
 */
export async function removeLeftovers(
  parentDir: string,
  kind: TempDirKind,
  { stopServerMs = STOP_SERVER_MS }: { stopServerMs?: number } = {},
): Promise<void> {
  const uid = process.getuid?.()
  if (uid === undefined) return
  const deadline = Date.now() + BUDGET_MS
  try {
    const realParent = await realpath(parentDir)
    for (const name of await readdir(parentDir)) {
      if (!isOwnName(name, kind)) continue
      if (Date.now() > deadline) return
      const dir = path.join(path.resolve(parentDir), name)
      try {
        await removeLeftover(dir, path.join(realParent, name), kind, uid, stopServerMs)
      } catch (error) {
        // Папки уже нет: её убрал соседний запуск.
        if (code(error) === 'ENOENT') continue
        console.warn(`Временная папка ${dir} оставлена: ${message(error)}`)
      }
    }
  } catch (error) {
    console.warn(`Папки прерванных прогонов в ${parentDir} не убраны: ${message(error)}`)
  }
}

/** Имя дал mkdtemp (шесть букв и цифр после начала) или прерванная уборка. */
function isOwnName(name: string, { prefix }: TempDirKind): boolean {
  return (
    name.startsWith(prefix) &&
    /^[A-Za-z0-9]{6}$/.test(name.slice(prefix.length).replace(REMOVING, ''))
  )
}

/** `dir` и `real` — одна папка: путь, как его задали, и путь без ссылок. */
async function removeLeftover(
  dir: string,
  real: string,
  kind: TempDirKind,
  uid: number,
  stopServerMs: number,
): Promise<void> {
  // lstat: символическая ссылка — не папка, даже если ведёт в папку.
  const info = await lstat(dir)
  if (!info.isDirectory()) throw new Error('это не папка')
  if (info.uid !== uid) return
  let changed = info.mtimeMs
  if (!isOlder(changed, MIN_AGE_MS)) return

  for (const entry of await readdir(dir)) {
    if (entry !== OWNER_FILE && !kind.contents.test(entry)) {
      throw new Error(`внутри постороннее: ${entry}`)
    }
    const inner = await lstat(path.join(dir, entry))
    if (inner.isSymbolicLink()) throw new Error(`${entry} — символическая ссылка`)
    // Время папки данных меняют запуск и остановка сервера: прогон мог только что закончиться.
    changed = Math.max(changed, inner.mtimeMs)
  }
  if (!isOlder(changed, MIN_AGE_MS)) return

  const owner = await readOwner(dir)
  if (owner ? await isRunning(owner) : !isOlder(changed, MIN_AGE_UNKNOWN_MS)) return
  await stopOrphan(dir, real, owner, uid, stopServerMs)
  await claimAndRemove(dir)
}

const isOlder = (mtimeMs: number, age: number) => Date.now() - mtimeMs > age

/** Запись о прогоне; её нет или она не дописана — null. */
async function readOwner(dir: string): Promise<Owner | null> {
  const text = await readOrNull(path.join(dir, OWNER_FILE))
  if (text === null) return null
  try {
    const { pid, started } = JSON.parse(text) as Partial<Owner>
    if (!isPid(pid) || typeof started !== 'string' || Number.isNaN(Date.parse(started))) return null
    return { pid, started }
  } catch {
    return null
  }
}

async function isRunning(owner: Owner): Promise<boolean> {
  const info = await processInfo(owner.pid)
  if (!info) return false
  // На Linux ps считает время запуска от времени загрузки системы, и секунда может сдвинуться.
  return Math.abs(Date.parse(info.started) - Date.parse(owner.started)) <= 2_000
}

/**
 * Останавливает сервер папки, если прогон, который его запустил, завершился. Сервера нет — ничего
 * не делает; работает процесс, о котором нельзя сказать наверняка, — ошибка.
 */
async function stopOrphan(
  dir: string,
  real: string,
  owner: Owner | null,
  uid: number,
  stopServerMs: number,
): Promise<void> {
  const text = await readOrNull(path.join(dir, 'data', 'postmaster.pid'))
  if (text === null) return
  const [line = ''] = text.split('\n', 1)
  // С минусом номер пишет одиночный процесс PostgreSQL, например во время initdb.
  const pid = /^-?\d+$/.test(line) ? Math.abs(Number(line)) : 0
  if (!isPid(pid)) throw new Error('в postmaster.pid нет номера процесса')

  const info = await serverInfo(pid, stopServerMs)
  // Номер достался другой программе: сервер завершился, а программу не трогаем.
  if (!info || (info.args !== '' && !/postgres|postmaster/i.test(info.args))) return

  const isServerOfDir = [dir, real].some((root) =>
    info.args.includes(`/postgres -D ${path.join(root, 'data')} -p `),
  )
  if (!isServerOfDir || info.uid !== uid) {
    throw new Error(`процесс ${pid} похож на PostgreSQL, но не видно, что он работает с ней`)
  }
  if (!owner) throw new Error(`её сервер ${pid} работает, а кто его запустил, не записано`)
  // Второй признак, не зависящий от часов: у сервера без родителя родитель уже другой.
  if (info.ppid === owner.pid) {
    throw new Error(`её сервер ${pid} работает, и родитель у него прежний`)
  }

  console.warn(`Останавливаем PostgreSQL ${pid} прерванного прогона, папка ${dir}`)
  try {
    process.kill(pid, 'SIGINT') // fast shutdown, как у embedded-postgres
  } catch (error) {
    if (code(error) !== 'ESRCH') throw error
  }
  const deadline = Date.now() + stopServerMs
  while ((await processInfo(pid))?.started === info.started) {
    if (Date.now() > deadline) throw new Error(`её сервер ${pid} не остановился`)
    await sleep(100)
  }
}

/**
 * Процесс `pid`, как processInfo, но без командной строки — ещё раз. Процесс Linux, который
 * завершается, сначала отдаёт память и только потом исчезает; в этот миг ps пишет вместо командной
 * строки имя в скобках: `[postgres]`. Так бывает, когда сервер останавливает соседний запуск. Ждём
 * не дольше `waitMs`: что это за процесс, без командной строки не сказать.
 */
async function serverInfo(pid: number, waitMs: number): Promise<ProcessInfo | null> {
  let info = await processInfo(pid)
  const deadline = Date.now() + waitMs
  while (info && NO_COMMAND_LINE.test(info.args) && Date.now() <= deadline) {
    await sleep(100)
    info = await processInfo(pid)
  }
  return info
}

const NO_COMMAND_LINE = /^\[(postgres|postmaster)\]$/

/**
 * Переименование достаётся одному из соседних запусков, второй получает ENOENT. Уборку тоже могут
 * прервать: новое время папки не даёт соседям взять её сразу, потом её возьмёт следующий.
 */
async function claimAndRemove(dir: string): Promise<void> {
  const claimed = `${dir.replace(REMOVING, '')}-removing-${process.pid}`
  const now = new Date()
  await utimes(dir, now, now)
  await rename(dir, claimed)
  await rm(claimed, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
}

interface ProcessInfo {
  ppid: number
  uid: number
  /** Время запуска с точностью до секунды, как его пишет ps. */
  started: string
  args: string
}

/** Процесс `pid`; его нет — null. Узнать не удалось — ошибка, а не «нет». */
async function processInfo(pid: number): Promise<ProcessInfo | null> {
  if (!exists(pid)) return null
  let output = ''
  let failure: unknown
  try {
    const fields = 'state=,ppid=,uid=,lstart=,args='
    const { stdout } = await promisify(execFile)('ps', ['-ww', '-o', fields, '-p', String(pid)], {
      env: { PATH: process.env.PATH, LC_ALL: 'C', TZ: 'UTC' },
      timeout: 5_000,
    })
    output = stdout
  } catch (error) {
    failure = error
  }
  const found = PS_LINE.exec(output)
  if (found) {
    const [, state = '', ppid, uid, started = '', args = ''] = found
    // Завершился, но родитель ещё не забрал его код выхода.
    if (state.startsWith('Z')) return null
    return { ppid: Number(ppid), uid: Number(uid), started, args: args.trim() }
  }
  // Процесс мог завершиться, пока работал ps; если он есть, а ответа нет, — это не «нет».
  if (!exists(pid)) return null
  throw new Error(`ps не ответил о процессе ${pid}`, { cause: failure })
}

// S 1 501 Thu Dec 24 15:29:00 2026 /path/postgres -D …
const PS_LINE = /^\s*(\S+)\s+(\d+)\s+(-?\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})(.*)$/s

function exists(pid: number): boolean {
  try {
    process.kill(pid, 0) // сигнал 0 ничего не посылает, только проверяет
    return true
  } catch (error) {
    return code(error) !== 'ESRCH' // EPERM: процесс есть, но чужой
  }
}

/** Номер обычного процесса: 0 и отрицательные для kill — группы, 1 — корневой процесс. */
const isPid = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value > 1 && value < 2 ** 31

async function readOrNull(file: string): Promise<string | null> {
  try {
    return await readFile(file, 'utf8')
  } catch (error) {
    if (code(error) === 'ENOENT') return null
    throw error
  }
}

const code = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code
const message = (error: unknown) => (error instanceof Error ? error.message : String(error))
