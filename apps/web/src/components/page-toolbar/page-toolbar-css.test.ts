import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// Раскладка панели раздела (тикет crm-pipedrive-look/50): happy-dom страницу не раскладывает,
// поэтому проверяются правила файла, как в filter-menu/filter-menu-css.test.ts. Высоту и оси на
// 1440 и 390 px смотрят скриншоты (Done when тикета).
/** Файл стилей рядом с этим тестом, без комментариев. */
function stylesheet(relative: string): string {
  return readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8').replace(
    /\/\*[\s\S]*?\*\//g,
    '',
  )
}

const css = stylesheet('./page-toolbar.css')
const filterMenuCss = stylesheet('../filter-menu/filter-menu.css')

/** Тело правила с селектором ровно `selector` (пробелы схлопнуты) в файле `source`. */
function ruleBody(source: string, selector: string): string {
  const found = [...source.matchAll(/([^{}]+)\{([^{}]*)\}/g)].find(
    (match) => (match[1] ?? '').replace(/\s+/g, ' ').trim() === selector,
  )
  expect(found, selector).toBeDefined()
  return found?.[2] ?? ''
}

const body = (selector: string) => ruleBody(css, selector)
const filterMenuBody = (selector: string) => ruleBody(filterMenuCss, selector)

describe('панель раздела: раскладка', () => {
  it('строка — flex по центральной оси, «справа» прижато к правому краю', () => {
    const row = body('.page-toolbar__row')
    expect(row).toContain('display: flex;')
    expect(row).toContain('align-items: center;')
    expect(body('.page-toolbar__end')).toContain('margin-left: auto;')
  })

  it('строка «Додати умову» заполняет «слева» целиком: её слот aside уходит к правому краю', () => {
    // Без этого fieldset шириной в свои кнопки, и margin-left: auto у .quick-conditions__aside
    // ничего не сдвигает (проверка PR #266: кнопка закрытых сделок стояла на 275 px из 1198).
    expect(body('.page-toolbar__start')).toContain('flex: 1 1 auto;')
    expect(body('.page-toolbar__start > .quick-conditions')).toContain('flex: 1 1 auto;')
    expect(filterMenuBody('.quick-conditions__aside')).toContain('margin-left: auto;')
  })

  it('у панели нет горизонтального отступа: края строк — края контейнера', () => {
    expect(body('.page-toolbar')).not.toMatch(/padding/)
    expect(body('.page-toolbar__row')).not.toMatch(/padding/)
  })

  it('контролы строки — одной высоты 36 px (--control-h) и одного радиуса; меню внутри не трогаются', () => {
    const control = body('.page-toolbar :is(.ui-button, .ui-select, .ui-input):not(.ui-popup *)')
    expect(control).toContain('min-height: var(--control-h);')
    expect(control).toContain('border-radius: var(--r-control);')
  })

  it('у ссылок (тихих кнопок) нет горизонтального padding', () => {
    expect(
      body('.page-toolbar .ui-button--quiet:not(.ui-button--icon):not(.ui-popup *)'),
    ).toContain('padding-inline: 0;')
  })

  it('кнопка создания — зелёный токен, текст --create-ink, без тени', () => {
    const create = body('.page-toolbar__create')
    expect(create).toContain('background: var(--create);')
    expect(create).toContain('color: var(--create-ink);')
    expect(create).toContain('box-shadow: none;')
    expect(body('.page-toolbar__create:hover:not(:disabled)')).toContain(
      'background: var(--create-hover);',
    )
  })
})
