import { createReadStream, createWriteStream } from 'node:fs'
import { chmod, mkdir, rename, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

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
  'organizations',
  'persons',
  'deals',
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

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch (error) {
    if ((error as { code?: unknown }).code === 'ENOENT') return false
    throw error
  }
}

/** Есть ли папка запуска `run`. */
export async function runExists(root: string, run: string): Promise<boolean> {
  return exists(runDir(root, run))
}

/**
 * Новая папка запуска на дату `now` (UTC): `<дата>`, а если она уже есть — `<дата>-2`, `-3`…
 * Прежние архивы не перезаписываются. Папка архива создаётся с правами 0700, если её нет.
 */
export async function createRun(root: string, now: Date): Promise<string> {
  await mkdir(root, { recursive: true, mode: ARCHIVE_DIR_MODE })
  const date = now.toISOString().slice(0, 10)
  for (let n = 1; n <= MAX_RUNS_PER_DAY; n++) {
    const name = n === 1 ? date : `${date}-${n}`
    try {
      await mkdir(join(root, name), { mode: ARCHIVE_DIR_MODE })
    } catch (error) {
      if ((error as { code?: unknown }).code === 'EEXIST') continue
      throw error
    }
    // mode у mkdir урезает umask; права ставятся явно.
    await chmod(join(root, name), ARCHIVE_DIR_MODE)
    return name
  }
  throw new ArchiveError(`За ${date} уже ${MAX_RUNS_PER_DAY} папок архива`)
}

/** Выгружен ли список `list` в запуске `run` (файл есть только целым). */
export async function hasList(root: string, run: string, list: ArchiveList): Promise<boolean> {
  return exists(listFile(root, run, list))
}

/**
 * Пишет список целиком: строки JSON во временный файл 0600, затем переименование. Строка с
 * `secret` (токен API) пишется с `***` вместо него.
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
  const out = createWriteStream(tmp, { flags: 'w', mode: ARCHIVE_FILE_MODE })
  const finished = new Promise<void>((resolve, reject) => {
    out.on('finish', resolve)
    out.on('error', reject)
  })
  for (const item of items) {
    let line = JSON.stringify(item ?? null)
    if (secret && line.includes(secret)) line = line.replaceAll(secret, '***')
    if (!out.write(`${line}\n`)) {
      await new Promise<void>((resolve, reject) => {
        out.once('drain', resolve)
        out.once('error', reject)
      })
    }
  }
  out.end()
  await finished
  // mode у createWriteStream действует только при создании и урезается umask.
  await chmod(tmp, ARCHIVE_FILE_MODE)
  await rename(tmp, file)
}

/** Список из архива; файла нет — null. Строка не JSON — ошибка с номером строки, без текста. */
export async function readList(
  root: string,
  run: string,
  list: ArchiveList,
): Promise<unknown[] | null> {
  const file = listFile(root, run, list)
  if (!(await exists(file))) return null
  const items: unknown[] = []
  const lines = createInterface({
    input: createReadStream(file),
    crlfDelay: Number.POSITIVE_INFINITY,
  })
  let n = 0
  for await (const line of lines) {
    n += 1
    if (line.trim() === '') continue
    try {
      items.push(JSON.parse(line))
    } catch {
      throw new ArchiveError(`Архив ${run}/${list}.jsonl: строка ${n} — не JSON`)
    }
  }
  return items
}

/**
 * Пишет итог загрузки из папки `run` в папку архива с правами 0600: `load-<папка>.md`, а если
 * он уже есть (продолжение, повтор `--from-archive`) — `load-<папка>.2.md`, `.3`…: прежние итоги
 * не перезаписываются. Возвращает путь.
 */
export async function writeLoadReport(root: string, run: string, text: string): Promise<string> {
  if (!isRunName(run)) throw new ArchiveError('Недопустимое имя папки запуска')
  await mkdir(root, { recursive: true, mode: ARCHIVE_DIR_MODE })
  for (let n = 1; n <= MAX_RUNS_PER_DAY; n++) {
    const file = join(root, n === 1 ? `load-${run}.md` : `load-${run}.${n}.md`)
    try {
      await writeFile(file, text, { mode: ARCHIVE_FILE_MODE, flag: 'wx' })
    } catch (error) {
      if ((error as { code?: unknown }).code === 'EEXIST') continue
      throw error
    }
    // mode у writeFile урезает umask; права ставятся явно.
    await chmod(file, ARCHIVE_FILE_MODE)
    return file
  }
  throw new ArchiveError(`Итогов папки ${run} уже ${MAX_RUNS_PER_DAY}`)
}
