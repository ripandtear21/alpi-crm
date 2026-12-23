import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { chunksOf, MAX_POINTS, SWEEP_FILES, SWEEP_PARTS } from './testing/crash-sweep.ts'

// Перебор обрывов разделён на файлы (тикет crm-pipedrive-sync/31): вместе они проходят все точки.

it('файлы перебора — все и только они, каждый запускает свою часть', () => {
  const found = readdirSync(import.meta.dirname).filter((name) => /^load-crash-/.test(name))
  expect(found.sort()).toEqual([...SWEEP_FILES].sort())
  for (const name of found) {
    const text = readFileSync(join(import.meta.dirname, name), 'utf8')
    expect(text, name).toMatch(/^crashSweep\(import\.meta\.url\)$/m)
    expect(text, name).toMatch(/^vi\.mock\('\.\/archive\.ts'/m)
  }
})

it('части перебора покрывают каждую точку ровно один раз, сколько бы точек ни было', () => {
  for (const total of [1, 35, 36, 37, 147, MAX_POINTS]) {
    const covered = Array.from({ length: SWEEP_PARTS }, (_, part) => chunksOf(part, total))
      .flat()
      .flatMap(({ points }) => points)
    expect(covered.sort((a, b) => a - b)).toEqual(Array.from({ length: total }, (_, at) => at))
  }
})
