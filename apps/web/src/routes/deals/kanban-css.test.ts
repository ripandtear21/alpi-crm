import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// Колонки канбана как в Pipedrive (тикет crm-pipedrive-look/11): узкие колонки, шапки цепочкой
// шевронов, итог одной строкой. happy-dom страницу не раскладывает и каскад не считает, поэтому
// проверяются правила файлов, как в task-type-chips/task-type-chips-css.test.ts: вес селекторов
// и контраст фона считаются здесь же.
const here = fileURLToPath(import.meta.url)
const read = (path: string) =>
  readFileSync(here.replace(/kanban-css\.test\.ts$/, path), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
const css = read('kanban.css')

interface Rule {
  selectors: string[]
  body: string
}

/** Правила файла верхнего уровня и внутри @media, без комментариев. */
function rules(source: string): Rule[] {
  return [...source.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((match) => ({
    selectors: (match[1] ?? '').split(',').map((selector) => selector.trim()),
    body: match[2] ?? '',
  }))
}

/** Тело первого правила с селектором ровно `selector`. */
function body(selector: string): string {
  const found = rules(css).find((rule) => rule.selectors.join(', ') === selector)
  expect(found, selector).toBeDefined()
  return found?.body ?? ''
}

type Specificity = [number, number, number]

/** Вес простого селектора без :is/:where/:not: [id, классы и атрибуты, теги]. */
function specificity(selector: string): Specificity {
  const ids = selector.match(/#[\w-]+/g)?.length ?? 0
  const classes = selector.match(/\.[\w-]+|\[[^\]]*\]|:(?!:)[\w-]+/g)?.length ?? 0
  const types =
    selector
      .replace(/\[[^\]]*\]/g, ' ')
      .replace(/[.#:][\w-]+/g, ' ')
      .match(/(?:^|[\s>+~])[a-z][\w-]*/gi)?.length ?? 0
  return [ids, classes, types]
}

const heavier = (a: Specificity, b: Specificity) =>
  a[0] !== b[0] ? a[0] > b[0] : a[1] !== b[1] ? a[1] > b[1] : a[2] > b[2]

describe('колонки канбана', () => {
  it('ширина 150–200 px: на 1440 px помещается 6–7 колонок, лишние — под прокрутку', () => {
    const width = Number(/(?:^|[\s;])width:\s*(\d+)px/.exec(body('.kanban-col'))?.[1])
    expect(width).toBeGreaterThanOrEqual(150)
    expect(width).toBeLessThanOrEqual(200)
    expect(body('.kanban-board')).toContain('overflow-x: auto;')
  })

  it('сетка карточек не шире колонки: широкая карточка не раздвигает её', () => {
    expect(body('.kanban-col__cards')).toMatch(/grid-template-columns:\s*minmax\(0,\s*1fr\);/)
  })

  // Тикет crm-pipedrive-look/61: низ доски ровный — колонки одной высоты до низа доски, фон один,
  // рамки нет; пустая колонка — бледная подпись без блока.
  it('колонки на всю высоту доски: доска тянет колонки, область карточек занимает остаток', () => {
    expect(body('.kanban-board')).toContain('align-items: stretch;')
    const col = body('.kanban-col')
    expect(col).toMatch(/display:\s*flex;/)
    expect(col).toContain('flex-direction: column;')
    const cards = body('.kanban-col__cards')
    expect(cards).toContain('flex: 1;')
    expect(cards).toContain('align-content: start;')
    // Нижний край — у низа окна: высота области не меньше её предела прокрутки.
    const limit = /max-height:\s*([^;]+);/.exec(cards)?.[1]
    expect(limit).toBeDefined()
    expect(cards).toContain(`min-height: ${limit};`)
  })

  it('колонка без рамки, фон один у всех колонок; пустая подпись — бледная, без рамки и фона', () => {
    const cards = body('.kanban-col__cards')
    expect(cards).not.toMatch(/box-shadow:|border:/)
    expect(cards).toMatch(/background:\s*[^;]+;/)
    // Фон задан только общим правилом: ни у одного другого правила колонки своего фона нет,
    // кроме подсветки цели перетаскивания.
    const own = rules(css).filter(
      (rule) =>
        rule.selectors.some((s) => /\.kanban-col(?:__cards|__empty)?$/.test(s)) &&
        /background/.test(rule.body),
    )
    expect(own.map((rule) => rule.selectors.join(', '))).toEqual([
      '.kanban-col__cards',
      '.kanban-col--over .kanban-col__cards',
    ])
    const empty = body('.kanban-col__empty')
    expect(empty).not.toMatch(/box-shadow:|border:|background/)
    expect(empty).toContain('color: var(--ink-3);')
  })

  it('точка застоя не наезжает на заголовок: справа у заголовка 16 px', () => {
    expect(body('.kanban-card--rotten .deal-card__title')).toContain('padding-right: 16px;')
  })

  it('шапка — шеврон: стрелка справа, у не первой колонки — выемка слева', () => {
    expect(body('.kanban-col__head')).toMatch(/clip-path:\s*polygon\(/)
    expect(body('.kanban-col:first-child .kanban-col__head')).toMatch(/clip-path:\s*polygon\(/)
  })

  it('название и итог — по одной строке с «…»', () => {
    for (const selector of ['.kanban-col__head .kanban-col__name', '.kanban-col__sums']) {
      const rule = body(selector)
      expect(rule, selector).toContain('white-space: nowrap;')
      expect(rule, selector).toContain('text-overflow: ellipsis;')
      expect(rule, selector).toContain('overflow: hidden;')
    }
  })

  it('название этапа — шрифт интерфейса 600; правило h2 каркаса его не задевает, правила h2 base.css слабее', () => {
    // Название этапа — <h2 class="kanban-col__name">: каркас задаёт шрифт заголовка (20px Display
    // 500) только h2 без класса, base.css — всем h2; правило канбана с меньшим весом проиграло бы.
    const own = rules(css).filter(
      (rule) =>
        /(?:^|\s)font:/.test(rule.body) &&
        rule.selectors.some((selector) => /\.kanban-col__name$/.test(selector)),
    )
    expect(own).toHaveLength(1)
    const [name] = own as [Rule]
    expect(name.body).toMatch(/font:\s*600 var\(--fs-ui\) \/ [\d.]+ var\(--ff-text\);/)
    expect(name.body).toContain('letter-spacing: normal;')
    const ownWeight = specificity(
      name.selectors.find((selector) => /\.kanban-col__name$/.test(selector)) ?? '',
    )

    // Правила h2, задающие шрифт: только с ними название и спорит.
    const global = [read('../../layout/app-layout.css'), read('../../styles/base.css')]
      .flatMap(rules)
      .filter((rule) => /(?:^|[\s;])(?:font|font-size|font-weight|letter-spacing):/.test(rule.body))
      .flatMap((rule) => rule.selectors)
      .filter((selector) => /(?:^|[\s>+~])h2(?::not\(\[class\]\))?$/.test(selector))
    // Правило каркаса — только для h2 без класса (тикет crm-pipedrive-look/48): у названия этапа
    // класс `kanban-col__name`, правило его не задевает. Остальные правила h2 — по весу.
    expect(global).toContain('.app-layout__main h2:not([class])')
    for (const selector of global.filter((s) => !s.endsWith('h2:not([class])'))) {
      expect(
        heavier(ownWeight, specificity(selector)),
        `${name.selectors} против ${selector}`,
      ).toBe(true)
    }
  })
})

// Фон шапки — на странице светлой темы. Полупрозрачный цвет считается после наложения на --bg,
// как в styles/tokens.test.ts.
type Rgba = [number, number, number, number]
const tokens = read('../../styles/tokens.css')

function themeToken(theme: 'dark' | 'light', name: string): string {
  const start =
    theme === 'dark' ? tokens.indexOf(':root,') : tokens.indexOf(':root[data-theme="light"]')
  const block = tokens.slice(start, tokens.indexOf('}', start))
  const value = block.match(new RegExp(`--${name}:\\s*([^;]+);`))?.[1]?.trim()
  if (!value) throw new Error(`в теме ${theme} нет токена --${name}`)
  const alias = value.match(/^var\(--([\w-]+)\)$/)?.[1]
  return alias ? themeToken(theme, alias) : value
}

function parse(value: string): Rgba {
  const hex = value.match(/^#([0-9a-f]{6})$/i)?.[1]
  if (hex) return [0, 2, 4].map((i) => Number.parseInt(hex.slice(i, i + 2), 16)).concat(1) as Rgba
  const rgb = value.match(/^rgb\((\d+) (\d+) (\d+)(?: \/ ([\d.]+))?\)$/)
  if (rgb) return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3]), Number(rgb[4] ?? 1)]
  throw new Error(`не разобран цвет ${value}`)
}

function over([r, g, b, a]: Rgba, [br, bg, bb]: Rgba): Rgba {
  return [r * a + br * (1 - a), g * a + bg * (1 - a), b * a + bb * (1 - a), 1]
}

function contrast(a: Rgba, b: Rgba): number {
  const luminance = ([r, g, b]: Rgba) => {
    const channel = (c: number) => {
      const s = c / 255
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
    }
    return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)
  }
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number]
  return (hi + 0.05) / (lo + 0.05)
}

// Тикет crm-pipedrive-look/61: «×», «↗», «⌃», «⌄» на левом краю боковой панели — с шагом 32 px:
// кнопки и ссылка 32 × 32 вплотную, без зазора.
describe('кнопки на левом краю боковой панели сделки', () => {
  it('шаг 32 px: кнопка 32 × 32, зазора нет', () => {
    expect(body('.deal-panel__rail')).toContain('gap: 0;')
    const button = body('.deal-panel__rail .ui-button')
    expect(button).toContain('width: 32px;')
    expect(button).toContain('height: 32px;')
    expect(button).toContain('padding: 0;')
  })
})

// Тикет crm-pipedrive-look/86: на телефоне колонка всегда первая, и правило первой колонки было
// сильнее — справа у шапки оставалась стрелка.
it('телефон: прямоугольная шапка сильнее стрелки первой колонки', () => {
  const phone = '.kanban .kanban-col .kanban-col__head'
  expect(body(phone)).toContain('clip-path: none;')
  const first = '.kanban-col:first-child .kanban-col__head'
  expect(heavier(specificity(first), specificity(phone))).toBe(false)
  expect(css.indexOf(phone)).toBeGreaterThan(css.indexOf(first))
})

describe('фон шапки колонки', () => {
  const background = body('.kanban-col__head').match(/background:\s*var\(--([\w-]+)\);/)?.[1]

  for (const theme of ['dark', 'light'] as const) {
    it(`в теме ${theme} шапка видна на странице, текст на ней — не ниже AA`, () => {
      expect(background).toBeDefined()
      const page = parse(themeToken(theme, 'bg'))
      const head = over(parse(themeToken(theme, background ?? '')), page)
      // Порог видимости — как у светлого --nav-on к --bg в styles/tokens.test.ts.
      expect(contrast(head, page)).toBeGreaterThanOrEqual(1.2)
      expect(contrast(parse(themeToken(theme, 'ink')), head)).toBeGreaterThanOrEqual(4.5)
      expect(contrast(parse(themeToken(theme, 'ink-2')), head)).toBeGreaterThanOrEqual(4.5)
    })
  }
})
