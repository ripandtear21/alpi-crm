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
    expect(name).toContain('overflow: hidden;')
    expect(name).toContain('text-overflow: ellipsis;')
  })

  it('кнопки действий не сжимаются', () => {
    expect(body('.filter-menu__action')).toContain('flex: none;')
  })

  // Тикет crm-filters/08 (ревью тикета 07, PR #169): многоточие у названия не срабатывало —
  // кнопка получала `display: flex` от `.ui-popup__item`; на 375 px от названия оставался один
  // символ, на 320 px строка выходила шире списка — метки не сжимались. Раскладку на 1280, 375 и
  // 320 px проверяет Playwright (e2e/crm-rates-acceptance.spec.ts).
  it('название — блок с многоточием и не уже 7em', () => {
    const name = body('.filter-menu__main')
    expect(name).toContain('display: block;')
    expect(name).toContain('min-width: 7em;')
  })

  it('метки сжимаются с многоточием раньше названия', () => {
    const meta = body('.filter-menu__meta')
    expect(meta).toContain('flex: 0 1 auto;')
    expect(meta).toContain('min-width: 0;')
    expect(meta).toContain('overflow: hidden;')
    expect(meta).toContain('text-overflow: ellipsis;')
  })
})

// Тикет crm-pipedrive-look/57: панель (max-height .ui-popup) обрезала список посередине подписи
// «ЛЮДИ», у выбранного пункта была только полоска слева.
describe('меню «Фільтр»: прокрутка и выбранная строка', () => {
  it('панель сама не прокручивается и не обрезается — прокручивается список', () => {
    const popup = body('.filter-menu__popup')
    expect(popup).toContain('max-height: none;')
    expect(popup).toContain('overflow: visible;')
    const list = body('.filter-menu__list')
    expect(list).toContain('max-height: calc((var(--popup-row) + 2px) * 8);')
    expect(list).toContain('overflow-y: auto;')
  })

  it('строка выбранного пункта залита целиком, полоски слева нет', () => {
    expect(body('.filter-menu__row:has(> .filter-menu__main[aria-checked="true"])')).toContain(
      'background: var(--nav-on);',
    )
    expect(css).not.toContain('inset 2px 0 0')
  })
})
