import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  ArchiveError,
  appendList,
  countList,
  createRun,
  hasList,
  listItems,
  lookupList,
  readList,
  runDir,
  runExists,
  writeList,
  writeLoadReport,
} from './archive.ts'
import { loadArchive } from './load-archive.ts'

// Архив первичной загрузки (тикет crm-pipedrive-sync/15): папка запуска 0700, файлы 0600, файл
// списка появляется только целым, токена в архиве нет, путь из аргументов не выходит из архива.

const SECRET = 'vygadanyi-archive-token-0123456789'
const NOW = new Date('2026-12-14T23:30:00Z')

const root = () => join(mkdtempSync(join(tmpdir(), 'pipedrive-archive-')), 'archive')

describe('archive', () => {
  it('папка запуска — по дате, повтор того же дня — с номером; права 0700', async () => {
    const dir = root()
    expect(await createRun(dir, NOW)).toBe('2026-12-14')
    expect(await createRun(dir, NOW)).toBe('2026-12-14-2')
    expect(await createRun(dir, NOW)).toBe('2026-12-14-3')
    expect(statSync(join(dir, '2026-12-14-2')).mode & 0o777).toBe(0o700)
  })

  it('имя папки только вида даты: обход каталога — ошибка', () => {
    for (const bad of ['../2026-12-14', '2026-12-14/..', '/etc', '2026-12-14/../x', 'x']) {
      expect(() => runDir('/archive', bad)).toThrow(ArchiveError)
    }
    expect(runDir('/archive', '2026-12-14-2')).toBe(join('/archive', '2026-12-14-2'))
  })

  it('список: файл 0600 без токена, строки JSON; чтение — те же записи', async () => {
    const dir = root()
    const run = await createRun(dir, NOW)
    const items = [{ id: 1, content: `текст ${SECRET} кінець` }, { id: 2 }, null]
    expect(await hasList(dir, run, 'notes')).toBe(false)
    await writeList(dir, run, 'notes', items, SECRET)
    expect(await hasList(dir, run, 'notes')).toBe(true)
    const file = join(dir, run, 'notes.jsonl')
    expect(statSync(file).mode & 0o777).toBe(0o600)
    const text = readFileSync(file, 'utf8')
    expect(text).not.toContain(SECRET)
    expect(text.split('\n')).toHaveLength(4)
    expect(await readList(dir, run, 'notes')).toEqual([
      { id: 1, content: 'текст *** кінець' },
      { id: 2 },
      null,
    ])
    expect(readdirSync(join(dir, run))).toEqual(['notes.jsonl'])
  })

  it('архив, выгруженный с символом 0, читается без него: подряд, целиком и по ключу', async () => {
    const dir = root()
    const run = await createRun(dir, NOW)
    const items = [
      { id: 1, content: 'пер\u0000ша' },
      { id: 2, content: 'дру\u0000га' },
    ]
    await writeList(dir, run, 'notes', items, SECRET)
    const clean = [
      { id: 1, content: 'перша' },
      { id: 2, content: 'друга' },
    ]
    const passed: unknown[] = []
    for await (const item of listItems(dir, run, 'notes')) passed.push(item)
    expect(passed).toEqual(clean)
    expect(await readList(dir, run, 'notes')).toEqual(clean)
    const find = await lookupList(dir, run, 'notes', (item) => (item as { id: number }).id)
    expect(await find(new Set([2]))).toEqual([clean[1]])
  })

  it('нет файла — null; оборванная выгрузка (.tmp) списком не считается', async () => {
    const dir = root()
    const run = await createRun(dir, NOW)
    writeFileSync(join(dir, run, '.deals.jsonl.tmp'), '{"id":1}\n')
    expect(await hasList(dir, run, 'deals')).toBe(false)
    expect(await readList(dir, run, 'deals')).toBeNull()
  })

  /** Записи `ids`, а после них — отказ источника (или процесс убит). */
  async function* torn(ids: number[]) {
    for (const id of ids) yield { id, text: 'я'.repeat(50_000) }
    throw new Error('источник отказал')
  }

  it('источник отказал посреди списка: файла нет, а прежний файл остаётся целым', async () => {
    const dir = root()
    const run = await createRun(dir, NOW)
    await expect(writeList(dir, run, 'notes', torn([1, 2, 3]), SECRET)).rejects.toThrow('отказал')
    expect(await hasList(dir, run, 'notes')).toBe(false)
    await writeList(dir, run, 'notes', [{ id: 1 }, { id: 2 }], SECRET)
    await expect(appendList(dir, run, 'notes', torn([3, 4]), SECRET)).rejects.toThrow('отказал')
    await expect(writeList(dir, run, 'notes', torn([5]), SECRET)).rejects.toThrow('отказал')
    expect(await readList(dir, run, 'notes')).toEqual([{ id: 1 }, { id: 2 }])
  })

  it('дочитанные записи дописываются один раз, и к строке без конца — с новой строки', async () => {
    const dir = root()
    const run = await createRun(dir, NOW)
    writeFileSync(join(dir, run, 'notes.jsonl'), '{"id":1}\n{"id":2}', { mode: 0o600 })
    const archive = loadArchive(dir, run, SECRET)
    expect(await archive.count('notes')).toBe(2)
    // Обрыв после дописывания: продолжение дочитывает те же записи ещё раз.
    for (const _ of [1, 2]) await archive.append('notes', [{ id: 2 }, { id: 3 }, { id: 3 }])
    expect(await readList(dir, run, 'notes')).toEqual([{ id: 1 }, { id: 2 }, { id: 3 }])
    expect([await archive.count('notes'), await countList(dir, run, 'notes')]).toEqual([3, 3])
    expect(statSync(join(dir, run, 'notes.jsonl')).mode & 0o777).toBe(0o600)
  })

  it('список по записи: пропуск первых, U+2028 внутри текста, записи длиннее куска чтения', async () => {
    const dir = root()
    const run = await createRun(dir, NOW)
    const items = [1, 2, 3].map((id) => ({ id, text: `а\u2028б\u2029${'є'.repeat(90_000)}` }))
    await writeList(dir, run, 'notes', items, SECRET)
    const read = async (skip?: number) => {
      const found: unknown[] = []
      for await (const item of listItems(dir, run, 'notes', skip)) found.push(item)
      return found
    }
    expect(await read()).toEqual(items)
    expect(await read(2)).toEqual(items.slice(2))
    expect(await read(3)).toEqual([])
    expect(await countList(dir, run, 'notes')).toBe(3)
  })

  it('записи по ключу — в порядке файла, все с этим ключом', async () => {
    const dir = root()
    const run = await createRun(dir, NOW)
    const items = [
      { id: 1, deal_id: 7, name: 'Є' },
      { id: 2, deal_id: 8 },
      { id: 3, deal_id: 7 },
      { id: 4, deal_id: null },
    ]
    await writeList(dir, run, 'deal_products', items, SECRET)
    const find = await lookupList(
      dir,
      run,
      'deal_products',
      (item) => (item as { deal_id: number | null }).deal_id,
    )
    expect(await find(new Set([8, 7, 9]))).toEqual(items.slice(0, 3))
    expect(await find(new Set([9]))).toEqual([])
  })

  it('строка не JSON — ошибка с номером строки, без её текста', async () => {
    const dir = root()
    const run = await createRun(dir, NOW)
    writeFileSync(join(dir, run, 'users.jsonl'), '{"id":1}\nОсоба-Тест секрет\n')
    const error = await readList(dir, run, 'users').catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ArchiveError)
    expect((error as Error).message).toBe(`Архив ${run}/users.jsonl: строка 2 — не JSON`)
  })

  it('открытая папка архива или папка запуска-ссылка — ошибка, архив туда не пишется', async () => {
    const dir = root()
    await createRun(dir, NOW)
    chmodSync(dir, 0o755)
    await expect(createRun(dir, NOW)).rejects.toThrow(ArchiveError)
    await expect(runExists(dir, '2026-12-14')).rejects.toThrow(ArchiveError)
    await expect(writeLoadReport(dir, '2026-12-14', 'x')).rejects.toThrow(ArchiveError)
    chmodSync(dir, 0o700)
    expect(await runExists(dir, '2026-12-14')).toBe(true)
    expect(await runExists(dir, '2026-12-15')).toBe(false)

    // Папка запуска — символическая ссылка на открытый каталог.
    const elsewhere = mkdtempSync(join(tmpdir(), 'pipedrive-elsewhere-'))
    symlinkSync(elsewhere, join(dir, '2026-12-15'))
    await expect(runExists(dir, '2026-12-15')).rejects.toThrow(ArchiveError)
    // На месте папки запуска — файл, хоть и закрытый.
    writeFileSync(join(dir, '2026-12-16'), '', { mode: 0o600 })
    await expect(runExists(dir, '2026-12-16')).rejects.toThrow(ArchiveError)
  })

  it('временный файл-ссылка прошлого запуска удаляется: запись не идёт по ссылке', async () => {
    const dir = root()
    const run = await createRun(dir, NOW)
    const target = join(mkdtempSync(join(tmpdir(), 'pipedrive-target-')), 'victim.txt')
    writeFileSync(target, 'чуже')
    symlinkSync(target, join(dir, run, '.users.jsonl.tmp'))
    await writeList(dir, run, 'users', [{ id: 1 }], SECRET)
    expect(readFileSync(target, 'utf8')).toBe('чуже')
    expect(await readList(dir, run, 'users')).toEqual([{ id: 1 }])
    expect(await countList(dir, run, 'users')).toBe(1)
    expect(await countList(dir, run, 'notes')).toBe(0)
  })

  it('итог не перезаписывает прежний: load-<папка>.md, затем .2.md; права 0600', async () => {
    const dir = root()
    const first = await writeLoadReport(dir, '2026-12-14', 'перший')
    const second = await writeLoadReport(dir, '2026-12-14', 'другий')
    expect(first).toBe(join(dir, 'load-2026-12-14.md'))
    expect(second).toBe(join(dir, 'load-2026-12-14.2.md'))
    expect(readFileSync(first, 'utf8')).toBe('перший')
    expect(statSync(second).mode & 0o777).toBe(0o600)
    await expect(writeLoadReport(dir, '../x', 'x')).rejects.toThrow(ArchiveError)
  })
})
