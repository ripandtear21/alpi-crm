import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { setViewportWidth } from '../../test/viewport.ts'

// Общий контейнер страниц контакта и организации (тикет crm-pipedrive-look/55) — те же числа, что
// у сделки (deal-card.css): шапка — карточка со скруглением карточек правой колонки (--r-block);
// колонки через 16 px под шапкой с одной верхней линией; левая — от левого края шапки, карточки
// правой — до её правого края; на 390 px обе части во всю ширину шапки. Разметка — как у
// contact-card-page.tsx и organization-card-page.tsx; happy-dom считает каскад, но не раскладку,
// поэтому проверяются поля и скругления.

let style: HTMLStyleElement | null = null
let page: HTMLElement | null = null

afterEach(() => {
  style?.remove()
  page?.remove()
  style = null
  page = null
})

function renderPage() {
  style = document.createElement('style')
  style.textContent = [
    '../../styles/tokens.css',
    '../../styles/base.css',
    '../../ui/ui.css',
    '../../layout/app-layout.css',
    '../timeline/timeline.css',
    '../../routes/deals/$dealId/deal-card.css',
    './record-card.css',
  ]
    .map((path) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8'))
    .join('\n')
  document.head.append(style)
  page = document.createElement('main')
  page.className = 'app-layout__main'
  page.innerHTML = `
    <article class="record-card">
      <header class="record-card__head"><h1 class="record-card__title">Барбершоп</h1></header>
      <div class="record-card__body">
        <aside class="record-card__side"></aside>
        <div class="record-card__main">
          <div class="timeline"><section class="timeline__composer"></section></div>
        </div>
      </div>
    </article>
    <article class="deal-card">
      <header class="deal-card__head"></header>
      <div class="deal-card__body">
        <aside class="deal-card__side"></aside>
        <div class="deal-card__main"></div>
      </div>
    </article>`
  document.body.append(page)
  const css = (selector: string) => {
    const node = page?.querySelector(selector)
    if (!node) throw new Error(`нет ${selector}`)
    return getComputedStyle(node)
  }
  return css
}

describe('страница контакта и организации: общий контейнер шапки и колонок', () => {
  it('1440 px: радиус шапки — как у карточек, один правый край, одна верхняя линия', () => {
    setViewportWidth(1440)
    const css = renderPage()
    const head = css('.record-card__head')
    const composer = css('.timeline__composer')
    expect([head.borderTopLeftRadius, head.borderTopWidth, head.borderTopStyle]).toEqual([
      composer.borderTopLeftRadius,
      composer.borderTopWidth,
      composer.borderTopStyle,
    ])
    expect(head.borderTopLeftRadius).toBe('14px')
    expect(css('.record-card').getPropertyValue('gap')).toBe('16px')
    const side = css('.record-card__side')
    const main = css('.record-card__main')
    expect(side.paddingTop).toBe(main.paddingTop)
    expect([main.paddingRight, side.paddingLeft]).toEqual(['0px', '0px'])
    expect(['', 'none']).toContain(css('.record-card__main > .timeline').maxWidth)
  })

  it('те же поля и скругление, что у страницы сделки', () => {
    setViewportWidth(1440)
    const css = renderPage()
    const look = (prefix: string) => {
      const head = css(`.${prefix}__head`)
      const side = css(`.${prefix}__side`)
      const main = css(`.${prefix}__main`)
      return [
        head.borderTopLeftRadius,
        head.paddingTop,
        head.paddingLeft,
        css(`.${prefix}`).getPropertyValue('gap'),
        side.paddingTop,
        side.paddingRight,
        side.paddingLeft,
        main.paddingTop,
        main.paddingRight,
        main.paddingLeft,
      ]
    }
    expect(look('record-card')).toEqual(look('deal-card'))
  })

  it('390 px: левая и правая части во всю ширину шапки', () => {
    setViewportWidth(390)
    const css = renderPage()
    const side = css('.record-card__side')
    const main = css('.record-card__main')
    expect([side.paddingLeft, side.paddingRight, main.paddingLeft, main.paddingRight]).toEqual([
      '0px',
      '0px',
      '0px',
      '0px',
    ])
  })
})
