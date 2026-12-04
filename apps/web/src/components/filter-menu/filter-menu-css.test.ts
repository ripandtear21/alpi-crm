import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// Ширина строк меню «Фільтр» (тикет crm-filters/07, правка проверки PR #169): строка с меткой
// «умова недоступна» раздвигала сетку панели шире 380 px, и кнопки действий уходили за край.
// Колонки сетки — minmax(0, 1fr), строка и название сжимаются до нуля, название обрезается
// многоточием, метки и кнопки не сжимаются. happy-dom страницу не раскладывает, поэтому
// проверяются правила файла, как в timeline/timeline-css.test.ts.
const css = readFileSync(
  fileURLToPath(import.meta.url).replace(/filter-menu-css\.test\.ts$/, 'filter-menu.css'),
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

describe('меню «Фільтр»: ширина строк', () => {
  it.each(['.filter-menu__popup', '.filter-menu__list', '.filter-menu__section'])(
    '%s — колонка не шире контейнера',
    (selector) => {
      expect(body(selector)).toContain('grid-template-columns: minmax(0, 1fr);')
    },
  )

  it('строка сжимается, название обрезается многоточием', () => {
    expect(body('.filter-menu__row')).toContain('min-width: 0;')
    const name = body('.filter-menu__main')
    expect(name).toContain('min-width: 0;')
    expect(name).toContain('overflow: hidden;')
    expect(name).toContain('text-overflow: ellipsis;')
  })

  it.each(['.filter-menu__action', '.filter-menu__meta'])(
    '%s не сжимается — кнопки и метки остаются видны',
    (selector) => {
      expect(body(selector)).toContain('flex: none;')
    },
  )
})
