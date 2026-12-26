import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { sql } from 'kysely'
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest'
import { createDb } from '../index.ts'
import { startTestDatabase, type TestDatabase } from './index.ts'
import { createTempDir, DATABASE_DIRS, removeLeftovers } from './leftovers.ts'

const HOUR = 60 * 60 * 1000
/** Старше суток: брошенная и без записи о прогоне. */
const OLD = 25 * HOUR
const MINUTE = 60 * 1000
const interruptedRun = fileURLToPath(new URL('./fixtures/interrupted-run.ts', import.meta.url))

// Все папки и процессы — выдуманные, в своей временной папке: общая не читается и не меняется.
describe('уборка папок прерванных прогонов', () => {
  let parentDir: string
  let warn: MockInstance<typeof console.warn>
  const children: ChildProcess[] = []
  const databases: TestDatabase[] = []
  /** Серверы без родителя, которых тест мог не остановить. */
  const orphans: number[] = []

  beforeEach(async () => {
    parentDir = await mkdtemp(path.join(tmpdir(), 'alpi-leftovers-'))
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    for (const db of databases.splice(0)) await db.stop()
    for (const child of children.splice(0)) child.kill('SIGKILL')
    for (const pid of orphans.splice(0)) if (isAlive(pid)) process.kill(pid, 'SIGQUIT')
    await rm(parentDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  })

  const clean = () => removeLeftovers(parentDir, DATABASE_DIRS)
  const left = async () => (await readdir(parentDir)).sort()
  const warnings = () => warn.mock.calls.map(([text]) => String(text))

  interface Folder {
    /** Первая строка postmaster.pid; нет — файла нет. */
    pid?: number | string
    owner?: { pid: number; started: string } | string
    age?: number
  }

  /** Папка, какую оставляет прерванный прогон. */
  async function folder(name: string, { pid, owner, age = OLD }: Folder = {}): Promise<string> {
    const dir = path.join(parentDir, name)
    await mkdir(path.join(dir, 'data', 'base'), { recursive: true })
    await writeFile(path.join(dir, 'data', 'PG_VERSION'), '18\n')
    if (pid !== undefined) {
      const lines = `${pid}\n${path.join(dir, 'data')}\n1766583000\n5432\n`
      await writeFile(path.join(dir, 'data', 'postmaster.pid'), lines)
    }
    if (owner !== undefined) {
      const text = typeof owner === 'string' ? owner : JSON.stringify(owner)
      await writeFile(path.join(dir, 'owner.json'), text)
    }
    await setAge(dir, age)
    return dir
  }

  /** Посторонняя программа, которой достался номер процесса. */
  async function otherProgram(): Promise<number> {
    const child = spawn('sleep', ['600'], { stdio: 'ignore' })
    children.push(child)
    await once(child, 'spawn')
    return child.pid ?? 0
  }

  /** Номер завершившегося процесса. */
  async function deadPid(): Promise<number> {
    const child = spawn('sleep', ['0'], { stdio: 'ignore' })
    await once(child, 'exit')
    return child.pid ?? 0
  }

  async function database(): Promise<{ dir: string; pid: number; url: string }> {
    const before = await left()
    const db = await startTestDatabase({ parentDir })
    databases.push(db)
    const isNew = (name: string) => /^alpi-pg-\w{6}$/.test(name) && !before.includes(name)
    const name = (await left()).find(isNew) ?? ''
    const dir = path.join(parentDir, name)
    return { dir, pid: await serverPid(dir), url: db.connectionString }
  }

  it('старые папки без сервера убраны: с записью о прогоне, без неё и недоубранная', async () => {
    const pid = await deadPid()
    const started = 'Thu Dec 24 09:00:00 2026'
    await folder('alpi-pg-aaaaaa')
    await folder('alpi-pg-BBBB22', { pid })
    await folder('alpi-pg-cccccc', { pid, owner: { pid, started } })
    await folder('alpi-pg-dddddd', { owner: '{"pid":' })
    await folder('alpi-pg-eeeeee-removing-123')
    await setAge(await mkdirIn('alpi-pg-ffffff'), OLD)

    await clean()

    expect(await left()).toEqual([])
    expect(warnings()).toEqual([])
  })

  it('моложе двух часов, а без записи о прогоне моложе суток — остаётся; считается и время папки данных', async () => {
    const owner = { pid: await deadPid(), started: 'Thu Dec 24 09:00:00 2026' }
    await folder('alpi-pg-young1', { owner, age: 2 * HOUR - 5 * MINUTE })
    await folder('alpi-pg-older1', { owner, age: 2 * HOUR + 5 * MINUTE })
    await folder('alpi-pg-young2', { age: 24 * HOUR - 5 * MINUTE })
    await folder('alpi-pg-older2', { age: 24 * HOUR + 5 * MINUTE })
    await folder('alpi-pg-young3', { owner: '{"pid":', age: 24 * HOUR - 5 * MINUTE })
    const stopped = await folder('alpi-pg-ended1', { owner })
    // Сервер работал долго и только что остановлен: прогон ещё убирает за собой сам.
    await utimes(path.join(stopped, 'data'), new Date(), new Date())
    // Папку прямо сейчас убирает соседний запуск: новое время — только у неё самой.
    const removing = await folder('alpi-pg-ended2-removing-7', { owner })
    await utimes(removing, new Date(), new Date())

    await clean()

    expect(await left()).toEqual([
      'alpi-pg-ended1',
      'alpi-pg-ended2-removing-7',
      'alpi-pg-young1',
      'alpi-pg-young2',
      'alpi-pg-young3',
    ])
    expect(warnings()).toEqual([])
  })

  it('чужие имена — остаются', async () => {
    const names = [
      'alpi-pg',
      'alpi-pg-',
      'alpi-pg-abc',
      'alpi-pg-abcdefg',
      'alpi-pg-abc-ef',
      'alpi-pg-abcdef.bak',
      'alpi-pg-abcdef-removing-',
      'alpi-pg-abcdef-removing-1-copy',
      'alpi-start-failure-abcdef',
      'my-alpi-pg-abcdef',
      'pipedrive-bench-abcdef',
    ]
    for (const name of names) await folder(name)

    await clean()

    expect(await left()).toEqual(names.sort())
    expect(warnings()).toEqual([])
  })

  it('папка другого пользователя — остаётся', async () => {
    await folder('alpi-pg-aaaaaa')
    vi.spyOn(process, 'getuid').mockReturnValue((process.getuid?.() ?? 0) + 1)

    await clean()

    expect(await left()).toEqual(['alpi-pg-aaaaaa'])
  })

  it('символические ссылки и постороннее внутри — остаются с предупреждением, цель ссылки цела', async () => {
    const outside = await folder('outside')
    await writeFile(path.join(outside, 'data', 'важное.txt'), 'не удалять')
    await setAge(outside, OLD)
    await symlink(outside, path.join(parentDir, 'alpi-pg-link01'))
    const inner = await mkdirIn('alpi-pg-link02')
    await symlink(path.join(outside, 'data'), path.join(inner, 'data'))
    await setAge(inner, OLD)
    const strange = await folder('alpi-pg-strang')
    await writeFile(path.join(strange, 'notes.txt'), 'чужое')
    await setAge(strange, OLD)

    await clean()

    expect(await left()).toEqual(['alpi-pg-link01', 'alpi-pg-link02', 'alpi-pg-strang', 'outside'])
    expect(await readFile(path.join(outside, 'data', 'важное.txt'), 'utf8')).toBe('не удалять')
    expect(warnings().sort()).toEqual([
      expect.stringMatching(/alpi-pg-link01 оставлена: это не папка/),
      expect.stringMatching(/alpi-pg-link02 оставлена: data — символическая ссылка/),
      expect.stringMatching(/alpi-pg-strang оставлена: внутри постороннее: notes\.txt/),
    ])
  })

  it('номер из postmaster.pid занят другой программой — папка убрана, программа работает', async () => {
    const pid = await otherProgram()
    await folder('alpi-pg-aaaaaa', { pid })

    await clean()

    expect(await left()).toEqual([])
    expect(isAlive(pid)).toBe(true)
  })

  it.each(['', 'abc', '0', '1', '-1', '12 34', '99999999999'])(
    'в postmaster.pid не номер процесса (%j) — остаётся с предупреждением',
    async (pid) => {
      await folder('alpi-pg-aaaaaa', { pid })

      await clean()

      expect(await left()).toEqual(['alpi-pg-aaaaaa'])
      expect(warnings()).toEqual([expect.stringContaining('нет номера процесса')])
    },
  )

  it('прогон ещё идёт — остаётся и без сервера; его номер достался другому процессу — убрана', async () => {
    const live = await createTempDir(parentDir, DATABASE_DIRS)
    const owner = JSON.parse(await readFile(path.join(live, 'owner.json'), 'utf8'))
    expect(owner).toEqual({ pid: process.pid, started: expect.stringMatching(/ \d\d:\d\d:\d\d /) })
    await setAge(live, OLD)
    await folder('alpi-pg-reused', {
      owner: { pid: process.pid, started: 'Thu Dec 24 09:00:00 2020' },
    })

    await clean()

    expect(await left()).toEqual([path.basename(live)])
    expect(warnings()).toEqual([])
  })

  it('работающая база: остаётся, пока идёт её прогон, и если неизвестно, чья она', async () => {
    const { dir, pid, url } = await database()
    await setAge(dir, OLD)
    await clean()
    expect(warnings()).toEqual([])

    // Часы перевели: время запуска прогона не сходится, но сервер — по-прежнему его потомок.
    const started = 'Thu Dec 24 09:00:00 2020'
    await writeFile(path.join(dir, 'owner.json'), JSON.stringify({ pid: process.pid, started }))
    await setAge(dir, OLD)
    await clean()
    expect(warnings()).toEqual([expect.stringMatching(/работает, и родитель у него прежний/)])

    // Папка от обвязки без записи о прогоне.
    warn.mockClear()
    await rm(path.join(dir, 'owner.json'))
    await setAge(dir, OLD)
    await clean()
    expect(warnings()).toEqual([expect.stringMatching(/работает, а кто его запустил, не записано/)])

    // Номер процесса умершего сервера достался PostgreSQL с другой папкой.
    warn.mockClear()
    await setAge(dir, 0)
    const dead = { pid: await deadPid(), started }
    await folder('alpi-pg-aaaaaa', { pid, owner: dead })
    await clean()
    expect(warnings()).toEqual([
      expect.stringMatching(/alpi-pg-aaaaaa оставлена: процесс \d+ похож на PostgreSQL/),
    ])

    expect(await left()).toEqual(['alpi-pg-aaaaaa', path.basename(dir)].sort())
    expect(await answers(url)).toBe(true)
  }, 120_000)

  it.each(['прогон завершился', 'номер прогона достался другому процессу'])(
    'сервер без родителя (%s) остановлен, папка убрана; два одновременных запуска проходят',
    async (state) => {
      const run = spawn(process.execPath, [interruptedRun, parentDir], {
        stdio: ['ignore', 'pipe', 'inherit'],
      })
      children.push(run)
      await once(run.stdout, 'data')
      const [name = ''] = await left()
      const dir = path.join(parentDir, name)
      const pid = await serverPid(dir)
      orphans.push(pid)
      run.kill('SIGKILL')
      await once(run, 'exit')
      expect(isAlive(pid)).toBe(true)
      if (state !== 'прогон завершился') {
        const started = 'Thu Dec 24 09:00:00 2020'
        await writeFile(path.join(dir, 'owner.json'), JSON.stringify({ pid: process.pid, started }))
      }

      // Прогон прерван недавно — сервер и папка на месте.
      await clean()
      expect(await left()).toEqual([name])
      expect(isAlive(pid)).toBe(true)

      await setAge(dir, OLD)
      for (const other of ['alpi-pg-aaaaaa', 'alpi-pg-bbbbbb', 'alpi-pg-cccccc']) {
        await folder(other)
      }
      const started = await Promise.all([
        startTestDatabase({ parentDir }),
        startTestDatabase({ parentDir }),
      ])
      databases.push(...started)

      expect(isAlive(pid)).toBe(false)
      expect(await left()).toHaveLength(2)
      for (const db of started) expect(await answers(db.connectionString)).toBe(true)
      expect(warnings().filter((text) => !text.startsWith('Останавливаем PostgreSQL'))).toEqual([])
      expect(warnings()).toContainEqual(expect.stringContaining(String(pid)))
    },
    180_000,
  )

  it('две уборки сразу: каждую папку убирает одна, вторая её пропускает', async () => {
    const names = Array.from({ length: 30 }, (_, i) => `alpi-pg-${String(i).padStart(6, 'x')}`)
    for (const name of names) await folder(name)

    await Promise.all([clean(), clean(), clean()])

    expect(await left()).toEqual([])
    expect(warnings()).toEqual([])
  })

  it('ps не отвечает — папка остаётся с предупреждением, база запускается', async () => {
    await folder('alpi-pg-aaaaaa', { pid: await otherProgram() })
    const bin = await mkdirIn('bin')
    await writeFile(path.join(bin, 'ps'), '#!/bin/sh\necho "нет памяти" >&2\nexit 1\n', {
      mode: 0o755,
    })
    vi.stubEnv('PATH', `${bin}:${process.env.PATH}`)

    const { url } = await database()

    expect(await answers(url)).toBe(true)
    expect(await left()).toContain('alpi-pg-aaaaaa')
    expect(warnings()).toContainEqual(
      expect.stringMatching(/alpi-pg-aaaaaa оставлена: ps не ответил о процессе/),
    )
  }, 120_000)

  /** Подставной ps: на каждый вопрос — следующий ответ, последний повторяется. */
  async function fakePs(...answers: string[]): Promise<{ asked: () => Promise<number> }> {
    const bin = await mkdirIn('bin')
    const [asked, replies] = [path.join(bin, 'asked'), path.join(bin, 'replies')]
    await writeFile(asked, '')
    await writeFile(replies, answers.map((line) => `${line}\n`).join(''))
    const script = [
      '#!/bin/sh',
      `echo >> '${asked}'`,
      `n=$(($(wc -l < '${asked}')))`,
      `head -n "$n" '${replies}' | tail -n 1`,
    ]
    await writeFile(path.join(bin, 'ps'), `${script.join('\n')}\n`, { mode: 0o755 })
    vi.stubEnv('PATH', `${bin}:${process.env.PATH}`)
    return { asked: async () => (await readFile(asked, 'utf8')).length }
  }

  /** Ответ ps о своём процессе. */
  const psLine = (state: string, args: string) =>
    `${state} 1 ${process.getuid?.()} Thu Dec 24 09:00:00 2026 ${args}`

  it('сервер завершается, и ps уже не видит его командную строку — папка убрана без предупреждений', async () => {
    await folder('alpi-pg-aaaaaa', { pid: await otherProgram() })
    const ps = await fakePs(psLine('S', '[postgres]'), psLine('Z', '[postgres] <defunct>'))

    await clean()

    expect(await left()).toEqual(['bin'])
    expect(warnings()).toEqual([])
    expect(await ps.asked()).toBe(2)
  })

  it('командной строки у процесса нет и дальше — папка остаётся с предупреждением, процесс работает', async () => {
    const pid = await otherProgram()
    await folder('alpi-pg-aaaaaa', { pid })
    const ps = await fakePs(psLine('S', '[postgres]'))

    await removeLeftovers(parentDir, DATABASE_DIRS, { stopServerMs: 300 })

    expect(await left()).toEqual(['alpi-pg-aaaaaa', 'bin'])
    expect(warnings()).toEqual([
      expect.stringMatching(/alpi-pg-aaaaaa оставлена: процесс \d+ похож на PostgreSQL/),
    ])
    expect(await ps.asked()).toBeGreaterThan(1)
    vi.unstubAllEnvs()
    expect(isAlive(pid)).toBe(true)
  })

  it('командная строка появилась: PostgreSQL с другой папкой — папка остаётся с предупреждением', async () => {
    await folder('alpi-pg-aaaaaa', { pid: await otherProgram() })
    const other = '/usr/lib/postgresql/18/bin/postgres -D /srv/other/data -p 5432'
    const ps = await fakePs(psLine('S', '[postgres]'), psLine('S', other))

    await clean()

    expect(await left()).toEqual(['alpi-pg-aaaaaa', 'bin'])
    expect(warnings()).toEqual([
      expect.stringMatching(/alpi-pg-aaaaaa оставлена: процесс \d+ похож на PostgreSQL/),
    ])
    expect(await ps.asked()).toBe(2)
  })

  it('папка не удаляется — предупреждение, остальные убраны, база запускается', async () => {
    const stuck = path.join(await folder('alpi-pg-aaaaaa'), 'data')
    await chmod(stuck, 0o500)
    await folder('alpi-pg-bbbbbb')

    const claimed = path.join(parentDir, `alpi-pg-aaaaaa-removing-${process.pid}`)
    try {
      const { dir, url } = await database()

      expect(await answers(url)).toBe(true)
      expect(await left()).toEqual([path.basename(claimed), path.basename(dir)].sort())
      expect(warnings()).toEqual([expect.stringMatching(/alpi-pg-aaaaaa оставлена: E/)])
      // Её возьмёт следующий запуск, но не сейчас: время папки новое.
      expect(Date.now() - (await lstat(claimed)).mtimeMs).toBeLessThan(HOUR)
    } finally {
      await chmod(path.join(claimed, 'data'), 0o700).catch(() => chmod(stuck, 0o700))
    }

    // Причина ушла, папка постарела — следующая уборка доводит дело до конца.
    warn.mockClear()
    await setAge(claimed, OLD)
    await clean()
    expect(await left()).not.toContain(path.basename(claimed))
    expect(warnings()).toEqual([])
  }, 120_000)

  it('нет старых папок — ps не запускается; временной папки нет — только предупреждение', async () => {
    const bin = await mkdirIn('bin')
    await writeFile(path.join(bin, 'ps'), `#!/bin/sh\ntouch '${bin}/called'\nexit 1\n`, {
      mode: 0o755,
    })
    vi.stubEnv('PATH', `${bin}:${process.env.PATH}`)
    const pid = await otherProgram()
    for (let i = 10; i < 70; i++) await folder(`alpi-pg-new0${i}`, { pid, age: 0 })

    await clean()
    expect(await readdir(bin)).toEqual(['ps'])
    expect(warnings()).toEqual([])

    await removeLeftovers(path.join(parentDir, 'нет'), DATABASE_DIRS)
    expect(warnings()).toEqual([expect.stringMatching(/не убраны: ENOENT/)])
  })

  async function mkdirIn(name: string): Promise<string> {
    const dir = path.join(parentDir, name)
    await mkdir(dir)
    return dir
  }
})

/** Папка и всё, что прямо в ней, изменены `age` мс назад. */
async function setAge(dir: string, age: number): Promise<void> {
  const time = new Date(Date.now() - age)
  for (const entry of await readdir(dir)) {
    const inner = path.join(dir, entry)
    if (!(await lstat(inner)).isSymbolicLink()) await utimes(inner, time, time)
  }
  await utimes(dir, time, time)
}

async function serverPid(dir: string): Promise<number> {
  return Number((await readFile(path.join(dir, 'data', 'postmaster.pid'), 'utf8')).split('\n')[0])
}

/** Процесс работает; завершившийся, чей код выхода ещё не забрали, — нет. */
function isAlive(pid: number): boolean {
  try {
    const state = execFileSync('ps', ['-o', 'state=', '-p', String(pid)], { encoding: 'utf8' })
    return !state.trim().startsWith('Z')
  } catch {
    return false
  }
}

async function answers(url: string): Promise<boolean> {
  const db = createDb(url)
  try {
    const { rows } = await sql<{ one: number }>`select 1 as one`.execute(db)
    return rows[0]?.one === 1
  } finally {
    await db.destroy()
  }
}
