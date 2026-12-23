import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { LOAD_HEAP_MB } from './load-heap.ts'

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

const run = (...args: string[]) =>
  JSON.parse(
    execFileSync(process.execPath, ['--max-old-space-size=3000', SCRIPT, ...args], {
      encoding: 'utf8',
      env: { ...process.env, LOAD_HEAP_TEST: 'є' },
    }),
  )

describe.skipIf(process.platform === 'win32')('предел кучи', () => {
  it('load — свой, с теми же аргументами и окружением', () => {
    expect(run('load', '--project', 'a=b c')).toEqual({
      args: ['load', '--project', 'a=b c'],
      limits: [`--max-old-space-size=${LOAD_HEAP_MB}`],
      env: 'є',
    })
  })

  it('другая команда — как задал скрипт', () => {
    expect(run('probe')).toMatchObject({ limits: ['--max-old-space-size=3000'] })
  })
})
