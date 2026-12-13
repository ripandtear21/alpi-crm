// Синхронизация с Pipedrive (эпик crm-pipedrive-sync): одна команда, подкоманды — в таблице
// COMMANDS. Следующие тикеты добавляют свои строки (load, poll, …).
//
//   pnpm --filter @alpi/api pipedrive-sync probe [--max-tokens 100000]
//
// probe (тикет 05) — пробный прогон: только GET к Pipedrive, отчёт `probe-<дата>.md` в папку
// архива (PIPEDRIVE_SYNC_ARCHIVE_DIR, по умолчанию `.pipedrive-sync/` в корне репозитория — она в
// .gitignore) и его итог в выводе. Инструкция — docs/setup/pipedrive-sync.md.
//
// Токен — только из переменной окружения PIPEDRIVE_API_TOKEN: нет ни аргумента, ни значения по
// умолчанию; в вывод, в отчёт и в текст ошибок он не попадает.
//
// Подкоманда, которая пишет в базу, подключается ролью приложения (DATABASE_URL) и до первой
// транзакции синхронизации вызывает assertRestrictedRole (как cli/pipedrive-filters.ts):
// withSyncProject роль сам не проверяет.

import { realpathSync } from 'node:fs'
import { chmod, mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import {
  DEFAULT_PROBE_MAX_TOKENS,
  probePipedrive,
  probeSummary,
  renderProbeReport,
} from '../pipedrive-sync/probe.ts'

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
}

interface Command {
  usage: string
  run(args: string[], deps: PipedriveSyncCliDeps, out: Output): Promise<number>
}

const COMMANDS: Record<string, Command> = {
  probe: {
    usage: `pnpm --filter @alpi/api pipedrive-sync probe [--max-tokens ${DEFAULT_PROBE_MAX_TOKENS}] — токен в переменной окружения PIPEDRIVE_API_TOKEN`,
    run: runProbe,
  },
}

const USAGE = `Использование:\n${Object.values(COMMANDS)
  .map((c) => `  ${c.usage}`)
  .join('\n')}`

/**
 * Код выхода: 0 — готово; 1 — нет токена, Pipedrive отказал, прогон остановлен (предел токенов,
 * блокировка) или отчёт не записан; 2 — неверные аргументы.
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
    out.error(
      'Не задана переменная окружения PIPEDRIVE_API_TOKEN (токен API Pipedrive). Задайте её в терминале перед запуском: read -rs PIPEDRIVE_API_TOKEN && export PIPEDRIVE_API_TOKEN — инструкция в docs/setup/pipedrive-sync.md',
    )
    return 1
  }
  // Предохранитель: какой бы текст ни пришёл, токена в выводе и в отчёте не будет.
  const redact = (text: string) => text.replaceAll(token, '***')

  try {
    const now = deps.now?.() ?? new Date()
    const result = await probePipedrive({
      token,
      maxTokens,
      now,
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
      ...(deps.sleep ? { sleep: deps.sleep } : {}),
      log: (message) => out.log(redact(message)),
    })
    const dir = archiveDir(deps.env, deps.cwd)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const file = join(dir, `probe-${result.date}.md`)
    // Права 0600: mode у writeFile действует только при создании, у перезаписанного — chmod.
    await writeFile(file, redact(renderProbeReport(result)), { mode: 0o600 })
    await chmod(file, 0o600)
    out.log(`Отчёт: ${redact(file)}`)
    out.log('Итог (только числа — его можно приложить к тикету):')
    for (const line of probeSummary(result)) out.log(`  ${redact(line)}`)
    if (result.stopped) {
      out.error(`Пробный прогон остановлен: ${redact(result.stopped)}`)
      return 1
    }
    return 0
  } catch (error) {
    out.error(
      `Пробный прогон не удался: ${redact(error instanceof Error ? error.message : String(error))}`,
    )
    return 1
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
  process.exitCode = await runPipedriveSyncCli(process.argv.slice(2), {
    env: process.env,
    // pnpm запускает скрипт из папки пакета; INIT_CWD — папка, откуда его вызвали.
    cwd: process.env.INIT_CWD ?? process.cwd(),
  })
}
