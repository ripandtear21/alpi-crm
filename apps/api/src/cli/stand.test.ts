import { mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { beforeAll, describe, expect, it } from 'vitest'
import { ensureStand, lockStand, saveRun, standSecrets } from './local-stand-dir.ts'
import { runInTerminal, slowPs } from './testing/terminal.ts'

// Ввод секрета в окне терминала (тикет crm-pipedrive-sync/30): вставленное, пока команда ещё
// готовится, не видно на экране, а эхо возвращается при любом исходе. Стенд — только папка:
// «работает» процесс теста, базы на записанном порту нет, до Pipedrive команда не доходит.

const STAND = fileURLToPath(new URL('./stand.ts', import.meta.url))
const SECRET = 'vygadanyi-sekret-0123456789'
const WORKING = /PS (\d+)\./

let env: NodeJS.ProcessEnv

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

const run = (args: string[], steps: Parameters<typeof runInTerminal>[2]) =>
  runInTerminal([process.execPath, STAND, ...args], env, steps)

describe.skipIf(process.platform === 'win32')('скрытый ввод в терминале', () => {
  beforeAll(async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), 'stand-tty-')))
    const paths = await ensureStand(join(base, 'stand'))
    await standSecrets(paths, true)
    const mine = await lockStand(paths)
    await saveRun(paths, { ...mine, webUrl: 'http://127.0.0.1:1', dbPort: 1 })
    env = {
      ...process.env,
      ALPI_STAND_DIR: paths.root,
      PATH: `${slowPs(join(base, 'bin'))}:${process.env.PATH}`,
    }
  })

  it('load: токен вставлен до вопроса, команда упала — токена на экране нет, эхо вернулось', async () => {
    const result = await run(['load'], [{ on: WORKING, act: ({ type }) => type(`${SECRET}\r`) }])
    expect(result.screen).toContain('ECONNREFUSED')
    expect(result).toMatchObject({ code: 1, echoRestored: true })
    expect(result.screen).not.toContain(SECRET)
  })

  it('probe: токен вставлен до вопроса — на экране его нет; ключи команды проверяет сам probe', async () => {
    // Неверный ключ: до базы и до Pipedrive команда не доходит.
    const result = await run(
      ['probe', '--max-tokens', '0'],
      [{ on: WORKING, act: ({ type }) => type(`${SECRET}\r`) }],
    )
    expect(result.screen).toContain('--max-tokens — целое число токенов больше нуля')
    expect(result).toMatchObject({ code: 2, echoRestored: true })
    expect(result.screen).not.toContain(SECRET)
  })

  it('owner: вставленное до вопроса принято, видно его не было; короткий пароль — отказ', async () => {
    const result = await run(
      ['owner', 'vlasnyk@example.com'],
      [
        { on: WORKING, act: ({ type }) => type('korotkyi') },
        { on: /нажмите Enter/, act: ({ type }) => type('\r') },
      ],
    )
    expect(result.screen).toContain('Пароль короче')
    expect(result).toMatchObject({ code: 2, echoRestored: true })
    expect(result.screen).not.toContain('korotkyi')
  })

  it.each([['load'], ['probe'], ['owner', 'vlasnyk@example.com']])(
    '%s: Ctrl+C до вопроса — выход 130, эхо вернулось',
    async (...args) => {
      const result = await run(args, [{ on: WORKING, act: ({ type }) => type(`${SECRET}\u0003`) }])
      expect(result).toMatchObject({ code: 130, echoRestored: true })
      expect(result.screen).not.toContain(SECRET)
    },
  )

  it('после ответа эхо возвращается сразу, а не в конце команды', async () => {
    const module = new URL('./hidden-input.ts', import.meta.url).href
    const script = `
      const { readHidden } = await import(${JSON.stringify(module)})
      console.log(\`длина \${(await readHidden('Вопрос? ')).length}\`)
      setTimeout(() => {}, 1500)`
    const result = await runInTerminal(
      [process.execPath, '--input-type=module', '-e', script],
      env,
      [
        { on: /Вопрос/, act: ({ type }) => type(`${SECRET}\r`) },
        { on: /длина \d+/, act: ({ type }) => type('teper-vidno') },
      ],
    )
    expect(result.screen).toContain(`длина ${SECRET.length}`)
    expect(result.screen).toMatch(/teper-vidno[\s\S]*CODE=0/)
    expect(result.screen).not.toContain(SECRET)
  })

  it.each([
    ['load', 'до вопроса', WORKING],
    ['probe', 'до вопроса', WORKING],
    ['owner', 'до вопроса', WORKING],
    ['owner', 'на вопросе', /Придумайте пароль/],
  ])('%s: окно закрыли %s — процесс не остаётся', async (command, _, moment) => {
    let pid = 0
    await run(command === 'owner' ? ['owner', 'vlasnyk@example.com'] : [command], [
      {
        on: WORKING,
        act: ({ closeWindow }, match) => {
          pid = Number(match[1])
          if (moment === WORKING) closeWindow()
        },
      },
      { on: moment, act: ({ closeWindow }) => closeWindow() },
    ])
    expect(pid).toBeGreaterThan(0)
    await expect.poll(() => alive(pid), { timeout: 10_000 }).toBe(false)
  })

  it.each([
    // Загрузка держит процесс, и первое обращение к stdout — уже после закрытия окна.
    [
      'пока грузились модули',
      `for (const until = Date.now() + 1500; Date.now() < until; );
       process.stdout.write('')`,
    ],
    // Вместо SIGHUP — только конец ввода; процесс держит незаконченная работа.
    [
      'а SIGHUP не пришёл',
      `process.removeAllListeners('SIGHUP').on('SIGHUP', () => {})
       setTimeout(() => {}, 600_000)`,
    ],
  ])('окно закрыли, %s — процесс не остаётся', async (_, work) => {
    const module = new URL('./hidden-input.ts', import.meta.url).href
    const script = `
      const { writeSync } = await import('node:fs')
      const input = (await import(${JSON.stringify(module)})).hideInput()
      writeSync(2, 'ROBOTA ' + process.pid + '.')
      ${work}
      await input.read('Вопрос? ')`
    let pid = 0
    // Без sh: со своей оболочкой macOS закрывает терминал иначе, и первый случай не виден.
    await runInTerminal(
      [process.execPath, '--input-type=module', '-e', script],
      env,
      [
        {
          on: /ROBOTA (\d+)\./,
          act: ({ closeWindow }, match) => {
            pid = Number(match[1])
            closeWindow()
          },
        },
      ],
      { shell: false },
    )
    expect(pid).toBeGreaterThan(0)
    await expect.poll(() => alive(pid), { timeout: 10_000 }).toBe(false)
  })

  it('SIGTERM во время вопроса — выход 143, эхо вернулось', async () => {
    let pid = 0
    const result = await run(
      ['owner', 'vlasnyk@example.com'],
      [
        {
          on: WORKING,
          act: (_, match) => {
            pid = Number(match[1])
          },
        },
        {
          on: /Придумайте пароль/,
          act: ({ type }) => {
            type(SECRET)
            setTimeout(() => process.kill(pid, 'SIGTERM'), 300)
          },
        },
      ],
    )
    expect(result).toMatchObject({ code: 143, echoRestored: true })
    expect(result.screen).not.toContain(SECRET)
  })

  it('команда, которая не кончается, убита по пределу вместе с потомками', async () => {
    let pid = 0
    const stuck = runInTerminal(
      ['sh', '-c', 'trap "" HUP; sleep 600 & echo "SLEEP $!."; wait'],
      env,
      [
        {
          on: /SLEEP (\d+)\./,
          act: (_, match) => {
            pid = Number(match[1])
          },
        },
      ],
      { limitMs: 2_000 },
    )
    await expect(stuck).rejects.toThrow('не появилось /CODE=')
    expect(pid).toBeGreaterThan(0)
    await expect.poll(() => alive(pid)).toBe(false)
  })
})
