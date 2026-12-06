import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// Карточка сделки в узкой колонке канбана (тикет crm-pipedrive-look/11, колонка 184 px): у сделки
// без ответственного нижняя строка — плашка «без відповідального», «Взяти в роботу», метка задачи
// и «⋯» — шире карточки. Без переноса она раздвигала сетку колонки, и карточки обрезались справа.
// happy-dom не раскладывает страницу, поэтому проверяются правила файла.
const css = readFileSync(
  fileURLToPath(import.meta.url).replace(/deal-card-css\.test\.ts$/, 'deal-card.css'),
  'utf8',
).replace(/\/\*[\s\S]*?\*\//g, '')

/** Тело первого правила с селектором ровно `selector`. */
function body(selector: string): string {
  const found = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].find(
    (match) => (match[1] ?? '').trim() === selector,
  )
  expect(found, selector).toBeDefined()
  return found?.[2] ?? ''
}

describe('карточка сделки в колонке канбана', () => {
  it('колонка сетки карточки не шире карточки', () => {
    expect(body('.kanban-card > .deal-card')).toMatch(
      /grid-template-columns:\s*minmax\(0,\s*1fr\);/,
    )
  })

  it('нижняя строка переносится, очередь сжимается', () => {
    expect(body('.kanban-card .deal-card__row')).toContain('flex-wrap: wrap;')
    expect(body('.kanban-card .deal-card__queue')).toContain('min-width: 0;')
    expect(body('.kanban-card .deal-card__queue > *')).toContain('max-width: 100%;')
  })

  it('плашка «без відповідального» не шире карточки: обрезается «…»', () => {
    const rule = body('.kanban-card .deal-card__queue > .ui-badge')
    expect(rule).toContain('overflow: hidden;')
    expect(rule).toContain('text-overflow: ellipsis;')
    // У .ui-badge inline-flex: текст в нём — анонимный flex-элемент, «…» к нему не применяется.
    expect(rule).toMatch(/display:\s*(?:inline-)?block;/)
  })
})
