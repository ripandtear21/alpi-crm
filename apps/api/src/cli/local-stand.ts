// Локальный стенд с постоянной базой (тикет crm-pipedrive-sync/30): на нём владелец сам пробует
// загрузку из Pipedrive на своём компьютере. Инструкция — docs/setup/pipedrive-sync.md.
//
//   pnpm stand up [--no-build]            — поднять (работает, пока открыто окно; Ctrl+C — стоп)
//   pnpm stand owner <email> [имя]        — создать владельца CRM (пароль спросит скрыто)
//   pnpm stand route set <id> <проект>    — маршрут воронки Pipedrive; route list — все маршруты
//   pnpm stand probe [--max-tokens N]     — pipedrive-sync probe с маршрутами стенда; базу не меняет
//   pnpm stand load [--dry-run] […]       — pipedrive-sync load (токен спросит скрыто)
//   pnpm stand delete                     — удалить стенд вместе с данными
//
// Запускает их stand.ts. Папка — ALPI_STAND_DIR или ~/alpi-crm-stand (local-stand-dir.ts). Секреты стенда — только в
// его файле 0600 и в окружении его процессов; токен Pipedrive — только в памяти процесса probe и load.
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { fileURLToPath } from 'node:url'
import { createDb } from '@alpi/db'
import { type HiddenInput, hideInput } from './hidden-input.ts'
import {
  alreadyRunning,
  checkDeletable,
  databaseUrls,
  deleteStand,
  ensureStand,
  openStand,
  requestedDir,
  runningStand,
  STAND_DIR_ENV,
  StandError,
  type StandPaths,
  standSecrets,
} from './local-stand-dir.ts'
import { ensureStandProjects, hasOwner, standProjectArgs } from './local-stand-projects.ts'
import { type PipedriveSyncCliDeps, runPipedriveSyncCli } from './pipedrive-sync.ts'

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url))
const SERVER_ENTRY = fileURLToPath(new URL('./local-stand-server.ts', import.meta.url))
const CREATE_OWNER_ENTRY = fileURLToPath(new URL('./create-owner.ts', import.meta.url))
const WEB_ROOT = fileURLToPath(new URL('../../../web/', import.meta.url))
const VITE_ENTRY = join(WEB_ROOT, 'node_modules/vite/bin/vite.js')

const USAGE = `Локальный стенд CRM. Команды:
  pnpm stand up                          поднять стенд (Ctrl+C — остановить)
  pnpm stand owner <email> [имя]         создать владельца CRM
  pnpm stand route set <id воронки Pipedrive> <alpi|franch>
  pnpm stand route unset <id воронки Pipedrive>        снять маршрут
  pnpm stand route skip <id воронки Pipedrive>         не переносить (unskip — вернуть)
  pnpm stand route list                  какие воронки куда идут
  pnpm stand probe                       посчитать записи Pipedrive и проверить маршруты
  pnpm stand load --dry-run              проверка загрузки: в базе ничего не остаётся
  pnpm stand load                        загрузка из Pipedrive
  pnpm stand delete                      удалить стенд вместе с данными`

/** Слово, которым подтверждают удаление. */
const DELETE_WORD = 'удалить'

export interface LocalStandDeps {
  env: NodeJS.ProcessEnv
  out?: { log(message: string): void; error(message: string): void }
  /** Ввод, у которого эхо уже выключено (stand.ts); нет — выключается в начале команды. */
  hidden?: HiddenInput
  /** Токен без вопроса — для тестов и замеров. */
  readToken?: () => Promise<string>
  /** Ответ на вопрос об удалении. */
  ask?: (question: string) => Promise<string>
  /** Поддельный Pipedrive тестов и замеров; по умолчанию — настоящий. */
  pipedrive?: Pick<PipedriveSyncCliDeps, 'fetch' | 'sleep' | 'now'>
  /** Папка, в которой собираются страницы, — для тестов; по умолчанию — apps/web. */
  webRoot?: string
}

/** Код выхода: 0 — готово; 1 — отказ или ошибка; 2 — неверные аргументы. */
export async function runLocalStand(args: string[], deps: LocalStandDeps): Promise<number> {
  const out = deps.out ?? console
  const [command, ...rest] = args
  try {
    if (process.platform === 'win32') {
      throw new StandError('Стенд работает только на macOS и Linux')
    }
    switch (command) {
      case 'up':
        if (rest.some((arg) => arg !== '--no-build')) break
        return await up(deps, !rest.includes('--no-build'), out)
      case 'owner':
        if (rest.length === 0 || rest.length > 2 || !rest[0]?.includes('@')) break
        return await owner(deps, rest)
      case 'route':
        return await sync(deps, command, rest, out)
      case 'probe':
        return await probe(deps, rest, out)
      case 'load':
        return await load(deps, rest, out)
      case 'delete':
        if (rest.length > 0) break
        return await remove(deps, out)
    }
  } catch (error) {
    if (!(error instanceof StandError)) throw error
    out.error(error.message)
    return 1
  }
  out.error(USAGE)
  return 2
}

/**
 * Окружение процессов стенда — только нужное: переменные терминала (токен Pipedrive, DATABASE_URL
 * другой базы, ключ вебхуков, NODE_OPTIONS) в стенд не попадают. Язык задан явно: по нему
 * PostgreSQL решает, что кириллица — буквы (packages/db/src/testing/server.ts).
 */
export function cleanEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {
    LANG: process.platform === 'darwin' ? 'en_US.UTF-8' : 'C.UTF-8',
  }
  for (const name of ['PATH', 'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'TZ', STAND_DIR_ENV]) {
    if (env[name] !== undefined) clean[name] = env[name]
  }
  return clean
}

type Out = NonNullable<LocalStandDeps['out']>

async function up(deps: LocalStandDeps, build: boolean, out: Out): Promise<number> {
  const paths = await ensureStand(requestedDir(deps.env))
  const run = await runningStand(paths)
  if (run) throw alreadyRunning(run)
  const env = cleanEnv(deps.env)
  if (build) {
    out.log('Собираю страницы CRM…')
    // Vite напрямую, а не `pnpm build`: pnpm перед скриптом сверяет зависимости и в урезанном
    // окружении может сам начать установку, а без PNPM_HOME хранилище у него другое — тогда он
    // хочет удалить node_modules и поставить всё заново.
    const vite = spawn(process.execPath, [VITE_ENTRY, 'build', '--logLevel', 'error'], {
      cwd: deps.webRoot ?? WEB_ROOT,
      env,
      stdio: ['ignore', 'inherit', 'inherit'],
    })
    const code = await exitCode(vite)
    // Убитая сигналом сборка сама ничего не напишет: например, системе не хватило памяти.
    if (vite.signalCode) {
      throw new StandError(`Страницы CRM не собрались: сборку остановил сигнал ${vite.signalCode}`)
    }
    if (code !== 0) throw new StandError('Страницы CRM не собрались: ошибка выше')
  }
  // detached — своя группа процессов: Ctrl+C терминала не доходит до базы и API напрямую, их по
  // порядку гасит сам стенд. stdin — канал управления: закрылся — стенд останавливается, даже
  // если этот процесс убит.
  const server = spawn(process.execPath, [SERVER_ENTRY], {
    cwd: REPO_ROOT,
    env,
    detached: true,
    stdio: ['pipe', 'inherit', 'inherit'],
  })
  server.stdin?.on('error', () => {})
  const stop = () => server.stdin?.end()
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, stop)
  try {
    return await exitCode(server)
  } finally {
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.off(signal, stop)
  }
}

function exitCode(child: ReturnType<typeof spawn>): Promise<number> {
  return new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', (code) => resolve(code ?? 1))
  })
}

/** Работающий стенд: папка, адрес CRM и строки подключения к базе. */
async function connect(env: NodeJS.ProcessEnv) {
  const paths: StandPaths = await openStand(requestedDir(env))
  const run = await runningStand(paths)
  if (!run?.webUrl || run.dbPort === undefined) {
    throw new StandError(
      'Стенд не запущен. Поднимите его в отдельном окне терминала — pnpm stand up — и повторите',
    )
  }
  const secrets = await standSecrets(paths)
  return { paths, webUrl: run.webUrl, secrets, urls: databaseUrls(secrets, run.dbPort) }
}

/** Владелец — обычной командой create-owner (пароль — ей на stdin), затем доступ к проектам. */
async function owner(deps: LocalStandDeps, args: string[]): Promise<number> {
  const hidden = deps.hidden ?? hideInput()
  let password: string
  let stand: Awaited<ReturnType<typeof connect>>
  try {
    stand = await connect(deps.env)
    password = await hidden.read('Придумайте пароль владельца (на экране его не видно): ')
  } finally {
    hidden.close()
  }
  const { paths, webUrl, secrets, urls } = stand
  const child = spawn(process.execPath, [CREATE_OWNER_ENTRY, ...args], {
    env: {
      ...cleanEnv(deps.env),
      NODE_ENV: 'development',
      DATABASE_URL: urls.app,
      BETTER_AUTH_SECRET: secrets.authSecret,
      BETTER_AUTH_URL: webUrl,
      STORAGE_DIR: paths.files,
    },
    stdio: ['pipe', 'inherit', 'inherit'],
  })
  child.stdin?.on('error', () => {})
  child.stdin?.end(`${password}\n`)
  const code = await exitCode(child)
  if (code !== 0) return code
  const db = createDb(urls.service)
  try {
    await ensureStandProjects(db)
  } finally {
    await db.destroy()
  }
  return 0
}

/** Загрузка: проекты стенда и токен, который введён скрыто. */
async function load(deps: LocalStandDeps, args: string[], out: Out): Promise<number> {
  const hidden = deps.readToken ? undefined : (deps.hidden ?? hideInput())
  const projects: string[] = []
  let token: string
  try {
    const { urls } = await connect(deps.env)
    const db = createDb(urls.app)
    try {
      // Загрузка завела бы учётную запись владельца без пароля, и create-owner её не создал бы.
      if (!(await hasOwner(db))) {
        throw new StandError('Сначала создайте владельца CRM: pnpm stand owner <email>')
      }
      projects.push(...(await standProjectArgs(db)))
    } finally {
      await db.destroy()
    }
    token = await askToken(deps, hidden)
  } finally {
    hidden?.close()
  }
  if (!token) throw new StandError('Токен не введён: загрузка не начата')
  return sync(deps, 'load', [...projects, ...args], out, token)
}

async function askToken(deps: LocalStandDeps, hidden: HiddenInput | undefined): Promise<string> {
  const answer = hidden
    ? await hidden.read('Вставьте токен API Pipedrive и нажмите Enter (на экране его не видно): ')
    : ((await deps.readToken?.()) ?? '')
  return answer.trim()
}

/**
 * Пробный прогон с маршрутами стенда. База ему нужна только прочитать их: стенд не работает —
 * прогон идёт без неё («не проверено»), ничего не поднимает и не создаёт. Отчёт — в архив стенда, без
 * него — куда обычно; папка из PIPEDRIVE_SYNC_ARCHIVE_DIR важнее.
 */
async function probe(deps: LocalStandDeps, args: string[], out: Out): Promise<number> {
  const hidden = deps.readToken ? undefined : (deps.hidden ?? hideInput())
  let stand: Awaited<ReturnType<typeof connect>> | null = null
  let token: string
  try {
    try {
      stand = await connect(deps.env)
    } catch (error) {
      if (!(error instanceof StandError)) throw error
      out.error(error.message)
      out.error('Без стенда прогон маршрутов не проверит. Прервать его — Ctrl+C')
    }
    token = await askToken(deps, hidden)
  } finally {
    hidden?.close()
  }
  if (!token) throw new StandError('Токен не введён: прогон не начат')
  return runPipedriveSyncCli(['probe', ...args], {
    env: {
      DATABASE_URL: stand?.urls.app,
      PIPEDRIVE_SYNC_ARCHIVE_DIR: deps.env.PIPEDRIVE_SYNC_ARCHIVE_DIR || stand?.paths.archive,
      PIPEDRIVE_API_TOKEN: token,
    },
    cwd: deps.env.INIT_CWD ?? process.cwd(),
    out,
    routesHelp:
      'Поднимите стенд в другом окне (pnpm stand up), задайте маршруты (pnpm stand route set) и запустите pnpm stand probe ещё раз',
    ...deps.pipedrive,
  })
}

/** `route` и `load` команды pipedrive-sync с базой и архивом стенда. */
async function sync(
  deps: LocalStandDeps,
  command: 'route' | 'load',
  args: string[],
  out: Out,
  token = '',
): Promise<number> {
  const { paths, urls } = await connect(deps.env)
  return runPipedriveSyncCli([command, ...args], {
    env: {
      DATABASE_URL: urls.app,
      MIGRATION_DATABASE_URL: urls.service,
      PIPEDRIVE_SYNC_ARCHIVE_DIR: paths.archive,
      PIPEDRIVE_API_TOKEN: token,
    },
    cwd: paths.root,
    out,
    ...deps.pipedrive,
  })
}

async function remove(deps: LocalStandDeps, out: Out): Promise<number> {
  const dir = requestedDir(deps.env)
  const target = await checkDeletable(dir)
  out.log(`Папка стенда: ${target.paths.root}`)
  out.log('Удалятся база CRM, файлы и архив выгрузки Pipedrive. Вернуть их будет нельзя.')
  const answer = await (deps.ask ?? askLine)(`Чтобы удалить, напишите «${DELETE_WORD}» и Enter: `)
  if (answer.trim().toLowerCase() !== DELETE_WORD) {
    out.log('Ничего не удалено.')
    return 1
  }
  await deleteStand(dir, target)
  out.log('Стенд удалён.')
  return 0
}

/** Строка ответа; ввод закончился без ответа — пусто. */
async function askLine(question: string): Promise<string> {
  const lines = createInterface({ input: process.stdin, output: process.stderr })
  const closed = new Promise<string>((resolve) => lines.once('close', () => resolve('')))
  try {
    return await Promise.race([lines.question(question), closed])
  } finally {
    lines.close()
  }
}
