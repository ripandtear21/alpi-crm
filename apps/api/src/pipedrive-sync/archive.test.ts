import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  ArchiveError,
  createRun,
  hasList,
  readList,
  runDir,
  writeList,
  writeLoadReport,
} from './archive.ts'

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

  it('нет файла — null; оборванная выгрузка (.tmp) списком не считается', async () => {
    const dir = root()
    const run = await createRun(dir, NOW)
    writeFileSync(join(dir, run, '.deals.jsonl.tmp'), '{"id":1}\n')
    expect(await hasList(dir, run, 'deals')).toBe(false)
    expect(await readList(dir, run, 'deals')).toBeNull()
  })

  it('строка не JSON — ошибка с номером строки, без её текста', async () => {
    const dir = root()
    const run = await createRun(dir, NOW)
    writeFileSync(join(dir, run, 'users.jsonl'), '{"id":1}\nОсоба-Тест секрет\n')
    const error = await readList(dir, run, 'users').catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ArchiveError)
    expect((error as Error).message).toBe(`Архив ${run}/users.jsonl: строка 2 — не JSON`)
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
