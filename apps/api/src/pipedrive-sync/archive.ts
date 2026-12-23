import { createReadStream, createWriteStream } from 'node:fs'
import { chmod, lstat, mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

// Архив первичной загрузки (тикет crm-pipedrive-sync/15; spec.md, «Первичная загрузка»): шаг 1 —
// списки Pipedrive как пришли из API, по файлу `<список>.jsonl` на список (одна запись — одна
// строка JSON) в папке запуска `PIPEDRIVE_SYNC_ARCHIVE_DIR/<дата>/`. Запись в CRM (load.ts) идёт
// только из архива.
//
// - Архив — персональные данные клиентов: папка запуска 0700, файлы 0600; токена в файлах нет
//   (строка с ним заменяется — Pipedrive токен не возвращает, это предохранитель).
// - Файл списка появляется только целым: сначала пишется скрытый `.<список>.jsonl.tmp`, потом
//   переименовывается. Есть файл — список выгружен; оборванная выгрузка оставляет только .tmp,
//   и следующий запуск выгружает список заново.
// - Папка запуска называется по дате (`2026-12-14`, второй запуск того же дня — `2026-12-14-2`)
//   и задаётся только именем этого вида: путь из аргументов не выходит из папки архива.
// - Папка архива и папка запуска — каталоги (не символические ссылки) текущего пользователя без
//   прав группы и остальных; иначе — ArchiveError, и в них ничего не пишется.

/** Списки архива в порядке выгрузки. */
export const ARCHIVE_LISTS = [
  'users',
  'pipelines',
  'stages',
  'activity_types',
  'products',
  'deal_fields',
  'person_fields',
  'organization_fields',
  // Поле меток сделок (тикет 24): варианты системного поля «Мітка» — справочник меток.
  'deal_labels',
  'organizations',
  'persons',
  'deals',
  // Лиды (тикет 17): активные пишутся сделками, архивные остаются только здесь.
  'leads',
  'archived_leads',
  'deal_products',
  'activities',
  'notes',
] as const

export type ArchiveList = (typeof ARCHIVE_LISTS)[number]

/** Имя папки запуска: дата и, если папка этого дня уже есть, номер. */
const RUN_NAME = /^\d{4}-\d{2}-\d{2}(-\d{1,3})?$/
/** Запусков одного дня самое большее. */
const MAX_RUNS_PER_DAY = 999

/** Права папки запуска и файлов архива: только владелец. */
export const ARCHIVE_DIR_MODE = 0o700
export const ARCHIVE_FILE_MODE = 0o600

/** Ошибка архива: без содержимого записей. */
export class ArchiveError extends Error {
  override name = 'ArchiveError'
}

/** Имя папки запуска — допустимое (дата или дата с номером)? */
export function isRunName(name: string): boolean {
  return RUN_NAME.test(name)
}

/** Папка запуска `name` внутри папки архива `root`; имя не того вида — ошибка. */
export function runDir(root: string, name: string): string {
  if (!isRunName(name)) {
    throw new ArchiveError(
      'Папка архива — имя вида 2026-12-14 или 2026-12-14-2 внутри PIPEDRIVE_SYNC_ARCHIVE_DIR',
    )
  }
  return join(root, name)
}

function listFile(root: string, run: string, list: ArchiveList): string {
  return join(runDir(root, run), `${list}.jsonl`)
}

const errorCode = (error: unknown) => (error as { code?: unknown } | null)?.code

/** Сведения о пути без перехода по символической ссылке; пути нет — null. */
async function lstatOrNull(path: string) {
  try {
    return await lstat(path)
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null
    throw error
  }
}

/**
 * Папка `path` есть и закрыта: каталог, не символическая ссылка, владелец — текущий
 * пользователь, у группы и остальных прав нет. Нет папки — false; не такая — ArchiveError
 * (`what` — какая папка, без пути: в нём бывает имя пользователя). Без `getuid` (Windows)
 * владелец и права не проверяются.
 */
async function privateDirExists(path: string, what: string): Promise<boolean> {
  const info = await lstatOrNull(path)
  if (info === null) return false
  const uid = process.getuid?.()
  // lstat: символическая ссылка — не каталог, даже если ведёт в каталог.
  if (
    !info.isDirectory() ||
    (uid !== undefined && (info.uid !== uid || (info.mode & 0o077) !== 0))
  ) {
    throw new ArchiveError(
      `${what}: нужен каталог (не ссылка) текущего пользователя с правами 0700 — архив не пишется в открытую папку`,
    )
  }
  return true
}

const ROOT_WHAT = 'Папка архива PIPEDRIVE_SYNC_ARCHIVE_DIR'

/** Папка архива: создаётся с правами 0700, если её нет; есть — проверяется. */
async function ensureRoot(root: string): Promise<void> {
  await mkdir(root, { recursive: true, mode: ARCHIVE_DIR_MODE })
  await privateDirExists(root, ROOT_WHAT)
}

/** Есть ли папка запуска `run` (и закрыта ли она и папка архива). */
export async function runExists(root: string, run: string): Promise<boolean> {
  const dir = runDir(root, run)
  if (!(await privateDirExists(root, ROOT_WHAT))) return false
  return privateDirExists(dir, `Папка архива ${run}`)
}

/**
 * Первое свободное имя `name(1)`, `name(2)`…: `create` создаёт его и отказывает с EEXIST, если
 * оно занято. Все заняты — null.
 */
async function createFirstFree(
  name: (n: number) => string,
  create: (candidate: string) => Promise<void>,
): Promise<string | null> {
  for (let n = 1; n <= MAX_RUNS_PER_DAY; n++) {
    const candidate = name(n)
    try {
      await create(candidate)
      return candidate
    } catch (error) {
      if (errorCode(error) !== 'EEXIST') throw error
    }
  }
  return null
}

/**
 * Новая папка запуска на дату `now` (UTC): `<дата>`, а если она уже есть — `<дата>-2`, `-3`…
 * Прежние архивы не перезаписываются. Папка архива создаётся с правами 0700, если её нет.
 */
export async function createRun(root: string, now: Date): Promise<string> {
  await ensureRoot(root)
  const date = now.toISOString().slice(0, 10)
  const name = await createFirstFree(
    (n) => (n === 1 ? date : `${date}-${n}`),
    async (candidate) => {
      await mkdir(join(root, candidate), { mode: ARCHIVE_DIR_MODE })
      // mode у mkdir урезает umask; права ставятся явно.
      await chmod(join(root, candidate), ARCHIVE_DIR_MODE)
    },
  )
  if (name === null) throw new ArchiveError(`За ${date} уже ${MAX_RUNS_PER_DAY} папок архива`)
  return name
}

/** Выгружен ли список `list` в запуске `run` (файл есть только целым). */
export async function hasList(root: string, run: string, list: ArchiveList): Promise<boolean> {
  return (await lstatOrNull(listFile(root, run, list)))?.isFile() === true
}

/**
 * Отпечаток списков запуска — размер и время файлов, без чтения: список выгрузили заново или
 * подменили — отпечаток другой, даже если записей столько же.
 */
export async function listsStamp(
  root: string,
  run: string,
  lists: readonly ArchiveList[],
): Promise<string> {
  const parts: string[] = []
  for (const list of lists) {
    const info = await lstatOrNull(listFile(root, run, list))
    parts.push(`${list} ${info ? `${info.size} ${info.mtimeMs}` : '—'}`)
  }
  return parts.join('; ')
}

/**
 * Пишет список целиком: строки JSON во временный файл 0600, затем переименование. Строка с
 * `secret` (токен API) пишется с `***` вместо него. Временный файл прошлого запуска удаляется,
 * новый создаётся только новым (`wx`): по символической ссылке запись не идёт.
 */
export async function writeList(
  root: string,
  run: string,
  list: ArchiveList,
  items: Iterable<unknown>,
  secret: string,
): Promise<void> {
  const file = listFile(root, run, list)
  const tmp = join(runDir(root, run), `.${list}.jsonl.tmp`)
  function* lines() {
    for (const item of items) {
      const line = JSON.stringify(item ?? null)
      yield `${secret && line.includes(secret) ? line.replaceAll(secret, '***') : line}\n`
    }
  }
  await rm(tmp, { force: true })
  await pipeline(
    Readable.from(lines()),
    createWriteStream(tmp, { flags: 'wx', mode: ARCHIVE_FILE_MODE }),
  )
  // mode у createWriteStream урезается umask.
  await chmod(tmp, ARCHIVE_FILE_MODE)
  await rename(tmp, file)
}

/** Строки файла списка с номерами, пустые пропущены; файла нет — null. */
async function listLines(
  root: string,
  run: string,
  list: ArchiveList,
): Promise<AsyncIterable<[number, string]> | null> {
  const file = listFile(root, run, list)
  if (!(await hasList(root, run, list))) return null
  const lines = createInterface({
    input: createReadStream(file),
    crlfDelay: Number.POSITIVE_INFINITY,
  })
  return (async function* () {
    let n = 0
    for await (const line of lines) {
      n += 1
      if (line.trim() !== '') yield [n, line] as [number, string]
    }
  })()
}

/** Записи списка по одной; файла нет — ни одной. Строка не JSON — ошибка с её номером, без текста. */
export async function* listItems(
  root: string,
  run: string,
  list: ArchiveList,
): AsyncGenerator<unknown> {
  for await (const [n, line] of (await listLines(root, run, list)) ?? []) {
    let item: unknown
    try {
      item = JSON.parse(line)
    } catch {
      throw new ArchiveError(`Архив ${run}/${list}.jsonl: строка ${n} — не JSON`)
    }
    yield item
  }
}

/** Список из архива; файла нет — null. */
export async function readList(
  root: string,
  run: string,
  list: ArchiveList,
): Promise<unknown[] | null> {
  if (!(await hasList(root, run, list))) return null
  const items: unknown[] = []
  for await (const item of listItems(root, run, list)) items.push(item)
  return items
}

/** Число записей списка — без чтения его в память; файла нет — 0. */
export async function countList(root: string, run: string, list: ArchiveList): Promise<number> {
  const lines = await listLines(root, run, list)
  let count = 0
  if (lines !== null) for await (const _ of lines) count += 1
  return count
}

/**
 * Пишет итог загрузки из папки `run` в папку архива с правами 0600: `load-<папка>.md`, а если
 * он уже есть (продолжение, повтор `--from-archive`) — `load-<папка>.2.md`, `.3`…: прежние итоги
 * не перезаписываются. Возвращает путь.
 */
export async function writeLoadReport(root: string, run: string, text: string): Promise<string> {
  if (!isRunName(run)) throw new ArchiveError('Недопустимое имя папки запуска')
  await ensureRoot(root)
  const file = await createFirstFree(
    (n) => join(root, n === 1 ? `load-${run}.md` : `load-${run}.${n}.md`),
    async (candidate) => {
      await writeFile(candidate, text, { mode: ARCHIVE_FILE_MODE, flag: 'wx' })
      // mode у writeFile урезает umask; права ставятся явно.
      await chmod(candidate, ARCHIVE_FILE_MODE)
    },
  )
  if (file === null) throw new ArchiveError(`Итогов папки ${run} уже ${MAX_RUNS_PER_DAY}`)
  return file
}
