import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// Список «▾» чипов типов (тикет crm-pipedrive-look/35, правка проверки PR #192): при left: 0 и
// min-width 220px открытый список на 390 px уходил за правый край экрана. happy-dom страницу не
// раскладывает, поэтому проверяются правила файла, как в filter-menu/filter-menu-css.test.ts.
const css = readFileSync(
  fileURLToPath(import.meta.url).replace(/task-type-chips-css\.test\.ts$/, 'task-type-chips.css'),
  'utf8',
)

/** Тело правила с селектором ровно `selector`, без комментариев. */
function body(selector: string): string {
  const plain = css.replace(/\/\*[\s\S]*?\*\//g, '')
  const found = [...plain.matchAll(/([^{}]+)\{([^{}]*)\}/g)].find(
    (match) => (match[1] ?? '').trim() === selector,
  )
  expect(found, selector).toBeDefined()
  return found?.[2] ?? ''
}

describe('чипы типов: список «▾» не уходит за край экрана', () => {
  it('прижат к правому краю «▾», а не к левому', () => {
    const list = body('.task-type-chips__list')
    expect(list).toContain('right: 0;')
    expect(list).not.toMatch(/(^|[\s;])left:/)
  })

  it('не шире экрана с полями', () => {
    const list = body('.task-type-chips__list')
    expect(list).toContain('max-width: calc(100vw - 2rem);')
    expect(list).toContain('min-width: min(220px, calc(100vw - 2rem));')
  })
})
