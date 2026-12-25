import { type ChildProcess, spawn } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

// `pnpm stand up` со сборкой страниц (тикет crm-pipedrive-sync/47): настоящий Vite, но страницы —
// маленькие, во временной папке: apps/web тест не трогает. Остальное о стенде — local-stand.test.ts.

const onPosix = describe.skipIf(process.platform === 'win32')
const STAND = new URL('./local-stand.ts', import.meta.url).href
const UP = `
  const { runLocalStand } = await import(${JSON.stringify(STAND)})
  process.exitCode = await runLocalStand(['up'], { env: process.env, webRoot: process.env.TEST_WEB_ROOT })
`
/** Есть в терминале, но в сборку попасть не должно. */
const EXTRA = {
  PIPEDRIVE_API_TOKEN: 'vygadanyi-token-iz-okruzheniya-0123',
  DATABASE_URL: 'postgres://nobody:nothing@127.0.0.1:1/none',
  PNPM_HOME: '/net/takoi/papki',
}

let child: ChildProcess | undefined

afterEach(async () => {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  const exited = new Promise((resolve) => child?.once('exit', resolve))
  child.kill('SIGINT')
  await exited
})

/** Страницы с таким скриптом собираются, стенд поднимается; `code` — после его завершения. */
function up(script: string) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'stand-build-')))
  const web = join(root, 'web')
  const bin = join(root, 'bin')
  const dir = join(root, 'stand')
  mkdirSync(web)
  mkdirSync(bin)
  writeFileSync(join(web, 'index.html'), '<script type="module" src="/main.js"></script>\n')
  writeFileSync(join(web, 'main.js'), script)
  // Сборка записывает своё окружение: его видно и после её завершения.
  writeFileSync(
    join(web, 'vite.config.mjs'),
    `import { writeFileSync } from 'node:fs'
writeFileSync('env.json', JSON.stringify(process.env))
export default {}
`,
  )
  // Вместо pnpm — отметка о запуске: стенду он не нужен.
  writeFileSync(join(bin, 'pnpm'), `#!/bin/sh\ntouch '${root}/pnpm-called'\nexit 1\n`, {
    mode: 0o755,
  })
  const stand = spawn(process.execPath, ['--input-type=module', '-e', UP], {
    env: {
      ...process.env,
      ...EXTRA,
      PATH: `${bin}:${process.env.PATH}`,
      ALPI_STAND_DIR: dir,
      TEST_WEB_ROOT: web,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child = stand
  const screen = { out: '', err: '' }
  const code = new Promise<number | null>((resolve) => stand.once('close', resolve))
  const opened = new Promise<void>((resolve) => {
    stand.stdout.on('data', (chunk: Buffer) => {
      screen.out += chunk
      if (screen.out.includes('CRM открыта: ')) resolve()
    })
  })
  stand.stderr.on('data', (chunk: Buffer) => {
    screen.err += chunk
  })
  return { root, web, dir, stand, screen, code, opened }
}

onPosix('stand up со сборкой страниц', () => {
  it('страницы не собрались — ошибка сборки на экране, код 1, стенд не запущен', async () => {
    const { root, dir, screen, code } = up("import './net-takogo-faila.js'\n")
    expect(await code).toBe(1)
    const [error = '', after] = screen.err.split('Страницы CRM не собрались: ошибка выше\n')
    expect(error).toContain('net-takogo-faila.js')
    expect(after).toBe('')
    expect(screen.out).toBe('Собираю страницы CRM…\n')
    expect(existsSync(join(dir, 'run.json'))).toBe(false)
    expect(existsSync(join(dir, 'data', 'PG_VERSION'))).toBe(false)
    expect(existsSync(join(root, 'pnpm-called'))).toBe(false)
  })

  it('собрались — без лишнего вывода, без pnpm и без переменных терминала', async () => {
    const { root, web, stand, screen, code, opened } = up("console.log('страница')\n")
    expect(await Promise.race([opened, code]), screen.err).toBeUndefined()
    expect(screen.out).toMatch(/^Собираю страницы CRM…\nПоднимаю базу…\n/)
    expect(screen.err).toBe('')
    expect(existsSync(join(web, 'dist', 'index.html'))).toBe(true)
    expect(existsSync(join(root, 'pnpm-called'))).toBe(false)
    const env = JSON.parse(readFileSync(join(web, 'env.json'), 'utf8'))
    expect(env).toHaveProperty('PATH')
    for (const name of Object.keys(EXTRA)) expect(env).not.toHaveProperty(name)
    stand.kill('SIGINT')
    expect(await code).toBe(0)
  }, 120_000)
})
