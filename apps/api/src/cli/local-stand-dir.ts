// Папка локального стенда (тикет crm-pipedrive-sync/30; команды — local-stand.ts): где её можно
// держать, права, секреты, замок «стенд запущен» и удаление.
//
//   stand.json    — признак «эту папку создал стенд»: без него стенд папку не займёт и не удалит
//   secrets.json  — пароли базы и ключ подписи cookie (0600), создаются случайно один раз
//   run.json      — работающий стенд: процессы и порты; пишет local-stand-server.ts
//   stand.log     — журнал PostgreSQL и API последнего запуска
//   data/ files/ archive/ — база, файлы CRM, архив выгрузки Pipedrive
//   tmp/          — временные файлы базы и API
import { execFile } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  chmod,
  link,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  writeFile,
} from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

/** Ошибка, которую видит владелец: понятный текст без секретов. */
export class StandError extends Error {
  override name = 'StandError'
}

/** Папка стенда, если она не по умолчанию. */
export const STAND_DIR_ENV = 'ALPI_STAND_DIR'
/** По умолчанию — в корне домашней папки: вне репозиториев, iCloud её не синхронизирует. */
export const DEFAULT_STAND_DIR = path.join(homedir(), 'alpi-crm-stand')

/** Роль входа API — член alpi_app без обхода row-level security. */
const APP_DB_USER = 'alpi_stand'
/** Служебная роль — владелец таблиц: ею идут миграции. */
export const SERVICE_DB_USER = 'postgres'

const MARKER = 'stand.json'
const MARKER_KIND = 'alpi-crm-local-stand'
const SECRETS = 'secrets.json'
const RUN = 'run.json'
const POSTMASTER_PID = 'postmaster.pid'

/** Всё, что бывает в папке стенда; `.DS_Store` кладёт Finder. Признак удаляется последним. */
const OWN_ENTRIES = [
  RUN,
  `${RUN}.tmp`,
  'stand.log',
  'data.new',
  'data',
  'files',
  'archive',
  'tmp',
  SECRETS,
  `${SECRETS}.tmp`,
  '.DS_Store',
  MARKER,
]

/** Папки в домашней, которые macOS держит (или может держать) в облаке. */
const CLOUD_DIRS = ['Library/Mobile Documents', 'Library/CloudStorage', 'Desktop', 'Documents']
/** Начала имён папок облачных приложений: «OneDrive — Компания», «Dropbox (Personal)». */
const CLOUD_NAMES = ['onedrive', 'dropbox', 'nextcloud', 'icloud', 'google drive', 'googledrive']

export interface StandPaths {
  root: string
  data: string
  files: string
  archive: string
  tmp: string
  log: string
}

export interface StandSecrets {
  /** Пароль служебной роли базы. */
  servicePassword: string
  /** Пароль роли входа API. */
  appPassword: string
  /** BETTER_AUTH_SECRET. */
  authSecret: string
}

export interface StandProcess {
  pid: number
  /** Время запуска процесса: номер процесса система выдаёт снова, а пару с временем — нет. */
  started: string
}

export interface StandRun {
  stand: StandProcess
  api?: StandProcess
  /** Порты известны, когда стенд поднялся. */
  webUrl?: string
  dbPort?: number
}

const errorCode = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code

async function lstatOrNull(file: string) {
  try {
    return await lstat(file)
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null
    throw error
  }
}

// ─── Где можно держать стенд ─────────────────────────────────────────────────────────────────

/** Путь папки стенда из окружения; пустой или относительный — ошибка. */
export function requestedDir(env: NodeJS.ProcessEnv): string {
  const raw = env[STAND_DIR_ENV]
  if (raw === undefined) return DEFAULT_STAND_DIR
  if (raw.trim() === '' || !path.isAbsolute(raw)) {
    throw new StandError(`${STAND_DIR_ENV} — полный путь к папке стенда, например ~/my-stand`)
  }
  return path.resolve(raw)
}

/**
 * Проверяет место папки и возвращает её настоящий путь (ссылки в пути раскрыты). Отказ: ссылка
 * вместо папки, домашняя папка или папка над ней, рабочее дерево git, папка с облаком. Сама папка
 * может ещё не существовать, папка над ней — должна.
 */
export async function checkLocation(dir: string, home = homedir()): Promise<string> {
  const info = await lstatOrNull(dir)
  if (info && !info.isDirectory()) {
    throw new StandError(`${dir} — не папка (или ссылка на другую папку): стенду нужна своя папка`)
  }
  let parent: string
  try {
    parent = await realpath(path.dirname(dir))
  } catch {
    throw new StandError(`Нет папки ${path.dirname(dir)}: создайте её или выберите другое место`)
  }
  const real = info ? await realpath(dir) : path.join(parent, path.basename(dir))
  const realHome = await realpath(home)
  if (info) {
    // По номеру файла, а не по строке: у одной папки бывает несколько написаний пути.
    for (const above of selfAndParents(realHome)) {
      const other = await stat(above)
      if (other.dev === info.dev && other.ino === info.ino) {
        throw new StandError(`${real} — домашняя папка или папка над ней: стенду нужна своя папка`)
      }
    }
  }
  for (const above of selfAndParents(real)) {
    if (await lstatOrNull(path.join(above, '.git'))) {
      throw new StandError(
        `Папка стенда ${real} лежит внутри репозитория ${above}: данные клиентов туда нельзя. Выберите другое место`,
      )
    }
  }
  const cloud = await cloudAbove(real, realHome)
  if (cloud) {
    throw new StandError(
      `Папка стенда ${real} лежит в ${cloud}: её может скопировать облако. Выберите другое место`,
    )
  }
  return real
}

const isCloudName = (name: string) =>
  CLOUD_NAMES.some((start) => name.toLowerCase().startsWith(start))

/** Облачная папка, в которой лежит `real`; нет такой — undefined. */
async function cloudAbove(real: string, realHome: string): Promise<string | undefined> {
  const above = selfAndParents(real)
  const named = above.find((dir) => isCloudName(path.basename(dir)))
  if (named) return named
  // Папка облака бывает ссылкой на другой диск: сравнивается и то место, куда она ведёт.
  const roots = [...CLOUD_DIRS, ...(await readdir(realHome)).filter(isCloudName)]
  for (const root of roots.map((name) => path.join(realHome, name))) {
    const target = await realpath(root).catch((error) => {
      if (errorCode(error) === 'ENOENT') return root
      throw error
    })
    const places = [root, target].map((place) => place.toLowerCase())
    if (above.some((dir) => places.includes(dir.toLowerCase()))) return root
  }
  return undefined
}

function selfAndParents(dir: string): string[] {
  const found = [dir]
  for (let up = path.dirname(dir); up !== found.at(-1); up = path.dirname(up)) found.push(up)
  return found
}

/** Папка или файл — текущего пользователя, без прав группы и остальных. */
async function checkPrivate(target: string, kind: 'dir' | 'file'): Promise<void> {
  const info = await lstat(target)
  if (kind === 'dir' ? !info.isDirectory() : !info.isFile()) {
    throw new StandError(`${target}: ожидается ${kind === 'dir' ? 'папка' : 'файл'}, не ссылка`)
  }
  if (info.uid !== process.getuid?.()) {
    throw new StandError(`${target} принадлежит другому пользователю компьютера`)
  }
  if ((info.mode & 0o077) !== 0) {
    throw new StandError(
      `${target} открыта другим пользователям компьютера. Закройте её: chmod ${kind === 'dir' ? 700 : 600} "${target}"`,
    )
  }
}

// ─── Папка и секреты ─────────────────────────────────────────────────────────────────────────

function pathsOf(root: string): StandPaths {
  return {
    root,
    data: path.join(root, 'data'),
    files: path.join(root, 'files'),
    archive: path.join(root, 'archive'),
    tmp: path.join(root, 'tmp'),
    log: path.join(root, 'stand.log'),
  }
}

async function hasMarker(root: string): Promise<boolean> {
  try {
    const marker = JSON.parse(await readFile(path.join(root, MARKER), 'utf8')) as { kind?: unknown }
    return marker.kind === MARKER_KIND
  } catch {
    return false
  }
}

/** Папка стенда, которую он уже создал; нет или не его — ошибка. */
export async function openStand(dir: string): Promise<StandPaths> {
  const root = await checkLocation(dir)
  if (!(await lstatOrNull(root))) {
    throw new StandError(`Стенда ещё нет (${root}): сначала поднимите его — pnpm stand up`)
  }
  await checkPrivate(root, 'dir')
  if (!(await hasMarker(root))) {
    throw new StandError(`Папку ${root} создал не стенд: с ней ничего не делаю`)
  }
  const paths = pathsOf(root)
  for (const sub of [paths.data, paths.files, paths.archive, paths.tmp]) {
    if (await lstatOrNull(sub)) await checkPrivate(sub, 'dir')
  }
  return paths
}

/** Папка стенда: есть — открывает, нет (или пустая) — создаёт с правами 0700. */
export async function ensureStand(dir: string): Promise<StandPaths> {
  const root = await checkLocation(dir)
  if (!(await lstatOrNull(root))) {
    await mkdir(root, { mode: 0o700 })
  }
  await checkPrivate(root, 'dir')
  if ((await readdir(root)).every((name) => name === '.DS_Store')) {
    await writeFile(path.join(root, MARKER), `${JSON.stringify({ kind: MARKER_KIND })}\n`, {
      mode: 0o600,
    })
  }
  const paths = await openStand(root)
  for (const sub of [paths.files, paths.archive, paths.tmp]) {
    await mkdir(sub, { recursive: true, mode: 0o700 })
    await checkPrivate(sub, 'dir')
  }
  return paths
}

/** Секреты стенда; `create` — создать, если базы ещё нет. */
export async function standSecrets(paths: StandPaths, create = false): Promise<StandSecrets> {
  const file = path.join(paths.root, SECRETS)
  if (!(await lstatOrNull(file))) {
    if (!create || (await lstatOrNull(paths.data))) {
      throw new StandError(`Нет файла ${file}: без него база стенда не откроется`)
    }
    const secret = () => randomBytes(32).toString('hex')
    const secrets: StandSecrets = {
      servicePassword: secret(),
      appPassword: secret(),
      authSecret: secret(),
    }
    await writePrivate(file, secrets)
  }
  await checkPrivate(file, 'file')
  return JSON.parse(await readFile(file, 'utf8')) as StandSecrets
}

/** Файл 0600 появляется целым: временный файл и переименование. */
async function writePrivate(file: string, value: unknown): Promise<void> {
  const tmp = `${file}.tmp`
  await rm(tmp, { force: true })
  await writeFile(tmp, `${JSON.stringify(value)}\n`, { mode: 0o600, flag: 'wx' })
  await chmod(tmp, 0o600)
  await rename(tmp, file)
}

export function databaseUrls(secrets: StandSecrets, port: number) {
  const url = (user: string, password: string) =>
    `postgres://${user}:${password}@127.0.0.1:${port}/postgres`
  return {
    service: url(SERVICE_DB_USER, secrets.servicePassword),
    app: url(APP_DB_USER, secrets.appPassword),
    appUser: APP_DB_USER,
  }
}

// ─── Работает ли стенд ───────────────────────────────────────────────────────────────────────

/** Поле процесса из `ps`; процесса нет — пусто. Узнать не удалось — ошибка, а не «нет». */
async function ps(pid: number, field: 'lstart' | 'command'): Promise<string> {
  try {
    const { stdout } = await promisify(execFile)(
      'ps',
      ['-ww', '-o', `${field}=`, '-p', String(pid)],
      { env: { PATH: process.env.PATH, LC_ALL: 'C', TZ: 'UTC' } },
    )
    return stdout.trim()
  } catch (error) {
    // Нет процесса — код 1 и ничего в выводе; остальное (ps не запустился, убит) — не ответ.
    const failed = error as { code?: unknown; stdout?: string; stderr?: string }
    if (failed.code === 1 && !failed.stdout?.trim() && !failed.stderr?.trim()) return ''
    throw new StandError(
      'Не удалось узнать, работает ли стенд: команда ps не ответила. Повторите через минуту',
    )
  }
}

export async function describeProcess(pid: number): Promise<StandProcess> {
  return { pid, started: await ps(pid, 'lstart') }
}

async function isAlive(proc: StandProcess): Promise<boolean> {
  return proc.started !== '' && (await ps(proc.pid, 'lstart')) === proc.started
}

async function readRun(paths: StandPaths): Promise<StandRun | null> {
  const file = path.join(paths.root, RUN)
  try {
    const run = JSON.parse(await readFile(file, 'utf8')) as StandRun
    if (Number.isSafeInteger(run.stand.pid) && typeof run.stand.started === 'string') return run
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null
  }
  throw new StandError(
    `Файл ${file} не читается, и непонятно, работает ли стенд. Закройте окна терминала со стендом, удалите этот файл и повторите`,
  )
}

/** Работающий стенд или null. */
export async function runningStand(paths: StandPaths): Promise<StandRun | null> {
  const run = await readRun(paths)
  return run && (await isAlive(run.stand)) ? run : null
}

export function alreadyRunning(run: StandRun): StandError {
  return new StandError(
    `Стенд уже запущен${run.webUrl ? `: ${run.webUrl}` : ''}. Остановить — Ctrl+C в том окне терминала, где он работает`,
  )
}

/**
 * Занимает стенд этим процессом: `run.json` появляется сразу с содержимым и только если его нет
 * (link). Остался от стенда, которого уже нет, — догашивает его процессы и занимает заново.
 */
export async function lockStand(paths: StandPaths): Promise<StandRun> {
  const mine: StandRun = { stand: await describeProcess(process.pid) }
  const file = path.join(paths.root, RUN)
  const own = `${file}.tmp`
  for (let attempt = 1; ; attempt++) {
    await rm(own, { force: true })
    await writeFile(own, `${JSON.stringify(mine)}\n`, { mode: 0o600, flag: 'wx' })
    try {
      await link(own, file)
      return mine
    } catch (error) {
      if (errorCode(error) !== 'EEXIST' || attempt > 1) throw error
      const run = await runningStand(paths)
      if (run) throw alreadyRunning(run)
      await stopLeftovers(paths)
      await rm(file, { force: true })
    } finally {
      await rm(own, { force: true })
    }
  }
}

export async function saveRun(paths: StandPaths, run: StandRun): Promise<void> {
  await writePrivate(path.join(paths.root, RUN), run)
}

export async function unlockStand(paths: StandPaths): Promise<void> {
  await rm(path.join(paths.root, RUN), { force: true })
}

/**
 * Стенд убили (kill -9, нехватка памяти), а его API и PostgreSQL остались: гасит их. PostgreSQL
 * узнаётся по папке данных в его команде, чужой процесс с тем же номером не трогается.
 */
export async function stopLeftovers(paths: StandPaths): Promise<void> {
  const run = await readRun(paths)
  if (run?.api && (await isAlive(run.api))) {
    process.kill(run.api.pid, 'SIGTERM')
    if (!(await gone(run.api, 20_000))) process.kill(run.api.pid, 'SIGKILL')
  }
  const pidFile = path.join(paths.data, POSTMASTER_PID)
  const text = await readFile(pidFile, 'utf8').catch((error) => {
    if (errorCode(error) === 'ENOENT') return ''
    throw error
  })
  const pid = Number(text.split('\n')[0])
  if (!Number.isSafeInteger(pid) || pid <= 1) return
  const command = await ps(pid, 'command')
  if (command.includes(` -D ${paths.data} `)) {
    const proc = await describeProcess(pid)
    // SIGINT — fast shutdown: PostgreSQL дописывает данные и закрывается чисто.
    process.kill(pid, 'SIGINT')
    if (!(await gone(proc, 120_000))) {
      throw new StandError(
        `База прошлого запуска ещё закрывается (процесс ${pid}). Повторите через минуту; не помогло — перезагрузите компьютер и повторите`,
      )
    }
  } else if (command.includes('postgres')) {
    // Чужой PostgreSQL с номером нашего: гасить его нельзя, а наш рядом с ним не запустится.
    throw new StandError(
      `Номер процесса базы стенда (${pid}) занят другим PostgreSQL на этом компьютере. Остановите его или перезагрузите компьютер и повторите`,
    )
  } else {
    // Номер процесса после перезагрузки достался другой программе: PostgreSQL принял бы её за
    // работающую базу и не запустился.
    await rm(pidFile, { force: true })
  }
}

async function gone(proc: StandProcess, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms
  while (await isAlive(proc)) {
    if (Date.now() > deadline) return false
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  return true
}

// ─── Удаление ────────────────────────────────────────────────────────────────────────────────

export interface DeletableStand {
  paths: StandPaths
  /** Диск и номер папки: по тому же пути может оказаться уже другая. */
  id: string
}

async function folderId(dir: string): Promise<string | null> {
  const info = await lstatOrNull(dir)
  return info && `${info.dev}:${info.ino}`
}

/** Проверяет, что папку можно удалить: её создал стенд, он остановлен, чужих файлов в ней нет. */
export async function checkDeletable(dir: string): Promise<DeletableStand> {
  const paths = await openStand(dir)
  const run = await runningStand(paths)
  if (run) throw alreadyRunning(run)
  const foreign = (await readdir(paths.root)).filter((name) => !OWN_ENTRIES.includes(name))
  if (foreign.length > 0) {
    throw new StandError(
      `В папке ${paths.root} есть файлы, которые создал не стенд (${foreign.length}). Переложите их и повторите: стенд удаляет только своё`,
    )
  }
  const id = await folderId(paths.root)
  if (id === null) throw new StandError(`Папки ${paths.root} уже нет`)
  return { paths, id }
}

/**
 * Удаляет стенд: только свои файлы по именам, потом пустую папку. `confirmed` — папка, которую
 * показали человеку. Пока он отвечал, а база закрывалась, по этому пути могла оказаться другая
 * папка: проверки повторяются прямо перед удалением, номер папки — перед каждым файлом.
 */
export async function deleteStand(dir: string, confirmed?: DeletableStand): Promise<void> {
  const { id } = confirmed ?? (await checkDeletable(dir))
  const sameFolder = (now: string | null) => {
    if (now !== id) {
      throw new StandError(`Папку ${dir} за это время подменили: удаление остановлено`)
    }
  }
  const before = await checkDeletable(dir)
  sameFolder(before.id)
  await stopLeftovers(before.paths)
  const { paths, id: now } = await checkDeletable(dir)
  sameFolder(now)
  // Признак стенда — последним: прерванное удаление можно повторить.
  for (const name of OWN_ENTRIES) {
    sameFolder(await folderId(paths.root))
    await rm(path.join(paths.root, name), { recursive: true, force: true })
  }
  await rmdir(paths.root)
}
