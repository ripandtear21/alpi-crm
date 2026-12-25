import { constants, createReadStream, createWriteStream } from 'node:fs'
import {
  appendFile,
  chmod,
  copyFile,
  lstat,
  mkdir,
  open,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { parseJsonWithoutNul } from '@alpi/shared'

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
// - Списки пишутся и читаются записью за записью (тикет 31): сделок со всеми полями — около 2 ГБ, в
//   памяти загрузки им не место. Целиком (readList) читаются только короткие.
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
  // Поле меток персон (тикет 36): названия меток контакта. В архивах, снятых раньше, списка нет.
  'person_labels',
  // Поля задач (тикет 38): из них — варианты важности. В архивах, снятых раньше, списка нет.
  'activity_fields',
  'organizations',
  'persons',
  'deals',
  // Лиды (тикет 17): активные пишутся сделками, архивные остаются только здесь.
  'leads',
  'archived_leads',
  'deal_products',
  // Участники (тикет 36): строка на сделку, только номера (deal-participants.ts). Список растёт по
  // мере выгрузки: на каждую сделку — свой запрос.
  'deal_participants',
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

/** Строк в одном куске записи файла, знаков: по строке на обращение к диску — долго. */
const WRITE_CHUNK = 64 * 1024

/** Записи `items` строками JSON, кусками; `secret` заменён на `***`. `count` — сколько уже отдано. */
function jsonLines(items: Iterable<unknown> | AsyncIterable<unknown>, secret: string) {
  let count = 0
  async function* chunks() {
    let chunk = ''
    for await (const item of items) {
      const line = JSON.stringify(item ?? null)
      chunk += `${secret && line.includes(secret) ? line.replaceAll(secret, '***') : line}\n`
      count += 1
      if (chunk.length < WRITE_CHUNK) continue
      yield chunk
      chunk = ''
    }
    if (chunk !== '') yield chunk
  }
  return { chunks, count: () => count }
}

/**
 * Дописывает `items` в новый временный файл списка и ставит его на место списка. До
 * переименования списка с этими записями нет: источник или диск отказал посередине — остаётся
 * прежний файл (или никакого). `flush` — данные на диске раньше имени: после сбоя питания короткий
 * файл не примут за целый. Возвращает число записей.
 */
async function replaceList(
  root: string,
  run: string,
  list: ArchiveList,
  items: Iterable<unknown> | AsyncIterable<unknown>,
  secret: string,
  prepare: (tmp: string) => Promise<string>,
): Promise<number> {
  const tmp = join(runDir(root, run), `.${list}.jsonl.tmp`)
  // Временный файл прошлого запуска удаляется, новый создаётся только новым (`wx`, COPYFILE_EXCL):
  // по символической ссылке запись не идёт.
  await rm(tmp, { force: true })
  const flags = await prepare(tmp)
  const lines = jsonLines(items, secret)
  await pipeline(
    Readable.from(lines.chunks()),
    createWriteStream(tmp, { flags, mode: ARCHIVE_FILE_MODE, flush: true }),
  )
  // mode у createWriteStream урезается umask.
  await chmod(tmp, ARCHIVE_FILE_MODE)
  await rename(tmp, listFile(root, run, list))
  return lines.count()
}

/**
 * Пишет список целиком, запись за записью по мере чтения источника: строки JSON во временный файл
 * 0600, затем переименование. Строка с `secret` (токен API) пишется с `***` вместо него.
 */
export function writeList(
  root: string,
  run: string,
  list: ArchiveList,
  items: Iterable<unknown> | AsyncIterable<unknown>,
  secret: string,
): Promise<number> {
  return replaceList(root, run, list, items, secret, async () => 'wx')
}

/**
 * Дописывает записи в конец выгруженного списка: копия файла, записи, переименование — список и
 * здесь меняется целиком. Возвращает число дописанных записей.
 */
export function appendList(
  root: string,
  run: string,
  list: ArchiveList,
  items: Iterable<unknown> | AsyncIterable<unknown>,
  secret: string,
): Promise<number> {
  return replaceList(root, run, list, items, secret, async (tmp) => {
    // FICLONE: на APFS и подобных копия мгновенна и места не занимает.
    await copyFile(
      listFile(root, run, list),
      tmp,
      constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE,
    )
    await endLine(tmp)
    return 'a'
  })
}

/**
 * Дописывает записи прямо в файл списка, без копии: сделок — гигабайты. Только для временных файлов ночной
 * сверки (reconcile-files.ts): обрыв оставил бы файл с частью записей, но она такой файл не дочитывает.
 */
export async function extendList(
  root: string,
  run: string,
  list: ArchiveList,
  items: Iterable<unknown> | AsyncIterable<unknown>,
  secret: string,
): Promise<number> {
  const lines = jsonLines(items, secret)
  for await (const chunk of lines.chunks()) await appendFile(listFile(root, run, list), chunk)
  return lines.count()
}

/** Удаляет файл списка. */
export const removeList = (root: string, run: string, list: ArchiveList): Promise<void> =>
  rm(listFile(root, run, list), { force: true })

/** Последняя строка файла закончена: дописанное начнётся с новой. */
async function endLine(path: string): Promise<void> {
  const file = await open(path, 'r+')
  try {
    const { size } = await file.stat()
    if (size === 0) return
    const last = Buffer.alloc(1)
    await file.read(last, 0, 1, size - 1)
    if (last[0] !== NEW_LINE) await file.write('\n', size)
  } finally {
    await file.close()
  }
}

const NEW_LINE = 10

/** Строка файла списка: номер с 1, текст, место в файле в байтах. */
interface Line {
  n: number
  text: string
  start: number
  size: number
}

/**
 * Строки файла списка, пустые пропущены; файла нет — ни одной. Файл читается по мере обхода и
 * закрывается, когда обход брошен. Строку заканчивает только `\n`: `readline` рвал бы её и на
 * U+2028, который JSON в тексте не экранирует.
 */
async function* listLines(root: string, run: string, list: ArchiveList): AsyncGenerator<Line> {
  if (!(await hasList(root, run, list))) return
  let n = 0
  /** Начало строки, конец которой ещё не прочитан, и её место в файле. */
  let rest: Buffer[] = []
  let start = 0
  const line = (bytes: Buffer): Line => {
    n += 1
    return { n, text: bytes.toString('utf8'), start, size: bytes.length }
  }
  for await (const chunk of createReadStream(listFile(root, run, list)) as AsyncIterable<Buffer>) {
    let from = 0
    for (let end = chunk.indexOf(NEW_LINE); end !== -1; end = chunk.indexOf(NEW_LINE, from)) {
      const tail = chunk.subarray(from, end)
      const found = line(rest.length > 0 ? Buffer.concat([...rest, tail]) : tail)
      rest = []
      from = end + 1
      start += found.size + 1
      if (found.text.trim() !== '') yield found
    }
    if (from < chunk.length) rest.push(chunk.subarray(from))
  }
  if (rest.length === 0) return
  const last = line(Buffer.concat(rest))
  if (last.text.trim() !== '') yield last
}

function parseLine(run: string, list: ArchiveList, { n, text }: Line): unknown {
  try {
    // Архив, выгруженный до тикета crm-build/43, хранит и символ с кодом 0: база его не примет.
    return parseJsonWithoutNul(text)
  } catch {
    throw new ArchiveError(`Архив ${run}/${list}.jsonl: строка ${n} — не JSON`)
  }
}

/** id записи из начала строки, без разбора JSON; первое поле — не id: null. */
function lineId(text: string): number | null {
  const found = /^\{"id":(\d{1,15})[,}]/.exec(text)
  return found ? Number(found[1]) : null
}

/**
 * Записи списка по одной, без первых `skip`; файла нет — ни одной. Строка не JSON — ошибка с её
 * номером, без текста. `only` — остальные записи можно не отдавать: строки, чей id видно в начале, не
 * разбираются. Разбор — почти всё время чтения.
 */
export async function* listItems(
  root: string,
  run: string,
  list: ArchiveList,
  skip = 0,
  only?: ReadonlySet<number>,
): AsyncGenerator<unknown> {
  let passed = 0
  for await (const line of listLines(root, run, list)) {
    passed += 1
    if (passed <= skip) continue
    const id = only ? lineId(line.text) : null
    if (id === null || only?.has(id)) yield parseLine(run, list, line)
  }
}

/** Записи списка по ключу: читает их из файла, в памяти — только места строк. */
export type ListLookup = (keys: ReadonlySet<number>) => Promise<unknown[]>

/**
 * Указатель списка по ключу записи (`keyOf`; null — запись не ищут). Записи отдаются в порядке
 * файла. Список заменили — указатель строится заново.
 */
export async function lookupList(
  root: string,
  run: string,
  list: ArchiveList,
  keyOf: (item: unknown) => number | null,
): Promise<ListLookup> {
  /** Ключ → номер строки, её начало и длина, подряд. */
  const places = new Map<number, number[]>()
  for await (const line of listLines(root, run, list)) {
    const key = keyOf(parseLine(run, list, line))
    if (key === null) continue
    const known = places.get(key)
    if (known) known.push(line.n, line.start, line.size)
    else places.set(key, [line.n, line.start, line.size])
  }
  return async (keys) => {
    const found: Omit<Line, 'text'>[] = []
    for (const key of keys) {
      const place = places.get(key) ?? []
      for (let i = 0; i < place.length; i += 3) {
        found.push({ n: place[i] ?? 0, start: place[i + 1] ?? 0, size: place[i + 2] ?? 0 })
      }
    }
    if (found.length === 0) return []
    found.sort((a, b) => a.start - b.start)
    const file = await open(listFile(root, run, list), 'r')
    try {
      const items: unknown[] = []
      for (const { n, start, size } of found) {
        const bytes = Buffer.alloc(size)
        await file.read(bytes, 0, size, start)
        items.push(parseLine(run, list, { n, start, size, text: bytes.toString('utf8') }))
      }
      return items
    } finally {
      await file.close()
    }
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
  let count = 0
  for await (const _ of listLines(root, run, list)) count += 1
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
