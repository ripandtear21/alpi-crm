import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// Раскладка панели списков (тикет crm-pipedrive-look/51): happy-dom страницу не раскладывает,
// поэтому проверяются правила файла, как в page-toolbar/page-toolbar-css.test.ts. Высоту, оси и
// отступы на 1440 и 390 px смотрят скриншоты (Done when тикета).

/** Файл стилей относительно этого теста, без комментариев. */
function stylesheet(relative: string): string {
  return readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8').replace(
    /\/\*[\s\S]*?\*\//g,
    '',
  )
}

const css = stylesheet('./lists.css')
const inlineCell = stylesheet('./inline-cell.css')
const tokens = stylesheet('../../../styles/tokens.css')

/** Тело правила с селектором ровно `selector` (пробелы схлопнуты) в файле `source`. */
function body(selector: string, source = css): string {
  const found = [...source.matchAll(/([^{}]+)\{([^{}]*)\}/g)].find(
    (match) => (match[1] ?? '').replace(/\s+/g, ' ').trim() === selector,
  )
  expect(found, selector).toBeDefined()
  return found?.[2] ?? ''
}

describe('панель списков: раскладка', () => {
  it('выбор воронки — шириной 200–240 px, а не на всю строку', () => {
    const pipeline = body('.list-toolbar .list-toolbar__pipeline')
    expect(pipeline).toContain('width: auto;')
    expect(pipeline).toContain('min-width: 200px;')
    expect(pipeline).toContain('max-width: 240px;')
  })

  it('от строки «Додати умову» до таблицы — 12 px; правило сильнее отступа панели (два класса)', () => {
    expect(body('.page-toolbar.list-toolbar')).toContain('margin-bottom: var(--s-3);')
    expect(tokens).toMatch(/--s-3:\s*12px;/)
  })

  it('видимый заголовок в первой строке — без своего отступа, строка не выше контролов', () => {
    expect(body('.list-toolbar h1')).toContain('margin: 0;')
  })
})

// Тикет crm-pipedrive-look/73: ширину таблицы, наведение и кольцо фокуса меряли в браузере.
describe('ячейка списка', () => {
  it('место под карандаш занято всегда; 24 px — только с мышью, на сенсорном экране размер кнопки прежний', () => {
    expect(body('.list-cell__edit', inlineCell)).toContain('opacity: 0;')
    expect(inlineCell).not.toMatch(/position:\s*absolute|display:\s*none/)
    const mouse = /@media not \(pointer: coarse\) \{\s*([^{}]+)\{([^{}]*)\}/.exec(inlineCell)
    expect(mouse?.[1]?.trim()).toBe('.list-cell > .list-cell__edit.ui-button')
    expect(mouse?.[2]).toContain('min-width: 24px;')
  })

  // Тикет crm-pipedrive-look/84: ширину таблицы контактов на 1440 px меряли в браузере.
  it('.list-shrink сжимается с многоточием только в наборе по умолчанию и только на широком экране', () => {
    const wide = /@media \(min-width: 1280px\) \{\s*([^{}]+)\{([^{}]*)\}/.exec(css)
    expect(wide?.[1]?.trim()).toBe('.list-table--default .list-shrink')
    expect(wide?.[2]).toContain('-webkit-line-clamp: 1;')
    expect(wide?.[2]).toContain('white-space: normal;')
    expect(wide?.[2]).toContain('word-break: break-all;')
    expect(css.split('.list-shrink')).toHaveLength(2)
  })

  it('кольцо фокуса ссылки — внутри: ячейка обрезает всё, что за её краем', () => {
    expect(body('.list-cell__value', inlineCell)).toContain('overflow: hidden;')
    expect(body('.list-table td a:focus-visible')).toContain(
      'outline-offset: calc(-1 * var(--focus-w));',
    )
  })
})
