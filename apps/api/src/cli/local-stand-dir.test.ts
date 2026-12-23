import { spawn } from 'node:child_process'
import { once } from 'node:events'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  checkDeletable,
  checkLocation,
  DEFAULT_STAND_DIR,
  deleteStand,
  ensureStand,
  lockStand,
  openStand,
  requestedDir,
  StandError,
  standSecrets,
  stopLeftovers,
  unlockStand,
} from './local-stand-dir.ts'

// Папка локального стенда (тикет crm-pipedrive-sync/30): где её можно держать, права, секреты,
// замок и удаление. Всё — во временной папке; домашняя папка подставлена.

// На Windows стенд отказывается работать (local-stand.ts): прав 0700 и ps там нет.
const onPosix = describe.skipIf(process.platform === 'win32')
const REPO = fileURLToPath(new URL('../../../../', import.meta.url))
const mode = (path: string) => statSync(path).mode & 0o777

let base: string
let dir: string

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'stand-dir-')))
  dir = join(base, 'stand')
})

afterEach(() => {
  vi.unstubAllEnvs()
})

onPosix('место папки стенда', () => {
  it('по умолчанию — в домашней папке, вне репозитория; пустой и относительный путь — отказ', () => {
    expect(requestedDir({})).toBe(DEFAULT_STAND_DIR)
    expect(dirname(DEFAULT_STAND_DIR)).toBe(homedir())
    for (const wrong of ['', '   ', 'stand', './stand']) {
      expect(() => requestedDir({ ALPI_STAND_DIR: wrong }), JSON.stringify(wrong)).toThrow(
        StandError,
      )
    }
  })

  it('внутри рабочего дерева git — отказ: само дерево, глубже, .git-файл worktree и путь через ссылку', async () => {
    const repo = join(base, 'repo')
    mkdirSync(join(repo, '.git'), { recursive: true })
    mkdirSync(join(repo, 'a', 'b'), { recursive: true })
    const worktree = join(base, 'worktree')
    mkdirSync(worktree)
    writeFileSync(join(worktree, '.git'), 'gitdir: /nowhere')
    symlinkSync(join(repo, 'a'), join(base, 'via-link'))
    for (const inside of [
      repo,
      join(repo, 'stand'),
      join(repo, 'a', 'b', 'stand'),
      join(worktree, 'stand'),
      join(base, 'via-link', 'stand'),
      join(REPO, 'stand'),
    ]) {
      await expect(ensureStand(inside), inside).rejects.toThrow(/внутри репозитория/)
    }
    expect(existsSync(join(repo, 'stand'))).toBe(false)
  })

  it('домашняя папка, папка над ней и корень диска — отказ', async () => {
    const home = join(base, 'home', 'user')
    mkdirSync(home, { recursive: true })
    for (const wrong of [home, dirname(home), '/']) {
      await expect(checkLocation(wrong, home), wrong).rejects.toThrow(/домашняя папка/)
    }
    await expect(checkLocation(join(home, 'stand'), home)).resolves.toBe(join(home, 'stand'))
  })

  it('папки, которые копирует облако, — отказ', async () => {
    for (const cloud of [
      'Desktop',
      'Documents',
      'Library/Mobile Documents/x',
      'Library/CloudStorage/x',
      'Dropbox (Personal)',
      'OneDrive - Company',
      'Nextcloud',
      'iCloud Drive (Archive)',
      'Google Drive',
      'disk/dropbox/x',
    ]) {
      mkdirSync(join(base, cloud), { recursive: true })
      await expect(checkLocation(join(base, cloud, 'stand'), base), cloud).rejects.toThrow(/облако/)
    }
  })

  it('папка облака — ссылка на другое место: стенд в том месте — отказ', async () => {
    const home = join(base, 'home')
    mkdirSync(join(home, 'Library'), { recursive: true })
    for (const [link, target] of [
      ['OneDrive', 'disk-1'],
      ['Documents', 'disk-2'],
      ['Library/CloudStorage', 'disk-3'],
    ] as const) {
      mkdirSync(join(base, target))
      symlinkSync(join(base, target), join(home, link))
      await expect(checkLocation(join(base, target, 'stand'), home), link).rejects.toThrow(/облако/)
    }
    await expect(checkLocation(join(home, 'stand'), home)).resolves.toBe(join(home, 'stand'))
  })

  it('ссылка вместо папки — отказ', async () => {
    const target = join(base, 'target')
    mkdirSync(target, { mode: 0o700 })
    symlinkSync(target, dir)
    await expect(ensureStand(dir)).rejects.toThrow(/ссылка/)
    expect(readdirSync(target)).toEqual([])
  })
})

onPosix('права и секреты', () => {
  it('папки — 0700, секреты — 0600, случайные и те же при повторном открытии', async () => {
    const paths = await ensureStand(dir)
    for (const sub of [paths.root, paths.files, paths.archive, paths.tmp]) {
      expect(mode(sub)).toBe(0o700)
    }
    const secrets = await standSecrets(paths, true)
    expect(mode(join(dir, 'secrets.json'))).toBe(0o600)
    expect(new Set(Object.values(secrets)).size).toBe(3)
    for (const secret of Object.values(secrets)) expect(secret).toMatch(/^[0-9a-f]{64}$/)
    await ensureStand(dir)
    expect(await standSecrets(paths, true)).toEqual(secrets)
  })

  it('папка или секреты открыты другим — отказ, права не меняются', async () => {
    const paths = await ensureStand(dir)
    await standSecrets(paths, true)
    chmodSync(join(dir, 'secrets.json'), 0o644)
    await expect(standSecrets(paths)).rejects.toThrow(/chmod 600/)
    for (const [target, wide] of [
      [paths.archive, 0o750],
      [paths.root, 0o755],
    ] as const) {
      chmodSync(target, wide)
      await expect(ensureStand(dir)).rejects.toThrow(/chmod 700/)
      await expect(openStand(dir)).rejects.toThrow(/chmod 700/)
      expect(mode(target)).toBe(wide)
    }
  })

  it('база есть, а файла секретов нет — отказ, новые секреты не создаются', async () => {
    const paths = await ensureStand(dir)
    mkdirSync(paths.data, { mode: 0o700 })
    await expect(standSecrets(paths, true)).rejects.toThrow(/secrets\.json/)
    expect(existsSync(join(dir, 'secrets.json'))).toBe(false)
  })

  it('папка с чужими файлами — стенд её не занимает', async () => {
    mkdirSync(dir, { mode: 0o700 })
    writeFileSync(join(dir, 'foto.txt'), 'x')
    await expect(ensureStand(dir)).rejects.toThrow(/создал не стенд/)
    expect(readdirSync(dir)).toEqual(['foto.txt'])
  })
})

onPosix('замок', () => {
  it('работающий стенд второй раз не занять; после остановки — можно', async () => {
    const paths = await ensureStand(dir)
    await lockStand(paths)
    expect(mode(join(dir, 'run.json'))).toBe(0o600)
    await expect(lockStand(paths)).rejects.toThrow(/уже запущен/)
    await unlockStand(paths)
    await lockStand(paths)
  })

  it('замок от процесса, которого нет (тот же номер, другое время запуска), не мешает', async () => {
    const paths = await ensureStand(dir)
    writeFileSync(
      join(dir, 'run.json'),
      JSON.stringify({ stand: { pid: process.pid, started: 'Thu Jan  1 00:00:00 2026' } }),
    )
    await lockStand(paths)
    const run = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8'))
    expect(run.stand.pid).toBe(process.pid)
    expect(run.stand.started).not.toBe('Thu Jan  1 00:00:00 2026')
  })

  it('ps не ответил — это не «стенд не работает»: отказ, файлы процессов на месте', async () => {
    const paths = await ensureStand(dir)
    await lockStand(paths)
    mkdirSync(paths.data, { mode: 0o700 })
    writeFileSync(join(paths.data, 'postmaster.pid'), `${process.pid}\n`)
    const bin = join(base, 'bin')
    mkdirSync(bin)
    writeFileSync(join(bin, 'ps'), '#!/bin/sh\necho "нет памяти" >&2\nexit 1\n', { mode: 0o755 })
    vi.stubEnv('PATH', bin)
    await expect(lockStand(paths)).rejects.toThrow(/ps не ответила/)
    await expect(stopLeftovers(paths)).rejects.toThrow(/ps не ответила/)
    await expect(deleteStand(dir)).rejects.toThrow(/ps не ответила/)
    expect(existsSync(join(dir, 'run.json'))).toBe(true)
    expect(existsSync(join(paths.data, 'postmaster.pid'))).toBe(true)
  })

  it('run.json испорчен — отказ с советом, файл на месте', async () => {
    const paths = await ensureStand(dir)
    writeFileSync(join(dir, 'run.json'), '{')
    await expect(lockStand(paths)).rejects.toThrow(/не читается.*удалите этот файл/)
    await expect(deleteStand(dir)).rejects.toThrow(/не читается/)
    expect(readFileSync(join(dir, 'run.json'), 'utf8')).toBe('{')
  })

  it('номер базы стенда занят чужим PostgreSQL — его не трогает и говорит, что делать', async () => {
    const paths = await ensureStand(dir)
    mkdirSync(paths.data, { mode: 0o700 })
    const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', 'postgres'])
    try {
      await once(other, 'spawn')
      writeFileSync(join(paths.data, 'postmaster.pid'), `${other.pid}\n`)
      await expect(stopLeftovers(paths)).rejects.toThrow(/перезагрузите компьютер/)
      expect(other.exitCode).toBeNull()
      expect(existsSync(join(paths.data, 'postmaster.pid'))).toBe(true)
    } finally {
      other.kill('SIGKILL')
    }
  })
})

onPosix('удаление', () => {
  it('удаляет свою папку целиком, по ссылкам из неё не ходит', async () => {
    const paths = await ensureStand(dir)
    await standSecrets(paths, true)
    const outside = join(base, 'outside')
    mkdirSync(outside)
    writeFileSync(join(outside, 'keep.txt'), 'x')
    symlinkSync(outside, join(paths.archive, 'link'))
    writeFileSync(join(dir, '.DS_Store'), '')
    await deleteStand(dir)
    expect(existsSync(dir)).toBe(false)
    expect(readdirSync(outside)).toEqual(['keep.txt'])
  })

  it('папку подменили, пока закрывалась база прошлого запуска, — другая папка и прежняя целы', async () => {
    const paths = await ensureStand(dir)
    mkdirSync(paths.data, { mode: 0o700 })
    const moved = join(base, 'moved')
    // «База»: на остановку уносит папку стенда и кладёт на её место другой стенд — с данными.
    const swap = `
      const fs = require('node:fs')
      const [dir, moved] = process.argv.slice(-2)
      process.on('SIGINT', () => {
        fs.renameSync(dir, moved)
        fs.mkdirSync(dir + '/data', { recursive: true, mode: 0o700 })
        fs.copyFileSync(moved + '/stand.json', dir + '/stand.json')
        fs.writeFileSync(dir + '/data/vazhnoe.txt', 'x')
        process.exit(0)
      })
      setInterval(() => {}, 1000)
      console.log('ready')`
    const fakeDb = spawn(process.execPath, ['-e', swap, 'postgres', '-D', paths.data, dir, moved])
    await once(fakeDb.stdout, 'data')
    writeFileSync(join(paths.data, 'postmaster.pid'), `${fakeDb.pid}\n`)
    await expect(deleteStand(dir)).rejects.toThrow(/подменили/)
    expect(readdirSync(join(dir, 'data'))).toEqual(['vazhnoe.txt'])
    expect(existsSync(join(moved, 'data', 'postmaster.pid'))).toBe(true)
  })

  it('папку подменили, пока человек отвечал на вопрос, — отказ', async () => {
    await ensureStand(dir)
    const shown = await checkDeletable(dir)
    renameSync(dir, join(base, 'moved'))
    await ensureStand(dir)
    await expect(deleteStand(dir, shown)).rejects.toThrow(/подменили/)
    expect(existsSync(join(dir, 'stand.json'))).toBe(true)
  })

  it('не удаляет: чужую папку, ссылку на стенд, домашнюю папку, работающий стенд, папку с чужим файлом', async () => {
    const foreign = join(base, 'foreign')
    mkdirSync(foreign, { mode: 0o700 })
    writeFileSync(join(foreign, 'data'), 'x')
    await expect(deleteStand(foreign)).rejects.toThrow(/создал не стенд/)
    expect(readdirSync(foreign)).toEqual(['data'])

    const paths = await ensureStand(dir)
    symlinkSync(dir, join(base, 'link'))
    await expect(deleteStand(join(base, 'link'))).rejects.toThrow(/ссылка/)

    await lockStand(paths)
    await expect(deleteStand(dir)).rejects.toThrow(/уже запущен/)
    await unlockStand(paths)

    writeFileSync(join(dir, 'moi-zametki.txt'), 'x')
    await expect(deleteStand(dir)).rejects.toThrow(/создал не стенд/)
    expect(readdirSync(dir).sort()).toEqual([
      'archive',
      'files',
      'moi-zametki.txt',
      'stand.json',
      'tmp',
    ])

    // Домашняя папка подставлена и даже помечена как стенд: место проверяется первым.
    const home = join(base, 'home')
    mkdirSync(home, { mode: 0o700 })
    writeFileSync(join(home, 'stand.json'), readFileSync(join(dir, 'stand.json')))
    vi.stubEnv('HOME', home)
    await expect(deleteStand(home)).rejects.toThrow(/домашняя папка/)
    expect(readdirSync(home)).toEqual(['stand.json'])
    await expect(deleteStand(join(base, 'net-takoi'))).rejects.toThrow(/Стенда ещё нет/)
  })
})
