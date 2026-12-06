import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// Подзаголовки экранов в каркасе (тикет crm-pipedrive-look/48, долг тикета 29): правило каркаса
// для h2 действует только на h2 без своего класса. h2 с классом (заголовок окна, колонки канбана,
// блоков карточки, ленты) оформляет свой компонент, и общее правило его не перебивает.
// happy-dom стили не применяет, поэтому проверяются правила файла.
const css = readFileSync(
  fileURLToPath(import.meta.url).replace(/app-layout-css\.test\.ts$/, 'app-layout.css'),
  'utf8',
)
const plain = css.replace(/\/\*[\s\S]*?\*\//g, '')
const rules = [...plain.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((match) => ({
  selector: (match[1] ?? '').trim(),
  body: match[2] ?? '',
}))

describe('каркас: правило подзаголовка h2', () => {
  it('шрифт подзаголовка — только у h2 без своего класса', () => {
    const subtitle = rules.filter((rule) => rule.body.includes('var(--fs-h3)'))
    expect(subtitle.map((rule) => rule.selector)).toEqual(['.app-layout__main h2:not([class])'])
  })

  it('голого `.app-layout__main h2` для всех h2 экранов нет', () => {
    const selectors = rules.flatMap((rule) => rule.selector.split(',').map((s) => s.trim()))
    expect(selectors).not.toContain('.app-layout__main h2')
  })
})
