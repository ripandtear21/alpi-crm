import { rmSync } from 'node:fs'
import { mkdtemp, readdir, rm, statfs } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Database } from '@alpi/db'
import { type Kysely, sql } from 'kysely'
import { DEFAULT_PIPEDRIVE_MIN_FREE_MB } from '../config.ts'
import {
  ArchiveError,
  type ArchiveList,
  createRun,
  extendList,
  hasList,
  type ListLookup,
  listsStamp,
  lookupList,
  removeList,
} from './archive.ts'
import { defaultProjectId } from './contacts.ts'
import { LONG_LISTS, recordId } from './entities.ts'
import { CUSTOM_FIELDS_KEY } from './fields.ts'
import { DISK_ENTITY, NO_DISK_SPACE } from './issues.ts'
import { raiseIssue, resolveIssue } from './links.ts'
import { type ArchiveOptions, type LoadArchive, loadArchive } from './load-archive.ts'

// Временные файлы ночной сверки (тикет crm-pipedrive-sync/40): длинные списки Pipedrive лежат в них, а не в
// памяти, и читаются по записи — тем же архивом, что у загрузки (load-archive.ts).
//
// - Сделки, контакты и организации лежат дважды: целиком и без пользовательских полей. Сверка проходит
//   сделки больше десяти раз, а сами поля нужны трём проходам; разбор JSON — почти всё время чтения.
// - Это данные клиентов: папка 0700, файлы 0600, содержимое в журнал не пишется. Папка своя у каждого
//   запуска (mkdtemp), поэтому две сверки не читают одну.
// - Папка удаляется после сверки, после ошибки и при остановке процесса сигналом. Процесс убили сразу — её
//   удаляет следующий запуск: вызывают withReconcileFiles под блокировкой синхронизации, и другой живой
//   сверки этой базы нет. Чья папка, говорит её имя (filesPrefix).
// - Файл пропал или стал другим не нами — ошибка до чтения: по обрезанному списку живые записи ушли бы в
//   корзину.
// - Места на диске остаётся не меньше предела — проверяется в начале и на каждой странице выгрузки. Не
//   хватило — проблема NO_DISK_SPACE в статусе; следующая удачная сверка её снимает. Все файлы пишутся до
//   первой записи в CRM.

const MB = 1024 * 1024
const FOLDER = 'alpi-pipedrive-reconcile-'

export interface DiskOptions {
  /** Сколько места оставлять на диске, МБ (PIPEDRIVE_SYNC_MIN_FREE_MB). */
  minFreeMb?: number | undefined
  /** Свободное место на диске папки, байт; подменяется в тестах. */
  freeBytes?: (dir: string) => Promise<number>
}

/** Списки записей с `custom_fields`: у них есть и короткий файл. */
const WITH_CUSTOM: ReadonlySet<ArchiveList> = new Set(['deals', 'persons', 'organizations'])
/** Запись без `custom_fields`: в файл поле undefined не пишется. */
const withoutCustom = (raw: unknown) =>
  typeof raw === 'object' && raw !== null ? { ...raw, [CUSTOM_FIELDS_KEY]: undefined } : raw

interface FilesOptions extends DiskOptions {
  db: Kysely<Database>
  now: () => Date
  log: (message: string) => void
}

export interface ReconcileFiles {
  /** Длинные списки Pipedrive. */
  lists: LoadArchive
  /** Запомнить запись, прочитанную по id; `raw` null — её в Pipedrive нет. */
  keepAnswer(entity: 'contact' | 'deal', id: number, raw: unknown): Promise<void>
  /** Прочитанное по id; не читали — undefined. */
  answer(entity: 'contact' | 'deal', id: number): Promise<unknown>
  /** Файлы остальных списков удалить: дальше эти списки пустые. */
  dropExcept(keep: ReadonlySet<ArchiveList>): Promise<void>
}

class NoDiskSpace extends Error {
  override name = 'NoDiskSpace'
}

const diskFull = (error: unknown) =>
  error instanceof NoDiskSpace || (error as { code?: unknown } | null)?.code === 'ENOSPC'

async function freeOnDisk(dir: string): Promise<number> {
  const { bavail, bsize } = await statfs(dir)
  return bavail * bsize
}

/**
 * Начало имени папки сверки этой базы: id проекта по умолчанию и номер базы в PostgreSQL. Одного id мало: у
 * копии базы на том же сервере он тот же.
 */
export async function filesPrefix(db: Kysely<Database>): Promise<string> {
  const { rows } = await sql<{ oid: string }>`
    select oid::text as oid from pg_database where datname = current_database()
  `.execute(db)
  return `${FOLDER}${await defaultProjectId(db)}-${rows[0]?.oid}-`
}

/** Выполняет `fn` с пустой папкой временных файлов; потом папки нет, чем бы `fn` ни кончилась. */
export async function withReconcileFiles<T>(
  opts: FilesOptions,
  fn: (files: ReconcileFiles) => Promise<T>,
): Promise<T> {
  const issue = {
    entity: DISK_ENTITY,
    pipedriveId: 'reconcile',
    projectId: null,
    code: NO_DISK_SPACE,
  }
  const prefix = await filesPrefix(opts.db)
  await removeLeftovers(prefix, opts.log)
  try {
    const root = await mkdtemp(join(tmpdir(), prefix))
    const forget = removeOnSignal(root)
    try {
      const result = await fn(await openFiles(opts, root))
      await resolveIssue(opts.db, issue)
      return result
    } finally {
      await rm(root, { recursive: true, force: true, maxRetries: 3 }).finally(forget)
    }
  } catch (error) {
    if (!diskFull(error)) throw error
    await raiseIssue(opts.db, { ...issue, blocking: false })
    const left = error instanceof NoDiskSpace ? `: ${error.message}` : ''
    throw new ArchiveError(
      `На диске не хватает места для временных файлов сверки${left}. Сделки, контакты и задачи в CRM не менялись; освободите место`,
    )
  }
}

/** Папки прошлых сверок этой базы, которые убили раньше, чем они за собой убрали. */
async function removeLeftovers(prefix: string, log: (message: string) => void): Promise<void> {
  for (const name of await readdir(tmpdir())) {
    if (!name.startsWith(prefix)) continue
    try {
      await rm(join(tmpdir(), name), { recursive: true, force: true })
      log('Удалены временные файлы прерванной сверки Pipedrive')
    } catch {
      log(`Временная папка прошлой сверки не удалена: ${name} — удалите её вручную`)
    }
  }
}

const SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const

/**
 * Удаляет папку `dir`, как только процесс останавливают: ждать конца сверки нельзя, на остановку сервера
 * даётся меньше минуты. Сверка дальше не найдёт файла и закончится ошибкой. Возвращает отмену.
 */
export function removeOnSignal(dir: string): () => void {
  const remove = () => rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  const handlers = SIGNALS.map((signal) => {
    const handler = () => {
      remove()
      // Других обработчиков нет (команда reconcile) — сигнал останавливает процесс, как без нашего.
      if (process.listenerCount(signal) === 0) process.kill(process.pid, signal)
    }
    process.once(signal, handler)
    return [signal, handler] as const
  })
  process.once('exit', remove)
  return () => {
    for (const [signal, handler] of handlers) process.off(signal, handler)
    process.off('exit', remove)
  }
}

async function openFiles(opts: FilesOptions, root: string): Promise<ReconcileFiles> {
  const min = opts.minFreeMb ?? DEFAULT_PIPEDRIVE_MIN_FREE_MB
  const freeBytes = opts.freeBytes ?? freeOnDisk
  const checkDisk = async () => {
    const free = Math.floor((await freeBytes(root)) / MB)
    if (free < min) throw new NoDiskSpace(`свободно ${free} МБ, нужно оставить ${min} МБ`)
  }
  await checkDisk()
  const folder = async (onPage: ArchiveOptions['onPage']) => {
    const run = await createRun(root, opts.now())
    return { run, archive: loadArchive(root, run, '', { append: extendList, onPage }) }
  }
  const short = await folder(undefined)
  const briefs = checkedLists(short.archive, root, short.run)
  const full = await folder(async (list, items) => {
    await checkDisk()
    if (WITH_CUSTOM.has(list)) await briefs.archive.extend(list, items.map(withoutCustom))
  })
  const lists = checkedLists(full.archive, root, full.run)

  // Прочитанное по id: удалённых в Pipedrive бывает много, а ответ о сделке — килобайты.
  const answers = await folder(checkDisk)
  const listOf = { contact: 'persons', deal: 'deals' } as const
  const missing = { contact: new Set<number>(), deal: new Set<number>() }
  const kept = { contact: new Set<number>(), deal: new Set<number>() }
  const lookups = new Map<string, Promise<ListLookup>>()
  return {
    lists: {
      ...lists.archive,
      brief: (list) => (WITH_CUSTOM.has(list) ? briefs : lists).archive.items(list, 0),
    },
    async keepAnswer(entity, id, raw) {
      if (raw === null) {
        missing[entity].add(id)
        return
      }
      await answers.archive.extend(listOf[entity], [raw])
      kept[entity].add(id)
      lookups.delete(entity)
    },
    async answer(entity, id) {
      if (missing[entity].has(id)) return null
      if (!kept[entity].has(id)) return undefined
      const lookup = lookups.get(entity) ?? lookupList(root, answers.run, listOf[entity], recordId)
      lookups.set(entity, lookup)
      return (await (await lookup)(new Set([id])))[0]
    },
    async dropExcept(keep) {
      for (const list of LONG_LISTS) {
        if (keep.has(list)) continue
        await lists.drop(list)
        await briefs.drop(list)
      }
    },
  }
}

/** Архив `archive`, который читает только свои целые файлы; `drop` — списка дальше нет. */
function checkedLists(archive: LoadArchive, root: string, run: string) {
  /** Размер и время файла после нашей записи; null — список отпущен. */
  const written = new Map<ArchiveList, string | null>()
  const stamp = (list: ArchiveList) => listsStamp(root, run, [list])
  const check = async (list: ArchiveList) => {
    // Файла ещё не было: первая дозапись его создаст.
    if (!written.has(list) && !(await hasList(root, run, list))) return
    if (written.get(list) === (await stamp(list))) return
    throw new ArchiveError(
      `Временный файл списка ${list} пропал или изменился: сверка остановлена, по нему ничего не удаляется`,
    )
  }
  const checked: LoadArchive = {
    ...archive,
    async *items(list, skip, only) {
      if (written.get(list) === null) return
      await check(list)
      yield* archive.items(list, skip, only)
      await check(list)
    },
    count: async (list) => (written.get(list) === null ? 0 : archive.count(list)),
    async dealLines() {
      await check('deal_products')
      const lookup = await archive.dealLines()
      return async (deals) => {
        await check('deal_products')
        return lookup(deals)
      }
    },
    async fetch(list, def, client, ctx) {
      const count = await archive.fetch(list, def, client, ctx)
      written.set(list, await stamp(list))
      return count
    },
    async extend(list, items) {
      await check(list)
      await archive.extend(list, items)
      written.set(list, await stamp(list))
    },
  }
  return {
    archive: checked,
    async drop(list: ArchiveList) {
      written.set(list, null)
      await removeList(root, run, list)
    },
  }
}
