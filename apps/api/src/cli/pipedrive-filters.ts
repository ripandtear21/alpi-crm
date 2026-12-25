// Перенос фильтров нашего Pipedrive в CRM.
//
// Выгрузка (тикет crm-filters/20):
//   PIPEDRIVE_API_TOKEN=… pnpm pipedrive-filters export --out <файл>.pipedrive-export.json
//     [--used-within-days 30] [--only <файл id>]
// Запускает владелец на своей машине своим токеном (docs/setup/pipedrive-filters-import.md).
// Токен — только из переменной окружения: нет ни аргумента, ни значения по умолчанию; в вывод, в
// файл и в текст ошибок он не попадает. В файле — имена и email сотрудников Pipedrive: имя файла
// обязано кончаться на `.pipedrive-export.json` (эта маска в .gitignore), права — только владельцу.
//
// Перенос (тикет crm-filters/09):
//   pnpm pipedrive-filters import <файл выгрузки> --project <код> [--only <файл id>] [--apply | --dry-run]
// Без сети и без токена: читает файл выгрузки, пишет базу ролью приложения (DATABASE_URL), под
// которой действует row-level security проекта; под ролью, которая RLS обходит (суперпользователь,
// BYPASSRLS, владелец таблиц), не запускается — как и API. По умолчанию — пробный прогон без записи; отчёт —
// `<файл>.import-<код>.md` и `.json` рядом с выгрузкой, без email и имён.

import { realpathSync } from 'node:fs'
import { chmod, readFile, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { assertRestrictedRole, createDb, type Database } from '@alpi/db'
import { parseJsonWithoutNul } from '@alpi/shared'
import type { Kysely } from 'kysely'
import { createPipedriveClient } from '../pipedrive-filters/client.ts'
import {
  DEFAULT_USED_WITHIN_DAYS,
  exportFilters,
  parseIdList,
  type Selection,
  summaryLines,
} from '../pipedrive-filters/export.ts'
import { importFilters } from '../pipedrive-filters/import.ts'
import { renderReport } from '../pipedrive-filters/report.ts'
import { readSource } from '../pipedrive-filters/source.ts'

export const EXPORT_FILE_SUFFIX = '.pipedrive-export.json'

const USAGE = [
  `Использование: PIPEDRIVE_API_TOKEN=… pnpm pipedrive-filters export --out <файл>${EXPORT_FILE_SUFFIX} [--used-within-days ${DEFAULT_USED_WITHIN_DAYS}] [--only <файл со списком id>]`,
  '               pnpm pipedrive-filters import <файл выгрузки> --project <код проекта> [--only <файл со списком id>] [--apply | --dry-run]',
].join('\n')

interface Output {
  log(message: string): void
  error(message: string): void
}

export interface PipedriveFiltersCliDeps {
  env: Record<string, string | undefined>
  /** Папка, от которой считаются относительные пути `--out`, `--only` и файла выгрузки. */
  cwd: string
  out?: Output
  fetch?: typeof fetch
  now?: () => Date
  sleep?: (ms: number) => Promise<void>
  /**
   * База для `import`; нет — подключение ролью приложения из DATABASE_URL. Роль проверяется и у
   * переданной: с обходом row-level security перенос не запускается.
   */
  db?: Kysely<Database>
}

type ExportArgs = {
  command: 'export'
  out: string
  selection: Selection | { onlyFile: string }
}
type ImportArgs = {
  command: 'import'
  file: string
  project: string
  onlyFile: string | undefined
  apply: boolean
}
type Parsed = ExportArgs | ImportArgs

/** Код проекта: как у `project.code` (буквы, цифры, «-», «_»). */
const PROJECT_CODE = /^[a-z0-9][a-z0-9_-]{0,62}$/i

/** Разбор аргументов; строка — текст ошибки использования. */
function parse(args: string[]): Parsed | string {
  let values: {
    out?: string | undefined
    'used-within-days'?: string | undefined
    only?: string | undefined
    project?: string | undefined
    apply?: boolean | undefined
    'dry-run'?: boolean | undefined
  }
  let positionals: string[]
  try {
    ;({ values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      strict: true,
      options: {
        out: { type: 'string' },
        'used-within-days': { type: 'string' },
        only: { type: 'string' },
        project: { type: 'string' },
        apply: { type: 'boolean' },
        // Пробный прогон — и так по умолчанию; флаг принимается, потому что его называет spec.md.
        'dry-run': { type: 'boolean' },
      },
    }))
  } catch {
    // Текст ошибки parseArgs повторяет аргумент — а им мог оказаться токен.
    return 'Неизвестный или неполный аргумент'
  }
  const [command, ...rest] = positionals
  if (command === 'import') {
    if (values.out !== undefined || values['used-within-days'] !== undefined) {
      return '--out и --used-within-days — параметры export'
    }
    if (values.apply && values['dry-run']) return '--apply и --dry-run вместе не указываются'
    if (rest.length !== 1 || !rest[0]) return 'Нужен ровно один файл выгрузки'
    if (!values.project || !PROJECT_CODE.test(values.project)) return 'Не указан --project <код>'
    return {
      command,
      file: rest[0],
      project: values.project,
      onlyFile: values.only,
      apply: values.apply === true,
    }
  }
  if (command !== 'export' || rest.length > 0) return 'Нужна команда export или import'
  if (
    values.project !== undefined ||
    values.apply !== undefined ||
    values['dry-run'] !== undefined
  ) {
    return '--project, --apply и --dry-run — параметры import'
  }
  const out = values.out
  if (!out) return 'Не указан --out'
  if (!out.endsWith(EXPORT_FILE_SUFFIX)) {
    return `Имя файла --out должно кончаться на ${EXPORT_FILE_SUFFIX}: эта маска в .gitignore`
  }
  const days = values['used-within-days']
  if (values.only !== undefined) {
    if (days !== undefined) return '--only и --used-within-days вместе не указываются'
    return { command, out, selection: { onlyFile: values.only } }
  }
  if (days !== undefined && !/^[1-9]\d{0,4}$/.test(days)) {
    return '--used-within-days — целое число дней больше нуля'
  }
  return {
    command,
    out,
    selection: { usedWithinDays: days === undefined ? DEFAULT_USED_WITHIN_DAYS : Number(days) },
  }
}

/**
 * `export` — выгружает фильтры Pipedrive в файл `--out`; `import` — переносит их из файла в проект
 * CRM. Код выхода: 0 — готово, 1 — нет токена или базы, роль базы обходит row-level security,
 * ошибка Pipedrive, файла или проекта, 2 — неверные аргументы.
 */
export async function runPipedriveFiltersCli(
  args: string[],
  deps: PipedriveFiltersCliDeps,
): Promise<number> {
  const out = deps.out ?? console
  const parsed = parse(args)
  if (typeof parsed === 'string') {
    out.error(parsed)
    out.error(USAGE)
    return 2
  }
  return parsed.command === 'import' ? runImport(parsed, deps, out) : runExport(parsed, deps, out)
}

/** Отчёт переноса рядом с файлом выгрузки: `<имя без .pipedrive-export.json>.import-<код>`. */
export function reportBase(exportFile: string, projectCode: string): string {
  const name = basename(exportFile)
  const stem = name.endsWith(EXPORT_FILE_SUFFIX)
    ? name.slice(0, -EXPORT_FILE_SUFFIX.length)
    : name.replace(/\.json$/i, '')
  return join(dirname(exportFile), `${stem}.import-${projectCode}`)
}

/**
 * JSON файла выгрузки, без символа с кодом 0. Текст ошибки JSON.parse цитирует кусок файла — а там
 * email и имена.
 */
function parseJson(text: string): unknown {
  try {
    return parseJsonWithoutNul(text)
  } catch {
    throw new Error('файл выгрузки — не JSON')
  }
}

/** Пишет файл с правами только владельцу (и у перезаписанного тоже). */
async function writePrivate(file: string, text: string): Promise<void> {
  await writeFile(file, text, { mode: 0o600 })
  await chmod(file, 0o600)
}

async function runImport(
  args: ImportArgs,
  deps: PipedriveFiltersCliDeps,
  out: Output,
): Promise<number> {
  let db = deps.db
  const own = db === undefined
  if (!db) {
    const url = deps.env.DATABASE_URL
    if (!url) {
      out.error('Не задана переменная окружения DATABASE_URL (роль приложения)')
      return 1
    }
    db = createDb(url)
  }
  try {
    // Под суперпользователем, ролью с BYPASSRLS или владельцем таблиц изоляция проектов не
    // действует: перенос не начинается — ни чтения файла, ни запросов к таблицам проекта.
    try {
      await assertRestrictedRole(db)
    } catch (error) {
      out.error(
        `Перенос не запущен: ${error instanceof Error ? error.message : String(error)} Нужен DATABASE_URL роли приложения, не MIGRATION_DATABASE_URL.`,
      )
      return 1
    }
    const file = resolve(deps.cwd, args.file)
    const source = readSource(parseJson(await readFile(file, 'utf8')))
    const only = args.onlyFile
      ? new Set(parseIdList(await readFile(resolve(deps.cwd, args.onlyFile), 'utf8')))
      : undefined
    const report = await importFilters(db, source, {
      projectCode: args.project,
      apply: args.apply,
      ...(only ? { only } : {}),
    })
    const base = reportBase(file, report.project.code)
    await writePrivate(`${base}.md`, renderReport(report))
    await writePrivate(`${base}.json`, `${JSON.stringify(report, null, 2)}\n`)
    out.log(
      args.apply
        ? `Перенос в проект ${report.project.code}: записано`
        : `Пробный прогон для проекта ${report.project.code}: в базе ничего не изменено (запись — с --apply)`,
    )
    out.log(
      `Фильтров в прогоне ${report.considered}, переносится ${report.transferred}, не переносится ${report.skipped}`,
    )
    out.log(`Отчёт: ${base}.md, ${base}.json`)
    return 0
  } catch (error) {
    // Текст ошибок чтения и базы — без содержимого файла выгрузки (source.ts).
    out.error(`Перенос не удался: ${error instanceof Error ? error.message : String(error)}`)
    return 1
  } finally {
    if (own) await db.destroy()
  }
}

async function runExport(
  parsed: ExportArgs,
  deps: PipedriveFiltersCliDeps,
  out: Output,
): Promise<number> {
  const token = deps.env.PIPEDRIVE_API_TOKEN?.trim() ?? ''
  if (!token) {
    out.error('Не задана переменная окружения PIPEDRIVE_API_TOKEN (токен API Pipedrive)')
    return 1
  }
  // Предохранитель: какой бы текст ни пришёл в ошибку, токена в выводе не будет.
  const redact = (text: string) => text.replaceAll(token, '***')

  try {
    let selection: Selection
    if ('onlyFile' in parsed.selection) {
      const text = await readFile(resolve(deps.cwd, parsed.selection.onlyFile), 'utf8')
      selection = { only: new Set(parseIdList(text)) }
    } else {
      selection = parsed.selection
    }
    const client = createPipedriveClient({
      token,
      ...(deps.fetch ? { fetch: deps.fetch } : {}),
      ...(deps.sleep ? { sleep: deps.sleep } : {}),
    })
    const result = await exportFilters(client, {
      selection,
      now: deps.now?.() ?? new Date(),
      log: (message) => out.log(redact(message)),
    })
    const file = resolve(deps.cwd, parsed.out)
    // Права 0600: в файле имена и email сотрудников. mode у writeFile действует только при
    // создании файла, поэтому у перезаписанного файла права выставляются ещё раз.
    await writeFile(file, `${JSON.stringify(result, null, 2)}\n`, { mode: 0o600 })
    await chmod(file, 0o600)
    out.log(`Файл выгрузки: ${redact(file)}`)
    out.log('Сводка (без имён и email):')
    for (const line of summaryLines(result)) out.log(`  ${line}`)
    if ('notFound' in result.selection && result.selection.notFound.length > 0) {
      out.error(`Внимание: в Pipedrive нет фильтров с id ${result.selection.notFound.join(', ')}`)
    }
    return 0
  } catch (error) {
    out.error(
      `Выгрузка не удалась: ${redact(error instanceof Error ? error.message : String(error))}`,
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
  process.exitCode = await runPipedriveFiltersCli(process.argv.slice(2), {
    env: process.env,
    // pnpm запускает скрипт из папки пакета; INIT_CWD — папка, откуда его вызвали.
    cwd: process.env.INIT_CWD ?? process.cwd(),
  })
}
