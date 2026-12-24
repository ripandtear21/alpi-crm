import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  utimesSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { loadBench, openBase } from './load-bench.ts'

// Уборка выгрузок прерванных прогонов (тикет crm-build/32) — в своей временной папке: общая не
// меняется. Правила уборки проверяет packages/db/src/testing/leftovers.test.ts.
describe('временные папки выгрузок', () => {
  const own = realpathSync(mkdtempSync(join(tmpdir(), 'alpi-load-bench-')))
  const old = new Date(Date.now() - 25 * 60 * 60 * 1000)

  beforeAll(() => {
    vi.stubEnv('TMPDIR', own)
    for (const [name, content, time] of [
      ['pipedrive-bench-aaaaaa', '2026-12-14', old],
      ['pipedrive-bench-bbbbbb', '2026-12-14-2', old],
      ['pipedrive-bench-cccccc', 'archive', old],
      ['pipedrive-bench-fresh1', 'archive', new Date()],
      ['pipedrive-bench-strang', 'другое', old],
      ['pipedrive-sync-aaaaaa', '2026-12-14', old],
    ] as const) {
      const dir = join(own, name)
      mkdirSync(join(dir, content), { recursive: true })
      utimesSync(join(dir, content), time, time)
      utimesSync(dir, time, time)
    }
  })

  // До loadBench: хуки «после» идут в обратном порядке, и своя папка удаляется последней.
  afterAll(() => {
    vi.unstubAllEnvs()
    rmSync(own, { recursive: true, force: true })
  })

  loadBench()

  it('брошенные убраны при запуске, свежая, чужая и с посторонним внутри — остались', () => {
    expect(readdirSync(own).filter((name) => name.startsWith('pipedrive-'))).toEqual([
      'pipedrive-bench-fresh1',
      'pipedrive-bench-strang',
      'pipedrive-sync-aaaaaa',
    ])
  })

  it('у новой папки есть запись о прогоне, а сама выгрузка пуста', async () => {
    const base = await openBase('bench_folder', () => {})
    const folder = dirname(base.archive)
    expect(basename(folder)).toMatch(/^pipedrive-bench-/)
    expect(dirname(folder)).toBe(own)
    expect(existsSync(join(folder, 'owner.json'))).toBe(true)
    expect(readdirSync(base.archive)).toEqual([])
  })
})
