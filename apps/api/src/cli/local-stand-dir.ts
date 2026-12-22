// Папка локального стенда (тикет crm-pipedrive-sync/30; команды — local-stand.ts): где её можно
// держать, права, секреты, замок «стенд запущен» и удаление.
//
//   stand.json    — признак «эту папку создал стенд»: без него стенд папку не займёт и не удалит
//   secrets.json  — пароли базы и ключ подписи cookie (0600), создаются случайно один раз
//   run.json      — работающий стенд: процессы и порты; пишет local-stand-server.ts
//   stand.log     — журнал PostgreSQL и API последнего запуска
//   data/ files/ archive/ — база, файлы CRM, архив выгрузки Pipedrive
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
  SECRETS,
  `${SECRETS}.tmp`,
  '.DS_Store',
  MARKER,
]

/** Папки в домашней, которые macOS или приложения держат в облаке. */
const CLOUD_DIRS = [
  'Library/Mobile Documents',
  'Library/CloudStorage',
  'Desktop',
  'Documents',
  'Dropbox',
  'Google Drive',
  'OneDrive',
]

export interface StandPaths {
  root: string
  data: string
  files: string
  archive: string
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
  const lower = (text: string) => text.toLowerCase()
  const cloud = CLOUD_DIRS.map((name) => path.join(realHome, name)).find((root) =>
    selfAndParents(real).some((above) => lower(above) === lower(root)),
  )
  if (cloud) {
    throw new StandError(
      `Папка стенда ${real} лежит в ${cloud}: её может скопировать облако. Выберите другое место`,
    )
  }
  return real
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
  for (const sub of [paths.data, paths.files, paths.archive]) {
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
  for (const sub of [paths.files, paths.archive]) {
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

/** Поле процесса из `ps`; процесса нет — пусто. */
async function ps(pid: number, field: 'lstart' | 'command'): Promise<string> {
  try {
    const { stdout } = await promisify(execFile)(
      'ps',
      ['-ww', '-o', `${field}=`, '-p', String(pid)],
      { env: { PATH: process.env.PATH, LC_ALL: 'C', TZ: 'UTC' } },
    )
    return stdout.trim()
  } catch {
    return ''
  }
}

export async function describeProcess(pid: number): Promise<StandProcess> {
  return { pid, started: await ps(pid, 'lstart') }
}

async function isAlive(proc: StandProcess): Promise<boolean> {
  return proc.started !== '' && (await ps(proc.pid, 'lstart')) === proc.started
}

async function readRun(paths: StandPaths): Promise<StandRun | null> {
  try {
    return JSON.parse(await readFile(path.join(paths.root, RUN), 'utf8')) as StandRun
  } catch {
    return null
  }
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
  const pid = Number((await readFile(pidFile, 'utf8').catch(() => '')).split('\n')[0])
  if (!Number.isSafeInteger(pid) || pid <= 1) return
  const command = await ps(pid, 'command')
  if (command.includes(` -D ${paths.data} `)) {
    const proc = await describeProcess(pid)
    // SIGINT — fast shutdown: PostgreSQL дописывает данные и закрывается чисто.
    process.kill(pid, 'SIGINT')
    if (!(await gone(proc, 120_000))) {
      throw new StandError(
        `База прошлого запуска ещё закрывается (процесс ${pid}). Повторите через минуту`,
      )
    }
  } else if (!command.includes('postgres')) {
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

/** Проверяет, что папку можно удалить: её создал стенд, он остановлен, чужих файлов в ней нет. */
export async function checkDeletable(dir: string): Promise<StandPaths> {
  const paths = await openStand(dir)
  const run = await runningStand(paths)
  if (run) throw alreadyRunning(run)
  const foreign = (await readdir(paths.root)).filter((name) => !OWN_ENTRIES.includes(name))
  if (foreign.length > 0) {
    throw new StandError(
      `В папке ${paths.root} есть файлы, которые создал не стенд (${foreign.length}). Переложите их и повторите: стенд удаляет только своё`,
    )
  }
  return paths
}

/** Удаляет стенд: только свои файлы по именам, потом пустую папку. */
export async function deleteStand(dir: string): Promise<void> {
  const paths = await checkDeletable(dir)
  await stopLeftovers(paths)
  // Признак стенда — последним: прерванное удаление можно повторить.
  for (const name of OWN_ENTRIES) {
    await rm(path.join(paths.root, name), { recursive: true, force: true })
  }
  await rmdir(paths.root)
}
