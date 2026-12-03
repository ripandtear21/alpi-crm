// Выгрузка фильтров нашего Pipedrive для переноса в CRM (тикет crm-filters/20):
//   PIPEDRIVE_API_TOKEN=… pnpm pipedrive-filters export --out <файл>.pipedrive-export.json
//     [--used-within-days 30] [--only <файл id>]
// Запускает владелец на своей машине своим токеном (docs/setup/pipedrive-filters-import.md).
// Токен — только из переменной окружения: нет ни аргумента, ни значения по умолчанию; в вывод, в
// файл и в текст ошибок он не попадает. В файле — имена и email сотрудников Pipedrive: имя файла
// обязано кончаться на `.pipedrive-export.json` (эта маска в .gitignore), права — только владельцу.

import { realpathSync } from 'node:fs'
import { chmod, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { createPipedriveClient } from '../pipedrive-filters/client.ts'
import {
  DEFAULT_USED_WITHIN_DAYS,
  exportFilters,
  parseIdList,
  type Selection,
  summaryLines,
} from '../pipedrive-filters/export.ts'

export const EXPORT_FILE_SUFFIX = '.pipedrive-export.json'

const USAGE = `Использование: PIPEDRIVE_API_TOKEN=… pnpm pipedrive-filters export --out <файл>${EXPORT_FILE_SUFFIX} [--used-within-days ${DEFAULT_USED_WITHIN_DAYS}] [--only <файл со списком id>]`

interface Output {
  log(message: string): void
  error(message: string): void
}

export interface PipedriveFiltersCliDeps {
  env: Record<string, string | undefined>
  /** Папка, от которой считаются относительные пути `--out` и `--only`. */
  cwd: string
  out?: Output
  fetch?: typeof fetch
  now?: () => Date
  sleep?: (ms: number) => Promise<void>
}

type Parsed = { out: string; selection: Selection | { onlyFile: string } }

/** Разбор аргументов; строка — текст ошибки использования. */
function parse(args: string[]): Parsed | string {
  let values: {
    out?: string | undefined
    'used-within-days'?: string | undefined
    only?: string | undefined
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
      },
    }))
  } catch {
    // Текст ошибки parseArgs повторяет аргумент — а им мог оказаться токен.
    return 'Неизвестный или неполный аргумент'
  }
  if (positionals.length !== 1 || positionals[0] !== 'export') return 'Нужна команда export'
  const out = values.out
  if (!out) return 'Не указан --out'
  if (!out.endsWith(EXPORT_FILE_SUFFIX)) {
    return `Имя файла --out должно кончаться на ${EXPORT_FILE_SUFFIX}: эта маска в .gitignore`
  }
  const days = values['used-within-days']
  if (values.only !== undefined) {
    if (days !== undefined) return '--only и --used-within-days вместе не указываются'
    return { out, selection: { onlyFile: values.only } }
  }
  if (days !== undefined && !/^[1-9]\d{0,4}$/.test(days)) {
    return '--used-within-days — целое число дней больше нуля'
  }
  return {
    out,
    selection: { usedWithinDays: days === undefined ? DEFAULT_USED_WITHIN_DAYS : Number(days) },
  }
}

/**
 * Выгружает фильтры Pipedrive в файл `--out`. Код выхода: 0 — готово, 1 — нет токена, ошибка
 * Pipedrive или файла, 2 — неверные аргументы.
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
