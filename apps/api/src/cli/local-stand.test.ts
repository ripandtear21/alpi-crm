import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { request } from 'node:http'
import { connect } from 'node:net'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createDb, type Database } from '@alpi/db'
import { PROJECT_HEADER, type ProjectSummary } from '@alpi/shared'
import { type Kysely, sql } from 'kysely'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { DEALS, fakeLoadPipedrive, LOAD_TOKEN } from '../pipedrive-sync/load-fake.ts'
import { fakePipedrive } from '../pipedrive-sync/probe-fake.ts'
import { totp } from '../testing/totp.ts'
import { cleanEnv, runLocalStand } from './local-stand.ts'
import { databaseUrls, type StandRun, type StandSecrets } from './local-stand-dir.ts'
import { runInTerminal, slowPs } from './testing/terminal.ts'

// Локальный стенд (тикет crm-pipedrive-sync/30) целиком: настоящие процессы `pnpm stand up`
// (база, API, клиент) во временной папке, команды стенда и поддельный Pipedrive. Тесты идут по
// порядку и продолжают состояние одного стенда. Клиент не собирается (--no-build); сборку проверяет
// последний раздел. Он в этом же файле, потому что порт стенда постоянный: файлы Vitest идут
// одновременно, и второй стенд занял бы порт первого.

// На Windows стенд отказывается работать (local-stand.ts): прав 0700 и ps там нет.
const onPosix = describe.skipIf(process.platform === 'win32')
const CLI = fileURLToPath(new URL('./stand.ts', import.meta.url))
const TOKEN_IN_ENV = 'vygadanyi-token-iz-okruzheniya-0123'
const PASSWORD = 'Vygadanyi-Parol-stenda-1'

const dir = join(realpathSync(mkdtempSync(join(tmpdir(), 'stand-'))), 'stand')
/** Окружение терминала, в котором есть лишнее: стенд не должен его взять. */
const env = {
  ...process.env,
  ALPI_STAND_DIR: dir,
  // Временная папка терминала не нужна стенду: файл пароля для initdb — в папке стенда.
  TMPDIR: join(dir, '..', 'net-takoi-papki'),
  PIPEDRIVE_API_TOKEN: TOKEN_IN_ENV,
  WEBHOOK_SECRET_KEY: Buffer.alloc(32, 1).toString('base64'),
  DATABASE_URL: 'postgres://nobody:nothing@127.0.0.1:1/none',
}

let output = ''
let stand: ChildProcess | undefined

/** `pnpm stand up`: ждёт адреса CRM. */
async function up(): Promise<string> {
  const child = spawn(process.execPath, [CLI, 'up', '--no-build'], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  stand = child
  let text = ''
  return new Promise((resolve, reject) => {
    const onData = (chunk: Buffer) => {
      text += chunk
      output += chunk
      const url = /CRM открыта: (\S+)/.exec(text)?.[1]
      if (url) resolve(url)
    }
    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
    child.once('exit', (code) => reject(new Error(`стенд завершился (${code}):\n${text}`)))
  })
}

const exited = (child: ChildProcess) =>
  child.exitCode !== null || child.signalCode !== null
    ? Promise.resolve(child.exitCode)
    : new Promise<number | null>((resolve) => child.once('exit', resolve))

const run = () => JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8')) as Required<StandRun>
const secrets = () => JSON.parse(readFileSync(join(dir, 'secrets.json'), 'utf8')) as StandSecrets
const postgresPid = () =>
  Number(readFileSync(join(dir, 'data', 'postmaster.pid'), 'utf8').split('\n')[0])
const standLog = () => readFileSync(join(dir, 'stand.log'), 'utf8')

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

async function until(what: string, ready: () => boolean) {
  const deadline = Date.now() + 60_000
  while (!ready()) {
    if (Date.now() > deadline) throw new Error(`не дождались: ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

/** Команды процессов этого стенда — `pnpm stand up` и всех его потомков. */
function ownProcesses(): string {
  const table = execFileSync('ps', ['-axww', '-o', 'pid=,ppid=,command='], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
  const rows = [...table.matchAll(/^ *(\d+) +(\d+) (.*)$/gm)]
  const own = new Set([stand?.pid])
  for (let size = 0; size !== own.size; ) {
    size = own.size
    for (const [, pid, parent] of rows) if (own.has(Number(parent))) own.add(Number(pid))
  }
  return rows.flatMap(([, pid, , command]) => (own.has(Number(pid)) ? [command] : [])).join('\n')
}

/** Команда стенда в этом процессе: Pipedrive — поддельный (у probe — свой). */
async function command(args: string[], answer = '', extraEnv: NodeJS.ProcessEnv = {}) {
  const lines: string[] = []
  const fake = args[0] === 'probe' ? fakePipedrive() : fakeLoadPipedrive()
  const code = await runLocalStand(args, {
    env: { ...env, ...extraEnv },
    out: { log: (m) => lines.push(m), error: (m) => lines.push(m) },
    readToken: async () => ` ${LOAD_TOKEN}\n`,
    ask: async () => answer,
    pipedrive: { fetch: fake.fetch, sleep: async () => {} },
  })
  output += lines.join('\n')
  return { code, text: lines.join('\n'), requests: fake.requests.length }
}

async function inDb<T>(fn: (db: Kysely<Database>) => Promise<T>): Promise<T> {
  const db = createDb(databaseUrls(secrets(), run().dbPort).service)
  try {
    return await fn(db)
  } finally {
    await db.destroy()
  }
}

const countDeals = () =>
  inDb(async (db) => {
    const row = await db
      .selectFrom('deal')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .executeTakeFirstOrThrow()
    return Number(row.n)
  })

/** Отвечает ли порт по адресу. */
const answers = (host: string, port: number) =>
  new Promise<boolean>((resolve) => {
    const socket = connect({ host, port, timeout: 2_000 })
    const done = (ok: boolean) => {
      socket.destroy()
      resolve(ok)
    }
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
    socket.once('timeout', () => done(false))
  })

/** Запросы к CRM, как из браузера: адрес клиента, свои cookie. */
const cookies = new Map<string, string>()
async function browse(path: string, options: { body?: unknown; project?: string } = {}) {
  const res = await fetch(`${webUrl}/api${path}`, {
    method: options.body === undefined ? 'GET' : 'POST',
    headers: {
      origin: webUrl,
      cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join('; '),
      ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(options.project === undefined ? {} : { [PROJECT_HEADER]: options.project }),
    },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  })
  for (const cookie of res.headers.getSetCookie()) {
    const [, name = '', value = ''] = /^([^=]+)=([^;]*)/.exec(cookie) ?? []
    if (value === '' || /max-age=0/i.test(cookie)) cookies.delete(name)
    else cookies.set(name, value)
  }
  expect(res.status, path).toBe(200)
  return res.json()
}

/** Сделки, которые владелец видит в проектах: код проекта → число. */
async function visibleDeals(): Promise<Record<string, number>> {
  const projects = (await browse('/projects')) as ProjectSummary[]
  const seen: Record<string, number> = {}
  for (const { id, code } of projects) {
    const page = await browse('/v1/deals?status=any&archived=any&limit=100', { project: id })
    seen[code] = (page as { data: unknown[] }).data.length
  }
  return seen
}

/** Код первого ответа адреса, который ещё поднимается; принял запрос и молчит — ошибка. */
async function firstAnswer(url: string): Promise<number> {
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    try {
      return (await fetch(url, { signal: AbortSignal.timeout(20_000) })).status
    } catch (error) {
      if (error instanceof DOMException) throw new Error(`${url} не ответил за 20 с`)
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
  }
  throw new Error(`${url} не открылся`)
}

let webUrl: string

beforeAll(async () => {
  webUrl = await up()
})

afterAll(async () => {
  stand?.kill('SIGINT')
  if (stand) await exited(stand)
})

onPosix('поднятый стенд', () => {
  it('первый запуск применил миграции и собрал статистику базы', () => {
    expect(output).toMatch(
      /Применено миграций: \d+\nСобираю статистику базы…\nСтатистика базы собрана за /,
    )
  })

  it('база, API и клиент отвечают только на 127.0.0.1', async () => {
    const apiPort = Number(/API слушает порт (\d+)/.exec(standLog())?.[1])
    const ports = [run().dbPort, apiPort, Number(new URL(webUrl).port)]
    const others = Object.values(networkInterfaces())
      .flatMap((list) => list ?? [])
      .filter((a) => a.address !== '127.0.0.1' && !a.address.startsWith('fe80'))
      .map((a) => a.address)
    for (const port of ports) {
      expect(await answers('127.0.0.1', port), `127.0.0.1:${port}`).toBe(true)
      for (const host of new Set(['::1', ...others])) {
        expect(await answers(host, port), `${host}:${port}`).toBe(false)
      }
    }
    expect((await fetch(`${webUrl}/api/health`)).status).toBe(200)
  })

  it('страницы и API — только по своему адресу: чужое имя, указывающее на 127.0.0.1, — 403', async () => {
    const { port } = new URL(webUrl)
    const status = (host: string, path: string) =>
      new Promise((resolve, reject) => {
        request(`${webUrl}${path}`, { headers: { host } }, (res) => {
          res.resume()
          resolve(res.statusCode)
        })
          .on('error', reject)
          .end()
      })
    expect(await status(`127.0.0.1:${port}`, '/api/health')).toBe(200)
    for (const host of [`chuzhoi.example.com:${port}`, `localhost:${port}`, '127.0.0.1']) {
      for (const path of ['/', '/api/health']) expect(await status(host, path), host).toBe(403)
    }
  })

  it('у PostgreSQL нет сокета в общей папке /tmp', async () => {
    const rows = await inDb((db) =>
      sql<{ dirs: string }>`select current_setting('unix_socket_directories') as dirs`.execute(db),
    )
    expect(rows.rows[0]?.dirs).toBe('')
  })

  it('всё в папке стенда закрыто от других пользователей', () => {
    expect(statSync(dir).mode & 0o777).toBe(0o700)
    const names = readdirSync(dir, { recursive: true, encoding: 'utf8' })
    expect(names).toEqual(expect.arrayContaining(['data', 'files', 'archive', 'secrets.json']))
    const open = names.filter((name) => {
      try {
        return (statSync(join(dir, name)).mode & 0o077) !== 0
      } catch {
        return false // временный файл PostgreSQL успел исчезнуть
      }
    })
    expect(open).toEqual([])
  })

  it('API без токена и ключа вебхуков, хотя в терминале они есть: опроса Pipedrive нет', async () => {
    const names = await inDb(async (db) => {
      const { rows } = await sql<{ name: string }>`
        select name from pgboss.queue union select name from pgboss.schedule
      `.execute(db)
      return rows.map((r) => r.name)
    })
    expect(names).toContain('trash-purge')
    expect(names.filter((name) => name.includes('pipedrive'))).toEqual([])
    expect(standLog()).toContain('WEBHOOK_SECRET_KEY не задана')
    const passed = Object.keys(cleanEnv(env))
    expect(passed).toContain('ALPI_STAND_DIR')
    for (const name of ['PIPEDRIVE_API_TOKEN', 'WEBHOOK_SECRET_KEY', 'DATABASE_URL']) {
      expect(passed).not.toContain(name)
    }
  })

  it('второй up — отказ с адресом работающего стенда', async () => {
    const second = await command(['up', '--no-build'])
    expect(second.code).toBe(1)
    expect(second.text).toContain(`Стенд уже запущен: ${webUrl}`)
  })

  it('проекты alpi и franch есть, тестовых данных нет', async () => {
    const projects = await inDb((db) =>
      db.selectFrom('project').select(['code', 'pipedrive_mirror']).orderBy('code').execute(),
    )
    expect(projects).toEqual([
      { code: 'alpi', pipedrive_mirror: false },
      { code: 'franch', pipedrive_mirror: false },
    ])
    expect(await countDeals()).toBe(0)
  })
})

onPosix('владелец и загрузка', () => {
  it('load до создания владельца — отказ без запросов к Pipedrive', async () => {
    const early = await command(['load'])
    expect(early).toMatchObject({ code: 1, requests: 0 })
    expect(early.text).toContain('pnpm stand owner')
  })

  it('owner создаёт владельца и делает его администратором обоих проектов', async () => {
    // Пароль вставлен, пока команда ещё проверяет стенд: на экране его нет, но он принят.
    const PATH = `${slowPs(join(dir, '..', 'bin'))}:${process.env.PATH}`
    const owner = await runInTerminal(
      [process.execPath, CLI, 'owner', 'vlasnyk@example.com'],
      { ...env, PATH },
      [{ on: /PS \d+\./, act: ({ type }) => type(`${PASSWORD}\r`) }],
    )
    output += owner.screen
    expect(owner, owner.screen).toMatchObject({ code: 0, echoRestored: true })
    const access = await inDb((db) =>
      db
        .selectFrom('project_member as m')
        .innerJoin('project as p', 'p.id', 'm.project_id')
        .innerJoin('role as r', 'r.id', 'm.role_id')
        .innerJoin('user as u', 'u.id', 'm.user_id')
        .select(['p.code', 'r.is_admin', 'u.email'])
        .orderBy('p.code')
        .execute(),
    )
    expect(access).toEqual([
      { code: 'alpi', is_admin: true, email: 'vlasnyk@example.com' },
      { code: 'franch', is_admin: true, email: 'vlasnyk@example.com' },
    ])
  })

  it('owner с тем же email — понятный отказ без стека, прежний вход остаётся', async () => {
    const again = await runInTerminal(
      [process.execPath, CLI, 'owner', 'vlasnyk@example.com'],
      env,
      [{ on: /Придумайте пароль/, act: ({ type }) => type('druhyi-parol-0123\r') }],
    )
    output += again.screen
    expect(again).toMatchObject({ code: 1, echoRestored: true })
    expect(again.screen).toContain('Пользователь vlasnyk@example.com уже есть')
    expect(again.screen).not.toMatch(/APIError|User already exists|\n\s+at /)
  })

  it('route, load --dry-run и load работают с базой и архивом стенда', async () => {
    expect((await command(['route', 'set', '1', 'alpi'])).code).toBe(0)
    expect((await command(['route', 'set', '2', 'franch'])).code).toBe(0)
    expect((await command(['route', 'list'])).text).toBe('1\talpi\tpd-1\n2\tfranch\tpd-2')

    const probe = await command(['probe', '--max-tokens', '5000'])
    expect(probe.code, probe.text).toBe(0)
    const reports = () => readdirSync(join(dir, 'archive')).filter((n) => n.startsWith('probe-'))
    const [file = ''] = reports()
    const report = readFileSync(join(dir, 'archive', file), 'utf8')
    expect(report).toContain('| ALPI продажі | 1 | alpi, воронка pd-1 |')
    expect(report).toContain('| Франч воронка | 2 | franch, воронка pd-2 |')
    expect(report).toContain('из предела 5000')
    expect(probe.text).toContain('Воронки без маршрута, их сделки в CRM не попадут: 0')
    rmSync(join(dir, 'archive', file))

    const dry = await command(['load', '--dry-run'])
    expect(dry.code, dry.text).toBe(0)
    expect(await countDeals()).toBe(0)

    const real = await command(['load'])
    expect(real.code, real.text).toBe(0)
    expect(real.text).toContain(`Сделки: Pipedrive ${DEALS.length}, CRM ${DEALS.length}`)
    expect(await countDeals()).toBe(DEALS.length)
    expect(readdirSync(join(dir, 'archive')).filter((n) => n.endsWith('.md'))).toHaveLength(2)
  })

  it('владелец входит с 2FA и видит загруженные сделки обоих проектов', async () => {
    await browse('/auth/sign-in/email', {
      body: { email: 'vlasnyk@example.com', password: PASSWORD },
    })
    const enabled = await browse('/auth/two-factor/enable', { body: { password: PASSWORD } })
    const { totpURI } = enabled as { totpURI: string }
    const secret = new URL(totpURI).searchParams.get('secret') ?? ''
    await browse('/auth/two-factor/verify-totp', { body: { code: totp(secret) } })
    // Нечётные сделки фейка — ALPI, чётные — «Франч».
    expect(await visibleDeals()).toEqual({ alpi: DEALS.length / 2, franch: DEALS.length / 2 })
  })

  it('секретов, пароля и токенов нет ни в выводе, ни в журнале, ни в аргументах процессов', () => {
    const processes = ownProcesses()
    // Процессы стенда в списке есть — проверка не пустая.
    expect(processes).toContain('local-stand-server.ts')
    expect(processes).toContain('src/index.ts')
    expect(processes).toContain(` -D ${join(dir, 'data')} `)
    const values = [...Object.values(secrets()), PASSWORD, LOAD_TOKEN, TOKEN_IN_ENV]
    for (const [where, text] of Object.entries({ output, processes, log: standLog() })) {
      for (const value of values) expect(text.includes(value), where).toBe(false)
    }
    const archive = join(dir, 'archive')
    for (const name of readdirSync(archive, { recursive: true, encoding: 'utf8' })) {
      const file = join(archive, name)
      if (statSync(file).isFile()) expect(readFileSync(file, 'utf8')).not.toContain(LOAD_TOKEN)
    }
  })
})

onPosix('остановка, повторный запуск и удаление', () => {
  it('Ctrl+C гасит все процессы, база закрыта чисто; повторный up — те же данные', async () => {
    const pids = [run().stand.pid, run().api.pid, postgresPid()]
    expect(pids.every(alive)).toBe(true)
    stand?.kill('SIGINT')
    expect(stand && (await exited(stand))).toBe(0)
    expect(pids.filter(alive)).toEqual([])
    expect(standLog()).toContain('database system is shut down')
    expect(existsSync(join(dir, 'run.json'))).toBe(false)

    const stopped = await command(['route', 'list'])
    expect(stopped).toMatchObject({ code: 1 })
    expect(stopped.text).toContain('Стенд не запущен')

    // Пробному прогону база не обязательна: идёт без неё, отчёт — в папку из окружения.
    const reports = mkdtempSync(join(tmpdir(), 'stand-probe-'))
    const probe = await command(['probe'], '', { PIPEDRIVE_SYNC_ARCHIVE_DIR: reports })
    expect(probe.code, probe.text).toBe(0)
    expect(probe.text).toContain('Стенд не запущен')
    expect(probe.text).toContain(
      'Маршруты воронок: не проверено. База CRM не задана. Поднимите стенд',
    )
    const [report = ''] = readdirSync(reports)
    expect(readFileSync(join(reports, report), 'utf8')).toContain(
      '| ALPI продажі | 1 | не проверено |',
    )
    expect(existsSync(join(dir, 'run.json'))).toBe(false)

    // Вкладка CRM осталась открытой и спрашивает раньше, чем поднялся API.
    const early = firstAnswer(`${webUrl}/api/health`)
    const before = output.length
    webUrl = await up()
    // Новых миграций нет: статистика не собирается, запуск не дольше прежнего.
    expect(output.slice(before)).not.toContain('Собираю статистику')
    expect([200, 502]).toContain(await early)
    expect(standLog()).toContain('database system was shut down at')
    // Вход прошлого запуска действует: ключ подписи cookie тот же.
    expect(await visibleDeals()).toEqual({ alpi: DEALS.length / 2, franch: DEALS.length / 2 })
  }, 120_000)

  it('процесс окна убит — стенд останавливается сам', async () => {
    const pids = [run().stand.pid, run().api.pid, postgresPid()]
    stand?.kill('SIGKILL')
    await until('остановка стенда', () => !pids.some(alive))
    expect(standLog()).toContain('database system is shut down')
  }, 120_000)

  it('убит сам стенд — следующий up догашивает его базу и API и работает на тех же данных', async () => {
    await up()
    const left = [run().api.pid, postgresPid()]
    process.kill(run().stand.pid, 'SIGKILL')
    if (stand) await exited(stand)
    expect(left.every(alive)).toBe(true)
    await up()
    expect(left.filter(alive)).toEqual([])
    expect(await countDeals()).toBe(DEALS.length)
  }, 120_000)

  it('база завершилась сама — стенд говорит об этом и останавливается', async () => {
    const api = run().api.pid
    const before = output.length
    process.kill(postgresPid(), 'SIGINT')
    expect(stand && (await exited(stand))).toBe(1)
    expect(output.slice(before)).toContain('База данных завершилась сама')
    expect(alive(api)).toBe(false)
    expect(existsSync(join(dir, 'run.json'))).toBe(false)
    await up()
  }, 120_000)

  it('delete: работающий стенд — отказ, без подтверждения — ничего, с подтверждением — папки нет', async () => {
    expect((await command(['delete'], 'удалить')).text).toContain('Стенд уже запущен')
    stand?.kill('SIGINT')
    if (stand) await exited(stand)
    const refused = await command(['delete'], 'нет')
    expect(refused.code).toBe(1)
    expect(refused.text).toContain(dir)
    expect(existsSync(join(dir, 'data', 'PG_VERSION'))).toBe(true)
    expect((await command(['delete'], 'удалить')).code).toBe(0)
    expect(existsSync(dir)).toBe(false)

    // Стенда нет совсем — probe его не создаёт.
    const reports = mkdtempSync(join(tmpdir(), 'stand-probe-'))
    const probe = await command(['probe'], '', { PIPEDRIVE_SYNC_ARCHIVE_DIR: reports })
    expect(probe.code, probe.text).toBe(0)
    expect(probe.text).toContain('Стенда ещё нет')
    expect(existsSync(dir)).toBe(false)
  }, 120_000)

  it('неизвестная команда и лишние аргументы — код 2 и список команд', async () => {
    for (const args of [[], ['nope'], ['up', '--x'], ['owner'], ['owner', 'bez-sobaky']]) {
      const wrong = await command(args)
      expect(wrong.code, args.join(' ')).toBe(2)
      expect(wrong.text).toContain('pnpm stand up')
    }
  })
})

// Тикет crm-pipedrive-sync/47: настоящий Vite, но страницы маленькие, во временной папке — apps/web
// тест не трогает. Стенд прежних разделов к этому времени удалён.
onPosix('up со сборкой страниц', () => {
  const STAND = new URL('./local-stand.ts', import.meta.url).href
  const UP = `
    const { runLocalStand } = await import(${JSON.stringify(STAND)})
    const env = process.env
    process.exitCode = await runLocalStand(['up'], { env, webRoot: env.TEST_WEB_ROOT })
  `
  let started: { root: string; child: ChildProcess; code: Promise<number | null> } | undefined

  // И после упавшего теста: внутри папки — база, а уборка брошенных баз тестов её не узнаёт.
  afterEach(async () => {
    if (!started) return
    const { root, child, code } = started
    started = undefined
    child.kill('SIGINT')
    // Вывод закрыт — завершились и сборка, и стенд: они пишут в те же каналы.
    await code
    const database = join(root, 'stand', 'data', 'postmaster.pid')
    if (existsSync(database)) throw new Error(`база не остановлена, папка оставлена: ${root}`)
    rmSync(root, { recursive: true, force: true })
  })

  /**
   * Стенд со страницей, у которой такой скрипт; `onBuild` выполняет сама сборка. `code` — код
   * выхода, когда весь вывод получен.
   */
  function upWithPage(script: string, onBuild = '') {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'stand-build-')))
    const web = join(root, 'web')
    const bin = join(root, 'bin')
    mkdirSync(web)
    mkdirSync(bin)
    writeFileSync(join(web, 'index.html'), '<script type="module" src="/main.js"></script>\n')
    writeFileSync(join(web, 'main.js'), script)
    // Сборка сама записывает своё окружение.
    writeFileSync(
      join(web, 'vite.config.mjs'),
      `import { writeFileSync } from 'node:fs'
writeFileSync('env.json', JSON.stringify(process.env))
${onBuild}
export default {}
`,
    )
    // Вместо pnpm — отметка о запуске: стенду он не нужен.
    const pnpm = `#!/bin/sh\ntouch '${root}/pnpm-called'\nexit 1\n`
    writeFileSync(join(bin, 'pnpm'), pnpm, { mode: 0o755 })
    const child = spawn(process.execPath, ['--input-type=module', '-e', UP], {
      env: {
        ...env,
        PNPM_HOME: join(root, 'net-takoi-papki'),
        TMPDIR: tmpdir(),
        PATH: `${bin}:${process.env.PATH}`,
        ALPI_STAND_DIR: join(root, 'stand'),
        TEST_WEB_ROOT: web,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const code = new Promise<number | null>((resolve) => child.once('close', resolve))
    started = { root, child, code }
    const screen = { out: '', err: '' }
    const opened = new Promise<'открыта'>((resolve) => {
      child.stdout.on('data', (chunk: Buffer) => {
        screen.out += chunk
        if (screen.out.includes('CRM открыта: ')) resolve('открыта')
      })
    })
    child.stderr.on('data', (chunk: Buffer) => {
      screen.err += chunk
    })
    return { root, child, screen, code, opened }
  }

  it('страницы не собрались — ошибка сборки на экране, код 1, стенд не запущен', async () => {
    const { root, screen, code } = upWithPage("import './net-takogo-faila.js'\n")
    expect(await code).toBe(1)
    const [error, after] = screen.err.split('Страницы CRM не собрались: ошибка выше\n')
    expect(error).toContain('net-takogo-faila.js')
    expect(after).toBe('')
    expect(screen.out).toBe('Собираю страницы CRM…\n')
    expect(existsSync(join(root, 'stand', 'run.json'))).toBe(false)
    expect(existsSync(join(root, 'stand', 'data', 'PG_VERSION'))).toBe(false)
    expect(existsSync(join(root, 'pnpm-called'))).toBe(false)
  })

  it('сборку убил сигнал — он назван, стенд не запущен', async () => {
    const { root, screen, code } = upWithPage('', "process.kill(process.pid, 'SIGKILL')")
    expect(await code).toBe(1)
    expect(screen.err).toBe('Страницы CRM не собрались: сборку остановил сигнал SIGKILL\n')
    expect(screen.out).toBe('Собираю страницы CRM…\n')
    expect(existsSync(join(root, 'stand', 'data', 'PG_VERSION'))).toBe(false)
  })

  it('собрались — без лишнего вывода, без pnpm и без переменных терминала', async () => {
    const { root, child, screen, code, opened } = upWithPage("console.log('страница')\n")
    expect(await Promise.race([opened, code]), screen.err).toBe('открыта')
    expect(screen.out).toMatch(/^Собираю страницы CRM…\nПоднимаю базу…\n/)
    expect(screen.err).toBe('')
    expect(existsSync(join(root, 'web', 'dist', 'index.html'))).toBe(true)
    expect(existsSync(join(root, 'pnpm-called'))).toBe(false)
    const seen = JSON.parse(readFileSync(join(root, 'web', 'env.json'), 'utf8'))
    expect(seen).toHaveProperty('PATH')
    for (const name of ['PIPEDRIVE_API_TOKEN', 'WEBHOOK_SECRET_KEY', 'DATABASE_URL', 'PNPM_HOME']) {
      expect(seen).not.toHaveProperty(name)
    }
    child.kill('SIGINT')
    expect(await code).toBe(0)
  }, 120_000)
})
