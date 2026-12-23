import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { LOAD_HEAP_ENV, LOAD_HEAP_MB } from './load-heap.ts'

// `load` идёт с собственным пределом кучи, остальные команды — с пределом скрипта (тикет
// crm-pipedrive-sync/31).

const SCRIPT = join(mkdtempSync(join(tmpdir(), 'load-heap-')), 'command.mjs')
writeFileSync(
  SCRIPT,
  `
  import { limitLoadHeap } from ${JSON.stringify(new URL('./load-heap.ts', import.meta.url).href)}
  limitLoadHeap(process.argv[2])
  console.log(JSON.stringify({
    args: process.argv.slice(2),
    limits: process.execArgv.filter((arg) => arg.startsWith('--max-old-space-size')),
    env: process.env.LOAD_HEAP_TEST,
  }))`,
)

const start = (args: string[], heap?: string) =>
  spawnSync(process.execPath, ['--max-old-space-size=3000', SCRIPT, ...args], {
    encoding: 'utf8',
    env: { ...process.env, LOAD_HEAP_TEST: 'є', ...(heap ? { [LOAD_HEAP_ENV]: heap } : {}) },
  })
const run = (...args: string[]) => JSON.parse(start(args).stdout)

describe.skipIf(process.platform === 'win32')('предел кучи', () => {
  it('load — свой, с теми же аргументами и окружением', () => {
    expect(run('load', '--project', 'a=b c')).toEqual({
      args: ['load', '--project', 'a=b c'],
      limits: [`--max-old-space-size=${LOAD_HEAP_MB}`],
      env: 'є',
    })
  })

  it('переменная окружения меняет предел; тот же, что у скрипта, — без перезапуска', () => {
    for (const mb of ['2048', '3000']) {
      const { limits } = JSON.parse(start(['load'], mb).stdout)
      expect(limits).toEqual([`--max-old-space-size=${mb}`])
    }
  })

  it.each(['2 ГБ', '64', '-1', '9999999'])('предел «%s» — отказ до работы', (heap) => {
    const { status, stdout, stderr } = start(['load'], heap)
    expect([status, stdout]).toEqual([1, ''])
    expect(stderr).toContain(`${LOAD_HEAP_ENV} — предел памяти загрузки`)
    expect(start(['probe'], heap).status).toBe(0)
  })

  it('другая команда — как задал скрипт', () => {
    expect(run('probe')).toMatchObject({ limits: ['--max-old-space-size=3000'] })
  })
})
