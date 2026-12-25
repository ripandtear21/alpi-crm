import { spawn } from 'node:child_process'
import { once } from 'node:events'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDb } from '@alpi/db'
import { sql } from 'kysely'
import { describe, expect, it } from 'vitest'
import { createPipedriveClient } from '../pipedrive-filters/client.ts'
import { NO_DISK_SPACE } from './issues.ts'
import { LOAD_TOKEN } from './load-fake.ts'
import { type ReconcileOptions, runReconcile } from './reconcile.ts'
import { filesPrefix, removeReconcileLeftovers } from './reconcile-files.ts'
import { type Base, load, loadBench, NOW, openBase, syncOptions } from './testing/load-bench.ts'

// Временные файлы ночной сверки (тикет crm-pipedrive-sync/40): права, уборка, нехватка места, пропавший и
// обрезанный файл. Настоящий PostgreSQL против поддельного Pipedrive, данные выдуманные.

loadBench()

const GB = 1024 ** 3
const reconcile = (base: Base, extra: Partial<ReconcileOptions> = {}) =>
  runReconcile({ ...syncOptions(base), databaseUrl: base.appUrl, ...extra })
/** Уборка при запуске api; журнал — ответом. */
async function start({ app: db, appUrl: databaseUrl }: Base): Promise<string[]> {
  const lines: string[] = []
  await removeReconcileLeftovers({ db, databaseUrl, log: (line) => lines.push(line) })
  return lines
}

/** Папки временных файлов базы. */
async function folders(base: Base): Promise<string[]> {
  const prefix = await filesPrefix(base.app, base.appUrl)
  return readdirSync(tmpdir())
    .filter((name) => name.startsWith(prefix))
    .map((name) => join(tmpdir(), name))
}
/** Файлы папки со всеми вложенными. */
const filesOf = (dir: string) =>
  readdirSync(dir, { recursive: true, withFileTypes: true }).flatMap((entry) =>
    entry.isFile() ? [join(entry.parentPath, entry.name)] : [],
  )

/** Pipedrive, который перед ответом на первую страницу заметок (последний список) вызывает `act`. */
function beforeNotes(base: Base, act: () => Promise<void>) {
  let done = false
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (!done && new URL(String(input)).pathname === '/v1/notes') {
      done = true
      await act()
    }
    return base.fake.fetch(input, init)
  }) as typeof globalThis.fetch
  const now = () => NOW.getTime()
  return createPipedriveClient({ token: LOAD_TOKEN, fetch, sleep: async () => {}, now })
}

/** Сколько сделок живо в CRM и когда последняя изменилась. */
async function deals(base: Base) {
  const { rows } = await sql<{ live: number; at: Date }>`
    select count(*) filter (where deleted_at is null)::int as live, max(updated_at) as at from deal
  `.execute(base.owner)
  return rows[0]
}
async function openIssues(base: Base): Promise<string[]> {
  const { rows } = await sql<{ code: string }>`
    select code from pipedrive_issue where project_id is null and resolved_at is null order by 1
  `.execute(base.owner)
  return rows.map((row) => row.code)
}
/** Загруженная база, в чьём Pipedrive с тех пор удалили сделку и поправили другую. */
async function changedBase(name: string): Promise<Base> {
  const base = await openBase(name, () => {})
  await load(base)
  base.fake.state.deals.delete(1011)
  base.fake.change('deals', 1012, { update_time: '2026-03-01T10:00:00Z', title: 'Правка' })
  return base
}

describe('временные файлы ночной сверки', () => {
  it('папка и файлы закрыты, после сверки их нет', async () => {
    const base = await openBase('files_modes', () => {})
    await load(base)
    let modes: number[] = []
    const client = beforeNotes(base, async () => {
      const [dir = ''] = await folders(base)
      const files = filesOf(dir)
      expect(files.map((file) => file.split(/[\\/]/).at(-1))).toEqual(
        expect.arrayContaining(['deals.jsonl', 'persons.jsonl', 'activities.jsonl']),
      )
      modes = [dir, join(dir, NOW.toISOString().slice(0, 10)), ...files].map(
        (path) => statSync(path).mode & 0o777,
      )
    })
    expect((await reconcile(base, { client })).status).toBe('done')
    if (process.platform !== 'win32') {
      expect(new Set(modes.slice(0, 2))).toEqual(new Set([0o700]))
      expect(new Set(modes.slice(2))).toEqual(new Set([0o600]))
    }
    expect(await folders(base)).toEqual([])
  })

  it('обрыв чтения: папки нет, в CRM ничего не изменилось; следующая ночь доводит до конца', async () => {
    const base = await changedBase('files_break')
    const before = await deals(base)
    const client = beforeNotes(base, async () => {
      throw new TypeError('мережі немає')
    })
    await expect(reconcile(base, { client })).rejects.toThrow('Pipedrive недоступен')
    expect(await folders(base)).toEqual([])
    expect(await deals(base)).toEqual(before)

    expect((await reconcile(base)).status).toBe('done')
    expect((await deals(base))?.live).toBe((before?.live ?? 0) - 1)
  })

  it.each([
    ['до начала', 0],
    ['посреди выгрузки', 5],
  ])(
    'места не хватило %s: понятная проблема, в CRM ничего не записано; место появилось — проблема снята',
    async (_, enough) => {
      const base = await changedBase(`files_disk_${enough}`)
      const before = await deals(base)
      const requests = base.fake.requests.length
      let asked = 0
      const freeBytes = async () => (++asked > enough ? 1.5 * GB : 3 * GB)
      await expect(reconcile(base, { freeBytes })).rejects.toThrow(
        'На диске не хватает места для временных файлов сверки: свободно 1536 МБ, нужно оставить 2048 МБ',
      )
      expect(await openIssues(base)).toContain(NO_DISK_SPACE)
      // Места нет с самого начала — Pipedrive не спрашивают.
      expect(base.fake.requests.length > requests).toBe(enough > 0)
      expect(await folders(base)).toEqual([])
      expect(await deals(base)).toEqual(before)

      // Предел задают настройкой.
      expect((await reconcile(base, { freeBytes, minFreeMb: 1024 })).status).toBe('done')
      expect(await openIssues(base)).not.toContain(NO_DISK_SPACE)
      expect((await deals(base))?.live).toBe((before?.live ?? 0) - 1)
    },
  )

  it('диск заполнился при записи (ENOSPC) — та же проблема', async () => {
    const base = await changedBase('files_enospc')
    // Настоящий полный диск не подставить: отказ приходит оттуда, где о диске спрашивают.
    const freeBytes = async () => {
      throw Object.assign(new Error('диск полон'), { code: 'ENOSPC' })
    }
    await expect(reconcile(base, { freeBytes })).rejects.toThrow('На диске не хватает места')
    expect(await openIssues(base)).toContain(NO_DISK_SPACE)
  })

  it.each([
    ['целиком пропал', 'files_lost', 1, (file: string) => rmSync(file)],
    ['целиком обрезан', 'files_cut', 1, (file: string) => truncateSync(file, 2000)],
    ['без полей пропал', 'files_lost_short', 0, (file: string) => rmSync(file)],
    ['без полей обрезан', 'files_cut_short', 0, (file: string) => truncateSync(file, 2000)],
  ])('файл сделок %s — сверка остановлена до корзины', async (_, name, which, spoil) => {
    const base = await changedBase(name)
    const before = await deals(base)
    const client = beforeNotes(base, async () => {
      const [dir = ''] = await folders(base)
      // Короткий файл меньше полного.
      const files = filesOf(dir).filter((path) => path.endsWith('deals.jsonl'))
      files.sort((a, b) => statSync(a).size - statSync(b).size)
      expect(files).toHaveLength(2)
      spoil(files[which] ?? '')
    })
    await expect(reconcile(base, { client })).rejects.toThrow(
      'Временный файл списка deals пропал или изменился',
    )
    expect(await deals(base)).toEqual(before)
    expect(await folders(base)).toEqual([])
  })

  it.each([
    ['следующая сверка', 'files_left', async (base: Base) => void (await reconcile(base))],
    ['запуск api', 'files_left_start', async (base: Base) => void (await start(base))],
  ])('остатки убитой сверки этой базы убирает %s, чужие папки целы', async (_, name, clean) => {
    const base = await openBase(name, () => {})
    await load(base)
    const prefix = await filesPrefix(base.app, base.appUrl)
    const [alpi = '', franch = ''] = ['alpi', 'franch'].map(
      (code) => base.projects.find((p) => p.code === code)?.id,
    )
    expect(prefix).toContain(alpi)
    // Проект по умолчанию мог смениться: остаток — с id любого проекта базы.
    const folder = (name: string) => mkdtempSync(join(tmpdir(), name))
    const left = [folder(prefix), folder(prefix.replace(alpi, franch))]
    for (const dir of left) {
      mkdirSync(join(dir, '2026-12-13'))
      writeFileSync(join(dir, '2026-12-13', 'deals.jsonl'), '{"id":1}\n')
    }
    // Другая база того же сервера и копия этой — с тем же id проекта и номером базы — на другом.
    const other = await openBase(`${name}_other`, () => {})
    const copy = new URL(base.appUrl)
    copy.hostname = 'db-copy.example.com'
    const foreign = [
      folder(await filesPrefix(other.app, other.appUrl)),
      folder(await filesPrefix(base.app, copy.href)),
    ]
    try {
      await clean(base)
      expect(left.filter(existsSync)).toEqual([])
      expect(foreign.filter(existsSync)).toEqual(foreign)
      expect(foreign.join()).not.toContain('example.com')
    } finally {
      for (const dir of foreign) rmSync(dir, { recursive: true })
    }
  })

  it('запуск api посреди сверки её папку не трогает', async () => {
    const base = await changedBase('files_start_busy')
    const before = await deals(base)
    const client = beforeNotes(base, async () => {
      expect(await start(base)).toEqual([])
      expect(await folders(base)).toHaveLength(1)
    })
    expect((await reconcile(base, { client })).status).toBe('done')
    expect((await deals(base))?.live).toBe((before?.live ?? 0) - 1)
  })

  it('уборка при запуске api не удалась — запись в журнале без адреса базы, не ошибка', async () => {
    const databaseUrl = 'postgres://crm:secret@127.0.0.1:1/crm'
    const db = createDb(databaseUrl)
    const lines: string[] = []
    await removeReconcileLeftovers({ db, databaseUrl, log: (line) => lines.push(line) })
    await db.destroy()
    expect(lines).toEqual(['Остатки прошлых сверок Pipedrive не проверены: ECONNREFUSED'])
  })

  // Корневой пользователь удаляет и закрытую папку, а на Windows прав 0500 нет.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'папка не удалилась — запись в журнале; итог сверки и её ошибка прежние',
    async () => {
      const base = await changedBase('files_stuck')
      const stuck: string[] = []
      const run = async (act: () => Promise<void>) => {
        const lines: string[] = []
        const client = beforeNotes(base, async () => {
          const [dir = ''] = await folders(base)
          stuck.push(join(dir, 'closed'))
          mkdirSync(join(dir, 'closed'))
          writeFileSync(join(dir, 'closed', 'deals.jsonl'), '{"id":1}\n')
          chmodSync(join(dir, 'closed'), 0o500)
          await act()
        })
        try {
          return await reconcile(base, { client, log: (line) => lines.push(line) })
        } finally {
          chmodSync(stuck.at(-1) ?? '', 0o700)
          expect(lines).toContainEqual(expect.stringContaining('Временная папка сверки не удалена'))
        }
      }
      await expect(
        run(async () => {
          throw new TypeError('мережі немає')
        }),
      ).rejects.toThrow('Pipedrive недоступен')
      expect((await run(async () => {})).status).toBe('done')
      await start(base)
      expect(await folders(base)).toEqual([])
    },
  )
})

/** Процесс, который завёл папку временных файлов и ждёт; `own` — у него есть и свой обработчик сигнала. */
function waiting(dir: string, own: boolean) {
  const script = `
    import { removeOnSignal } from ${JSON.stringify(new URL('./reconcile-files.ts', import.meta.url).href)}
    ${own ? "process.on('SIGTERM', () => setTimeout(() => process.exit(0), 50))" : ''}
    removeOnSignal(process.argv[1])
    setInterval(() => {}, 1000)
    console.log('готов')
  `
  return spawn(process.execPath, ['--input-type=module', '-e', script, dir], {
    stdio: ['ignore', 'pipe', 'inherit'],
    // Сигнал не остановил — не висеть вместе с прогоном.
    timeout: 20_000,
    killSignal: 'SIGKILL',
  })
}

describe.skipIf(process.platform === 'win32')('остановка сервера', () => {
  it.each([
    ['команда reconcile: сигнал останавливает процесс', false, [null, 'SIGTERM']],
    ['сервер останавливается сам', true, [0, null]],
  ])('%s, папки уже нет', async (_, own, exit) => {
    const dir = mkdtempSync(join(tmpdir(), 'reconcile-signal-'))
    writeFileSync(join(dir, 'deals.jsonl'), '{"id":1}\n')
    const child = waiting(dir, own)
    await once(child.stdout, 'data')
    child.kill('SIGTERM')
    expect(await once(child, 'exit')).toEqual(exit)
    expect(existsSync(dir)).toBe(false)
  })
})
