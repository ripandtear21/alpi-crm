import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// Колонки канбана как в Pipedrive (тикет crm-pipedrive-look/11): узкие колонки, шапки цепочкой
// шевронов, итог одной строкой. happy-dom страницу не раскладывает, поэтому проверяются правила
// файла, как в task-type-chips/task-type-chips-css.test.ts.
const css = readFileSync(
  fileURLToPath(import.meta.url).replace(/kanban-css\.test\.ts$/, 'kanban.css'),
  'utf8',
)

/** Тело первого правила с селектором ровно `selector`, без комментариев. */
function body(selector: string): string {
  const plain = css.replace(/\/\*[\s\S]*?\*\//g, '')
  const found = [...plain.matchAll(/([^{}]+)\{([^{}]*)\}/g)].find(
    (match) => (match[1] ?? '').trim() === selector,
  )
  expect(found, selector).toBeDefined()
  return found?.[2] ?? ''
}

describe('колонки канбана', () => {
  it('ширина 150–200 px: на 1440 px помещается 6–7 колонок, лишние — под прокрутку', () => {
    const width = Number(/(?:^|[\s;])width:\s*(\d+)px/.exec(body('.kanban-col'))?.[1])
    expect(width).toBeGreaterThanOrEqual(150)
    expect(width).toBeLessThanOrEqual(200)
    expect(body('.kanban-board')).toContain('overflow-x: auto;')
  })

  it('шапка — шеврон: стрелка справа, у не первой колонки — выемка слева', () => {
    expect(body('.kanban-col__head')).toMatch(/clip-path:\s*polygon\(/)
    expect(body('.kanban-col:first-child .kanban-col__head')).toMatch(/clip-path:\s*polygon\(/)
  })

  it('название и итог — по одной строке с «…»', () => {
    for (const selector of ['.kanban-col__name', '.kanban-col__sums']) {
      const rule = body(selector)
      expect(rule, selector).toContain('white-space: nowrap;')
      expect(rule, selector).toContain('text-overflow: ellipsis;')
      expect(rule, selector).toContain('overflow: hidden;')
    }
  })
})
