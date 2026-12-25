// Синхронизация с Pipedrive (эпик crm-pipedrive-sync): одна команда, подкоманды — в таблице
// COMMANDS. Следующие тикеты добавляют свои строки (load, poll, …).
//
//   pnpm --filter @alpi/api pipedrive-sync probe [--max-tokens 100000]
//
// probe (тикет 05) — пробный прогон: только GET к Pipedrive, отчёт `probe-<дата>-<время UTC>.md` в
// папку архива (PIPEDRIVE_SYNC_ARCHIVE_DIR, по умолчанию `.pipedrive-sync/` в корне репозитория —
// она в .gitignore) и его итог в выводе; пока идёт — посчитанное в таком же файле `.partial.md`.
// Задан DATABASE_URL — рядом с воронками стоят их маршруты, базу probe только читает (тикет 32).
// Инструкция — docs/setup/pipedrive-sync.md.
//
// Токен — только из переменной окружения PIPEDRIVE_API_TOKEN: нет ни аргумента, ни значения по
// умолчанию; в вывод, в отчёт и в текст ошибок он не попадает.
//
// Подкоманда, которая пишет в базу, подключается ролью приложения (DATABASE_URL) и до первой
// транзакции синхронизации вызывает assertRestrictedRole (как cli/pipedrive-filters.ts):
// withSyncProject роль сам не проверяет.
//
//   pnpm --filter @alpi/api pipedrive-sync load --project alpi=<id> --project franch=<id>
//     [--entities deal,task] [--dry-run] [--from-archive 2026-12-14]
//   pnpm --filter @alpi/api pipedrive-sync route set <id воронки> <код проекта> [<код воронки>]
//   pnpm --filter @alpi/api pipedrive-sync route unset|skip|unskip <id воронки>
//   pnpm --filter @alpi/api pipedrive-sync route list
//
// load (тикет 15) — первичная загрузка (pipedrive-sync/load.ts): архив в
// PIPEDRIVE_SYNC_ARCHIVE_DIR/<дата>/, запись, досвязывание, итог `load-<дата>.md` и в вывод.
// Данные пишет роль приложения (DATABASE_URL); зеркало проектов ставит служебная роль
// (MIGRATION_DATABASE_URL, как project-preset): без неё load не стартует. route (тикет 07) —
// маршруты воронок Pipedrive в проекты и воронки, которые решено не переносить (skip, тикет 31).
//
//   pnpm --filter @alpi/api pipedrive-sync view-settings [--dry-run]
//
// view-settings (тикет 26) — разовый шаг после load (pipedrive-sync/view-settings.ts): язык и
// формат пользователям, настройки вида владельцу токена; уже заданное в CRM не перезаписывается.
// Итог и «не перенесено» — в вывод.
//
//   pnpm --filter @alpi/api pipedrive-sync reconcile [--confirm-deletions]
//
// reconcile (тикет 39) — та же полная сверка, что по расписанию ночью (pipedrive-sync/reconcile.ts).
// --confirm-deletions — человек подтвердил, что в Pipedrive и правда удалили много записей: без него
// сверка массовое удаление пропускает.

import { realpathSync } from 'node:fs'
import { chmod, mkdir, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { analyzeDatabase, assertRestrictedRole, createDb, type Database } from '@alpi/db'
import type { Kysely } from 'kysely'
import { MIN_FREE_MB_WRONG, readMinFreeMb } from '../config.ts'
import { createPipedriveClient, PipedriveError } from '../pipedrive-filters/client.ts'
import { ArchiveError, isRunName, writeLoadReport } from '../pipedrive-sync/archive.ts'
import {
  guardRepeatedPages,
  isLoadEntity,
  LOAD_ENTITIES,
  LOAD_MAX_PAGES,
  type LoadEntity,
} from '../pipedrive-sync/entities.ts'
import {
  LoadError,
  type LoadProject,
  loadFailures,
  loadReviews,
  loadSummary,
  parseProjectArg,
  renderLoadReport,
  runLoad,
  SettingsChanged,
  withDryRun,
  withLoadLock,
} from '../pipedrive-sync/load.ts'
import {
  DEFAULT_PROBE_MAX_TOKENS,
  type ProbeResult,
  type ProbeRoutes,
  probeGaps,
  probePipedrive,
  probeReportName,
  probeSummary,
  renderProbeReport,
} from '../pipedrive-sync/probe.ts'
import { type ReconcileResult, runReconcile } from '../pipedrive-sync/reconcile.ts'
import {
  listRoutes,
  listSkippedPipelines,
  RouteError,
  runRouteCommand,
} from '../pipedrive-sync/routes.ts'
import { runViewSettings, viewSettingsSummary } from '../pipedrive-sync/view-settings.ts'
import { sqlState } from '../roles/roles.ts'
import { limitHeap } from './load-heap.ts'

/** Нет токена: где его задать (probe и load). */
const TOKEN_MISSING =
  'Не задана переменная окружения PIPEDRIVE_API_TOKEN (токен API Pipedrive). Задайте её в терминале перед запуском: read -rs PIPEDRIVE_API_TOKEN && export PIPEDRIVE_API_TOKEN — инструкция в docs/setup/pipedrive-sync.md'

/** Корень репозитория: файл лежит в apps/api/src/cli/. */
const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url))
/** Папка архива по умолчанию — в .gitignore. */
export const DEFAULT_ARCHIVE_DIR = join(REPO_ROOT, '.pipedrive-sync')

interface Output {
  log(message: string): void
  error(message: string): void
}

export interface PipedriveSyncCliDeps {
  env: Record<string, string | undefined>
  /** Папка, от которой считается относительный PIPEDRIVE_SYNC_ARCHIVE_DIR. */
  cwd: string
  out?: Output
  fetch?: typeof fetch
  now?: () => Date
  sleep?: (ms: number) => Promise<void>
  /** Что сделать, чтобы probe увидел маршруты; без него — задать DATABASE_URL (стенд — своё). */
  routesHelp?: string
}

interface Command {
  usage: string
  run(args: string[], deps: PipedriveSyncCliDeps, out: Output): Promise<number>
}

const COMMANDS: Record<string, Command> = {
  probe: {
    usage: `pnpm --filter @alpi/api pipedrive-sync probe [--max-tokens ${DEFAULT_PROBE_MAX_TOKENS}] — токен в переменной окружения PIPEDRIVE_API_TOKEN; с DATABASE_URL показывает и маршруты воронок`,
    run: runProbe,
  },
  load: {
    usage:
      'pnpm --filter @alpi/api pipedrive-sync load --project <код>=<id проекта> … [--entities <сущность>,…] [--dry-run] [--from-archive <папка архива>] — нужны PIPEDRIVE_API_TOKEN, DATABASE_URL и MIGRATION_DATABASE_URL',
    run: runLoadCommand,
  },
  route: {
    usage:
      'pnpm --filter @alpi/api pipedrive-sync route set <id воронки Pipedrive> <код проекта> [<код воронки>] | route unset <id воронки Pipedrive> | route skip <id воронки Pipedrive> | route unskip <id воронки Pipedrive> | route list — нужен DATABASE_URL',
    run: runRoute,
  },
  'view-settings': {
    usage:
      'pnpm --filter @alpi/api pipedrive-sync view-settings [--dry-run] — после load; нужны PIPEDRIVE_API_TOKEN и DATABASE_URL',
    run: runViewSettingsCommand,
  },
  reconcile: {
    usage:
      'pnpm --filter @alpi/api pipedrive-sync reconcile [--confirm-deletions] — полная сверка сейчас; с флагом — и массовое удаление; нужны PIPEDRIVE_API_TOKEN и DATABASE_URL',
    run: runReconcileCommand,
  },
}

const USAGE = `Использование:\n${Object.values(COMMANDS)
  .map((c) => `  ${c.usage}`)
  .join('\n')}`

/**
 * Код выхода: 0 — готово; 1 — нет токена, Pipedrive отказал, прогон остановлен (предел токенов,
 * блокировка), посчитано не всё (probeGaps) или отчёт не записан; 2 — неверные аргументы; 3 —
 * только у load (runLoadCommand).
 */
export async function runPipedriveSyncCli(
  args: string[],
  deps: PipedriveSyncCliDeps,
): Promise<number> {
  const out = deps.out ?? console
  const [name, ...rest] = args
  const command = name !== undefined && Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined
  if (!command) {
    out.error(`Нужна команда: ${Object.keys(COMMANDS).join(', ')}`)
    out.error(USAGE)
    return 2
  }
  return command.run(rest, deps, out)
}

/** Папка архива: PIPEDRIVE_SYNC_ARCHIVE_DIR (относительная — от `cwd`) или папка по умолчанию. */
export function archiveDir(env: Record<string, string | undefined>, cwd: string): string {
  const dir = env.PIPEDRIVE_SYNC_ARCHIVE_DIR?.trim()
  return dir ? resolve(cwd, dir) : DEFAULT_ARCHIVE_DIR
}

/** Сколько probe ждёт базу: она нужна ему только для столбца маршрутов. */
const ROUTES_TIMEOUT_MS = 5_000

/**
 * Маршруты и список «не переносить» для probe — как у `route list`: ролью приложения; транзакция
 * только для чтения. Базы нет или она отказала — не ошибка прогона, а «не проверено» с причиной. Из
 * ошибки берётся только код: в её тексте бывают адрес сервера и имя роли, а отчёт пересылают.
 */
async function readProbeRoutes(deps: PipedriveSyncCliDeps): Promise<ProbeRoutes> {
  const help =
    deps.routesHelp ??
    'Задайте DATABASE_URL роли приложения, как для route list, и запустите прогон ещё раз или сверьте id воронок с выводом route list'
  const url = envValue(deps, 'DATABASE_URL')
  if (!url) return { unchecked: `База CRM не задана. ${help}` }
  let db: Kysely<Database> | undefined
  try {
    db = createDb(url, ROUTES_TIMEOUT_MS)
    await assertRestrictedRole(db)
    return await db
      .transaction()
      .setAccessMode('read only')
      .execute(async (trx) => ({
        list: await listRoutes(trx),
        skipped: await listSkippedPipelines(trx),
      }))
  } catch (error) {
    const code = sqlState(error)
    const why =
      typeof code === 'string' ? `ошибка ${code}` : 'не ответила или роль не годится для приложения'
    return { unchecked: `База CRM не прочитана: ${why}. ${help}` }
  } finally {
    await db?.destroy()
  }
}

async function runProbe(args: string[], deps: PipedriveSyncCliDeps, out: Output): Promise<number> {
  let values: { 'max-tokens'?: string | undefined }
  try {
    ;({ values } = parseArgs({
      args,
      allowPositionals: false,
      strict: true,
      options: { 'max-tokens': { type: 'string' } },
    }))
  } catch {
    // Текст ошибки parseArgs повторяет аргумент — а им мог оказаться токен.
    out.error('Неизвестный или неполный аргумент')
    out.error(USAGE)
    return 2
  }
  const raw = values['max-tokens']
  if (raw !== undefined && !/^[1-9]\d{0,8}$/.test(raw)) {
    out.error('--max-tokens — целое число токенов больше нуля')
    return 2
  }
  const maxTokens = raw === undefined ? DEFAULT_PROBE_MAX_TOKENS : Number(raw)

  const token = deps.env.PIPEDRIVE_API_TOKEN?.trim() ?? ''
  if (!token) {
    out.error(TOKEN_MISSING)
    return 1
  }
  // Предохранитель: какой бы текст ни пришёл, токена в выводе и в отчёте не будет.
  const redact = (text: string) => text.replaceAll(token, '***')
  const dir = archiveDir(deps.env, deps.cwd)
  const write = async (name: string, result: ProbeResult) => {
    const file = join(dir, name)
    // Права 0600: mode у writeFile действует только при создании, у перезаписанного — chmod.
    await writeFile(file, redact(renderProbeReport(result)), { mode: 0o600 })
    await chmod(file, 0o600)
    return file
  }

  try {
    const now = deps.now?.() ?? new Date()
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const routes = await readProbeRoutes(deps)
    // До первого запроса: прогон идёт долго, и его ещё можно прервать.
    if ('unchecked' in routes) out.error(`Маршруты воронок не проверены. ${routes.unchecked}`)
    // Посчитанное до обрыва процесса: по имени видно, что это не готовый отчёт.
    let partial: string | undefined
    const result = await probePipedrive({
      token,
      maxTokens,
      now,
      routes,
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
      ...(deps.sleep ? { sleep: deps.sleep } : {}),
      log: (message) => out.log(redact(message)),
      save: async (counted) => {
        try {
          partial = await write(probeReportName(counted, true), counted)
        } catch (error) {
          // Не записался и первый, до запросов, — не запишется и отчёт: прогон не начинать.
          if (partial === undefined) throw error
          out.error('Промежуточный отчёт не записан, прогон идёт дальше')
        }
      },
    })
    const file = await write(probeReportName(result), result)
    if (partial !== undefined) await rm(partial, { force: true })
    out.log('Итог (числа, id и названия воронок и полей; имён, телефонов и email нет):')
    for (const line of probeSummary(result)) out.log(`  ${redact(line)}`)
    out.log(`Отчёт: ${redact(file)}`)
    const gaps = probeGaps(result)
    if (gaps.length === 0) return 0
    out.error(
      result.stopped
        ? `Пробный прогон остановлен: ${redact(result.stopped)}`
        : `Пробный прогон неполный, не посчитано: ${redact(gaps.join(', '))}`,
    )
    return 1
  } catch (error) {
    out.error(
      `Пробный прогон не удался: ${redact(error instanceof Error ? error.message : String(error))}`,
    )
    return 1
  }
}

/**
 * Текст ошибки для вывода: свои ошибки (загрузки, архива, Pipedrive) — как есть, ошибка базы —
 * только SQLSTATE: в тексте базы бывают значения записи (персональные данные).
 */
function describeError(error: unknown): string {
  if (
    error instanceof LoadError ||
    error instanceof ArchiveError ||
    error instanceof PipedriveError
  ) {
    return error.message
  }
  const code = sqlState(error)
  if (typeof code === 'string') return `ошибка базы ${code}`
  return error instanceof Error ? error.message : String(error)
}

/** Переменная окружения без пробелов по краям или пусто. */
const envValue = (deps: PipedriveSyncCliDeps, name: string) => deps.env[name]?.trim() ?? ''

/** Клиент Pipedrive команд, которым нужны списки целиком (load, reconcile). */
function listClient(deps: PipedriveSyncCliDeps, token: string) {
  const now = deps.now ?? (() => new Date())
  return guardRepeatedPages(
    createPipedriveClient({
      token,
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
      ...(deps.sleep ? { sleep: deps.sleep } : {}),
      now: () => now().getTime(),
      // Нужен весь список v1 (заметок до 0,5 млн при пределе по умолчанию 1000 × 500).
      maxPages: LOAD_MAX_PAGES,
    }),
  )
}

/** Код выхода load: записано всё, но есть случаи для человека. 2 занят неверными аргументами. */
export const LOAD_REVIEW = 3

/**
 * `load` — первичная загрузка. Код выхода: 0 — загрузка закончена, всё чисто; 1 — нет переменной
 * окружения, загрузка остановлена (продолжится следующим запуском) или данные неполные: ошибка
 * записи, запись без следа, незаписанная открытая сделка, её задача или заметка (loadFailures);
 * 2 — неверные аргументы; 3 — всё записано, но есть случаи для человека (loadReviews). Есть и то и
 * другое — 1.
 */
async function runLoadCommand(
  args: string[],
  deps: PipedriveSyncCliDeps,
  out: Output,
): Promise<number> {
  let values: {
    project?: string[] | undefined
    entities?: string | undefined
    'dry-run'?: boolean | undefined
    'from-archive'?: string | undefined
  }
  try {
    ;({ values } = parseArgs({
      args,
      allowPositionals: false,
      strict: true,
      options: {
        project: { type: 'string', multiple: true },
        entities: { type: 'string' },
        'dry-run': { type: 'boolean' },
        'from-archive': { type: 'string' },
      },
    }))
  } catch {
    // Текст ошибки parseArgs повторяет аргумент — а им мог оказаться токен.
    out.error('Неизвестный или неполный аргумент')
    out.error(USAGE)
    return 2
  }
  let projects: LoadProject[]
  try {
    projects = (values.project ?? []).map(parseProjectArg)
  } catch (error) {
    out.error(describeError(error))
    return 2
  }
  if (projects.length === 0) {
    out.error('Нужен хотя бы один --project <код проекта>=<id проекта>')
    return 2
  }
  if (
    new Set(projects.map((p) => p.id)).size !== projects.length ||
    new Set(projects.map((p) => p.code)).size !== projects.length
  ) {
    out.error('Проект в --project указан дважды')
    return 2
  }
  let entities: LoadEntity[] | undefined
  if (values.entities !== undefined) {
    const names = values.entities.split(',').map((n) => n.trim())
    if (!names.every(isLoadEntity)) {
      out.error(`--entities — через запятую из: ${LOAD_ENTITIES.join(', ')}`)
      return 2
    }
    entities = names
  }
  const fromArchive = values['from-archive']
  if (fromArchive !== undefined && !isRunName(fromArchive)) {
    out.error(
      '--from-archive — имя папки запуска внутри PIPEDRIVE_SYNC_ARCHIVE_DIR, например 2026-12-14 или 2026-12-14-2',
    )
    return 2
  }

  const token = envValue(deps, 'PIPEDRIVE_API_TOKEN')
  if (!token) {
    out.error(TOKEN_MISSING)
    return 1
  }
  const appUrl = envValue(deps, 'DATABASE_URL')
  if (!appUrl) {
    out.error('Не задана переменная окружения DATABASE_URL (роль приложения): ею пишутся данные')
    return 1
  }
  const serviceUrl = envValue(deps, 'MIGRATION_DATABASE_URL')
  if (!serviceUrl) {
    out.error(
      'Не задана переменная окружения MIGRATION_DATABASE_URL (служебная роль): ею проекты ставятся в зеркало Pipedrive до первой записи — без неё загрузка не начинается',
    )
    return 1
  }
  const redact = (text: string) => text.replaceAll(token, '***')
  const dryRun = values['dry-run'] === true
  const db = createDb(appUrl)
  const serviceDb = createDb(serviceUrl)
  const dir = archiveDir(deps.env, deps.cwd)
  try {
    try {
      await assertRestrictedRole(db)
    } catch (error) {
      out.error(
        `Загрузка не начата: ${redact(describeError(error))} Нужен DATABASE_URL роли приложения, не MIGRATION_DATABASE_URL.`,
      )
      return 1
    }
    const now = deps.now ?? (() => new Date())
    const client = listClient(deps, token)
    const load = (writeDb: Kysely<Database>) =>
      runLoad({
        db: writeDb,
        serviceDb,
        client,
        archiveRoot: dir,
        projects,
        ...(entities ? { entities } : {}),
        dryRun,
        ...(fromArchive !== undefined ? { fromArchive } : {}),
        secret: token,
        now,
        log: (message) => out.log(redact(message)),
        report: async (result) => {
          file = await writeLoadReport(dir, result.run, redact(renderLoadReport(result)))
        },
      })
    let file = ''
    // --dry-run: та же запись одной транзакцией, которая откатывается (withDryRun).
    const result = await withLoadLock(serviceDb, () => (dryRun ? withDryRun(db, load) : load(db)))
    out.log(`Итог: ${redact(file)}`)
    if (dryRun) out.log('Проверка --dry-run: всё записанное откатилось, зеркало не включалось')
    for (const line of loadSummary(result)) out.log(`  ${redact(line)}`)
    const failures = loadFailures(result)
    const reviews = loadReviews(result)
    for (const line of [...failures, ...reviews]) out.error(line)
    // Последние записи загрузки в статистику базы ещё не попали (тикет crm-build/44). После итога:
    // прерванный сбор его не отнимет.
    if (!dryRun) await analyzeDatabase(serviceDb, (message) => out.log(redact(message)))
    return failures.length > 0 ? 1 : reviews.length > 0 ? LOAD_REVIEW : 0
  } catch (error) {
    out.error(`Загрузка остановлена: ${redact(describeError(error))}`)
    // Что делать, сказано в самом отказе: с новыми настройками та же команда не продолжит.
    if (error instanceof SettingsChanged) return 1
    out.error(
      dryRun
        ? 'Проверка --dry-run откатилась целиком. Та же команда ещё раз начнёт её заново; выгруженный архив остался.'
        : 'Та же команда ещё раз продолжит загрузку с места остановки.',
    )
    return 1
  } finally {
    await db.destroy()
    await serviceDb.destroy()
  }
}

/** `route set|unset|skip|unskip|list` (тикеты 07 и 31): ролью приложения. Код выхода: 0, 1 — нет базы, 2 — ввод. */
async function runRoute(args: string[], deps: PipedriveSyncCliDeps, out: Output): Promise<number> {
  const url = envValue(deps, 'DATABASE_URL')
  if (!url) {
    out.error('Не задана переменная окружения DATABASE_URL (роль приложения)')
    return 1
  }
  const db: Kysely<Database> = createDb(url)
  try {
    await assertRestrictedRole(db)
    out.log(await runRouteCommand(db, args))
    return 0
  } catch (error) {
    if (error instanceof RouteError) {
      out.error(error.message)
      return 2
    }
    out.error(`Маршрут не записан: ${describeError(error)}`)
    return 1
  } finally {
    await db.destroy()
  }
}

/**
 * `view-settings [--dry-run]` (тикет 26): ролью приложения. Код выхода: 0 — готово; 1 — нет
 * переменной окружения, Pipedrive или база отказали; 2 — неверные аргументы.
 */
async function runViewSettingsCommand(
  args: string[],
  deps: PipedriveSyncCliDeps,
  out: Output,
): Promise<number> {
  let values: { 'dry-run'?: boolean | undefined }
  try {
    ;({ values } = parseArgs({
      args,
      allowPositionals: false,
      strict: true,
      options: { 'dry-run': { type: 'boolean' } },
    }))
  } catch {
    // Текст ошибки parseArgs повторяет аргумент — а им мог оказаться токен.
    out.error('Неизвестный или неполный аргумент')
    out.error(USAGE)
    return 2
  }
  const token = envValue(deps, 'PIPEDRIVE_API_TOKEN')
  if (!token) {
    out.error(TOKEN_MISSING)
    return 1
  }
  const url = envValue(deps, 'DATABASE_URL')
  if (!url) {
    out.error('Не задана переменная окружения DATABASE_URL (роль приложения): ею пишутся настройки')
    return 1
  }
  const redact = (text: string) => text.replaceAll(token, '***')
  const dryRun = values['dry-run'] === true
  const db = createDb(url)
  try {
    await assertRestrictedRole(db)
    const now = deps.now ?? (() => new Date())
    const client = createPipedriveClient({
      token,
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
      ...(deps.sleep ? { sleep: deps.sleep } : {}),
      now: () => now().getTime(),
    })
    const result = await runViewSettings({ db, client, dryRun })
    if (dryRun) out.log('Проверка --dry-run: всё записанное откатилось')
    for (const line of viewSettingsSummary(result)) out.log(redact(line))
    return 0
  } catch (error) {
    out.error(`Настройки не перенесены: ${redact(describeError(error))}`)
    return 1
  } finally {
    await db.destroy()
  }
}

/** Почему сверка не прошла: код итога → что сказать. */
const NOT_RECONCILED: Record<Exclude<ReconcileResult['status'], 'done'>, string> = {
  'no-mirror': 'ни один проект не в зеркале Pipedrive',
  'no-load': 'первичной загрузки не было (pipedrive-sync load)',
  busy: 'идёт загрузка, опрос или другая сверка — повторите позже',
}

/**
 * `reconcile [--confirm-deletions]` (тикет 39): ролью приложения. Код выхода: 0 — сверка прошла; 1 — нет
 * переменной окружения, сверка не прошла или часть записей не прочитана и не записана; 2 — неверные аргументы.
 */
async function runReconcileCommand(
  args: string[],
  deps: PipedriveSyncCliDeps,
  out: Output,
): Promise<number> {
  let values: { 'confirm-deletions'?: boolean | undefined }
  try {
    ;({ values } = parseArgs({
      args,
      allowPositionals: false,
      strict: true,
      options: { 'confirm-deletions': { type: 'boolean' } },
    }))
  } catch {
    // Текст ошибки parseArgs повторяет аргумент — а им мог оказаться токен.
    out.error('Неизвестный или неполный аргумент')
    out.error(USAGE)
    return 2
  }
  const token = envValue(deps, 'PIPEDRIVE_API_TOKEN')
  if (!token) {
    out.error(TOKEN_MISSING)
    return 1
  }
  const url = envValue(deps, 'DATABASE_URL')
  if (!url) {
    out.error('Не задана переменная окружения DATABASE_URL (роль приложения): ею пишутся данные')
    return 1
  }
  const redact = (text: string) => text.replaceAll(token, '***')
  const db = createDb(url)
  try {
    await assertRestrictedRole(db)
    const minFreeMb = readMinFreeMb(deps.env)
    if (minFreeMb === undefined) throw new Error(MIN_FREE_MB_WRONG)
    const { status, entities, failed } = await runReconcile({
      db,
      client: listClient(deps, token),
      now: deps.now ?? (() => new Date()),
      log: (message) => out.log(redact(message)),
      confirmDeletions: values['confirm-deletions'] === true,
      minFreeMb,
      databaseUrl: url,
    })
    if (status !== 'done') {
      out.error(`Сверка не прошла: ${NOT_RECONCILED[status]}`)
      return 1
    }
    for (const { name, records, rewritten, gone } of entities) {
      out.log(
        `${name}: в Pipedrive ${records}, записано заново ${rewritten}, в корзину ${gone.trashed}`,
      )
    }
    const lost = failed.length + entities.reduce((n, e) => n + e.result.failed.length, 0)
    if (lost === 0) return 0
    out.error(`Не прочитано или не записано записей: ${lost} — id и коды выше; остальные сверены`)
    return 1
  } catch (error) {
    out.error(`Сверка остановлена: ${redact(describeError(error))}`)
    return 1
  } finally {
    await db.destroy()
  }
}

function isMain(): boolean {
  const entry = process.argv[1]
  if (!entry) return false
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (isMain()) {
  limitHeap(process.argv[2])
  process.exitCode = await runPipedriveSyncCli(process.argv.slice(2), {
    env: process.env,
    // pnpm запускает скрипт из папки пакета; INIT_CWD — папка, откуда его вызвали.
    cwd: process.env.INIT_CWD ?? process.cwd(),
  })
}
