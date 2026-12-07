import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// Карточка сделки в узкой колонке канбана (тикет crm-pipedrive-look/11, колонка 184 px): широкое
// содержимое не раздвигает сетку колонки. У сделки без ответственного «Взяти в роботу» — в нижней
// строке на месте круга, плашка «без відповідального» — в строке суммы (тикет crm-pipedrive-look/61).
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

  // Тикет crm-pipedrive-look/61: карточка без ответственного той же высоты — нижняя строка не
  // переносится, «Взяти в роботу» высотой 24 px сжимается с «…», плашка — в строке суммы.
  it('нижняя строка одна: не переносится; «Взяти в роботу» 24 px и сжимается с «…»', () => {
    const row = body('.kanban-card .deal-card__row')
    expect(row).toContain('flex-wrap: nowrap;')
    expect(row).toContain('min-height: 24px;')
    const take = body('.kanban-card .deal-card__take')
    expect(take).toContain('height: 24px;')
    // У .ui-button flex: текст в нём — анонимный flex-элемент, «…» к нему не применяется.
    expect(take).toMatch(/display:\s*block;/)
    expect(take).toContain('min-height: 0;')
    expect(take).toContain('min-width: 0;')
    expect(take).toContain('overflow: hidden;')
    expect(take).toContain('text-overflow: ellipsis;')
    expect(take).toContain('white-space: nowrap;')
    // Метка задачи и «⋯» не сжимаются.
    expect(body('.kanban-card .deal-card__end')).toContain('flex: none;')
  })

  it('строка суммы: сумма слева, плашка «без відповідального» справа — не шире остатка, «…»', () => {
    const money = body('.kanban-card .deal-card__money')
    expect(money).toMatch(/display:\s*flex;/)
    expect(money).toContain('min-width: 0;')
    const rule = body('.kanban-card .deal-card__money > .ui-badge')
    expect(rule).toContain('min-width: 0;')
    expect(rule).toContain('overflow: hidden;')
    expect(rule).toContain('text-overflow: ellipsis;')
    expect(rule).toContain('margin-left: auto;')
    // У .ui-badge inline-flex: текст в нём — анонимный flex-элемент, «…» к нему не применяется.
    expect(rule).toMatch(/display:\s*(?:inline-)?block;/)
    expect(body('.kanban-card .deal-card__amount')).toContain('flex: none;')
  })
})
