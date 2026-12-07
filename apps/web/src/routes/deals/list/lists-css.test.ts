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
const tokens = stylesheet('../../../styles/tokens.css')

/** Тело правила с селектором ровно `selector` (пробелы схлопнуты). */
function body(selector: string): string {
  const found = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].find(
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
