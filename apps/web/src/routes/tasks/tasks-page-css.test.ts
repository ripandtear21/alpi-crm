import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// Панель задач (тикет crm-pipedrive-look/52): одна на списке и в календаре, на общей панели
// раздела (components/page-toolbar). happy-dom страницу не раскладывает, поэтому проверяются
// правила файлов; порядок в DOM проверяют tasks-page.test.tsx и tasks-calendar-page.test.tsx,
// высоту и оси на 1440 и 390 px — скриншоты (Done when тикета).

const here = dirname(fileURLToPath(import.meta.url))

/** Файл стилей по пути от папки этого теста, без комментариев. */
function stylesheet(relative: string): string {
  return readFileSync(resolve(here, relative), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
}

const css = stylesheet('./tasks-page.css')
const toolbarCss = stylesheet('../../components/page-toolbar/page-toolbar.css')
const chipsTsx = readFileSync(
  resolve(here, '../../components/task-type-chips/task-type-chips.tsx'),
  'utf8',
)

const rules = (source: string) =>
  [...source.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((match) => ({
    selector: (match[1] ?? '').replace(/\s+/g, ' ').trim(),
    body: match[2] ?? '',
  }))

/** Тело правила с селектором ровно `selector` в файле `source`. */
function body(selector: string, source = css): string {
  const found = rules(source).find((rule) => rule.selector === selector)
  expect(found, selector).toBeDefined()
  return found?.body ?? ''
}

/** Специфичность селектора без псевдоэлементов: классы, атрибуты и псевдоклассы (у :is и :not — самый сильный аргумент). */
function classCount(selector: string): number {
  let rest = selector
  let count = 0
  for (const match of selector.matchAll(/:(?:is|not)\(([^()]*)\)/g)) {
    const inner = (match[1] ?? '').split(',').map((part) => classCount(part.trim()))
    count += Math.max(0, ...inner)
    rest = rest.replace(match[0], ' ')
  }
  return count + (rest.match(/\.[\w-]+|\[[^\]]+\]|:[\w-]+/g) ?? []).length
}

describe('панель задач: раскладка', () => {
  it('отступ до таблицы — нижний отступ панели 16 px; у строк задач своих отступов снизу нет', () => {
    expect(body('.page-toolbar', toolbarCss)).toContain('margin-bottom: var(--s-4);')
    const pushing = rules(css).filter(
      (rule) =>
        /tasks-(quick|period|filters|toolbar)/.test(rule.selector) &&
        (/margin-(bottom|block)/.test(rule.body) ||
          (/margin:/.test(rule.body) && !/margin: 0;/.test(rule.body))),
    )
    expect(pushing.map((rule) => rule.selector)).toEqual([])
    expect(css).not.toMatch(/tasks-selection-slot/)
  })

  it('чипы, период и фильтр («Я ▾») — 30 px пилюлей, сильнее правила панели 36 px', () => {
    const selector =
      '.tasks-toolbar :is(.task-type-chips, .tasks-period, .tasks-filters) .ui-button:not(.ui-popup *)'
    const pill = body(selector)
    expect(pill).toContain('min-height: 30px;')
    expect(pill).toContain('height: 30px;')
    expect(pill).toContain('border-radius: var(--r-pill);')
    const panel = '.page-toolbar :is(.ui-button, .ui-select, .ui-input):not(.ui-popup *)'
    body(panel, toolbarCss)
    expect(classCount(selector)).toBeGreaterThan(classCount(panel))
    // Чипы типов — тоже 30 px.
    expect(chipsTsx).toMatch(/const CHIP_PX = 30\b/)
  })

  it('«Список | Календар»: сегмент 30 px в рамке .ui-segmented — 36 px, как кнопки первой строки', () => {
    expect(body('.tasks-switcher a')).toContain('height: 30px;')
    expect(body('.tasks-switcher a[aria-current="page"]')).toContain('background: var(--nav-on);')
  })

  it('ряд типов берёт остаток второй строки (flex-basis 0), а не ширину всех чипов', () => {
    expect(body('.tasks-toolbar .page-toolbar__start:has(> .task-type-chips)')).toContain(
      'flex: 1 1 0;',
    )
  })

  it('список фильтра ответственного у правого края строки открывается влево и не шире экрана', () => {
    const list = body('.tasks-filter__list')
    expect(list).toContain('right: 0;')
    expect(list).not.toMatch(/(^|[\s;])left:/)
    expect(list).toContain('max-width: calc(100vw - 2rem);')
  })

  it('«Вибрано» в строке «Додати умову» — без отступов сверху и снизу', () => {
    const selection = body('.tasks-toolbar .list-selection')
    expect(selection).toContain('margin: 0;')
    expect(selection).toContain('padding-block: 0;')
  })
})

/** Текст блока `@media <query> { … }` файла стилей задач. */
function mediaBlock(query: string): string {
  const head = `@media ${query} {`
  const start = css.indexOf(head)
  expect(start, head).toBeGreaterThan(-1)
  let depth = 0
  for (let index = start + head.length - 1; index < css.length; index += 1) {
    if (css[index] === '{') depth += 1
    if (css[index] === '}') {
      depth -= 1
      if (depth === 0) return css.slice(start + head.length, index)
    }
  }
  throw new Error(`блок ${head} не закрыт`)
}

// Проверка PR #280: на 390 px слот «справа» строки «Додати умову» переносился, и появление
// «Вибрано» сдвигало таблицу на 118 px. Требование crm-tasks/15 — таблица не сдвигается при
// любой ширине: в строке «Вибрано» стоит, только когда строка заведомо не меняет высоту (от
// 1281 px и без открытых условий), иначе — плашка вне потока. Два блока @media делят ширины без
// зазора. Положение таблицы на 390–1920 px с выбором и без замерено в headless Chromium.
const OVERLAY_SELECTOR =
  '.tasks-toolbar .page-toolbar__row:has(.quick-conditions > :not(.quick-conditions__actions)) .list-selection'

/** Плашка вне потока: у нижнего края экрана, непрозрачная, над страницей, но под окнами. */
function expectOverlay(rule: string) {
  expect(rule).toContain('position: fixed;')
  expect(rule).toContain('bottom: var(--s-4);')
  expect(rule).toContain('background: var(--surface);')
  expect(rule).toContain('z-index: var(--z-top);')
}

describe('«Вибрано» не сдвигает таблицу (тикет crm-tasks/15)', () => {
  it('до 1280 px — плашка вне потока у нижнего края экрана; странице — запас снизу', () => {
    const narrow = mediaBlock('(max-width: 1280px)')
    expectOverlay(body('.tasks-toolbar .list-selection', narrow))
    expect(body('.tasks-page:has(.tasks-toolbar .list-selection)', narrow)).toContain(
      'padding-bottom:',
    )
  })

  it('открыто условие или форма сохранения — плашка при любой ширине: «слева» меняет высоту', () => {
    expectOverlay(body(OVERLAY_SELECTOR))
    expect(
      body(
        '.tasks-page:has(.quick-conditions > :not(.quick-conditions__actions)):has(.list-selection)',
      ),
    ).toContain('padding-bottom:')
    // Сильнее правила строки (отступы 0): у него меньше классов.
    expect(classCount(OVERLAY_SELECTOR)).toBeGreaterThan(
      classCount('.tasks-toolbar .list-selection'),
    )
  })

  it('от 1281 px — в строке «Додати умову»; «слева» с flex-basis 0, и «справа» не переносится', () => {
    const wide = mediaBlock('(min-width: 1281px)')
    expect(body('.tasks-toolbar .page-toolbar__start:has(> .quick-conditions)', wide)).toContain(
      'flex-basis: 0;',
    )
    expect(wide).not.toMatch(/position:/)
  })
})

// Тикет crm-pipedrive-look/60: строка задачи — в одну строку, как строки таблиц тикета 59.
// happy-dom ширины не считает: здесь — правила, ширины и высота строки — на скриншотах.
describe('таблица задач: ширины, многоточие, прокрутка (тикет crm-pipedrive-look/60)', () => {
  const clipped = (rule: string) => {
    expect(rule).toContain('overflow: hidden;')
    expect(rule).toContain('text-overflow: ellipsis;')
    expect(rule).toContain('white-space: nowrap;')
  }

  it('«Тема» — от 240 до 280 px; текст темы — с многоточием, «Нове» и значок не сжимаются', () => {
    const cell = body('.tasks-subject-cell')
    expect(cell).toContain('display: flex;')
    expect(cell).toContain('min-width: 240px;')
    expect(cell).toContain('max-width: 280px;')
    const subject = body('.tasks-subject')
    clipped(subject)
    expect(subject).toContain('min-width: 0;')
    expect(body('.tasks-subject-cell > :is(svg, .tasks-new)')).toContain('flex: none;')
  })

  it('ячейки — в одну строку с многоточием; «Угода» не уже 180 px, остальные — по содержимому', () => {
    const clip = body('.tasks-clip')
    clipped(clip)
    expect(clip).toContain('display: block;')
    expect(clip).toMatch(/max-width: \d+px;/)
    expect(clip).not.toMatch(/(^|[^-])width:/)
    expect(body('.tasks-clip--deal')).toContain('min-width: 180px;')
  })

  it('обёртка таблицы: тень у правого края, пока есть что прокручивать; фокус с клавиатуры виден', () => {
    const wrap = body('.tasks-table-wrap')
    // Заглушка цвета таблицы в конце содержимого (local) закрывает тень у края окна (scroll).
    expect(wrap).toMatch(/linear-gradient\(to right, transparent, var\(--surface\) 50%\)[^,]*local/)
    expect(wrap).toMatch(
      /linear-gradient\(to left, color-mix\(in srgb, var\(--ink\) \d+%, transparent\), transparent\)[^,]*scroll/,
    )
    expect(body('.tasks-table-wrap:focus-visible')).toContain('outline:')
  })

  it('галочка «Виконано» — по центру строки без отступа сверху: строка не растёт до 38 px', () => {
    const check = body('.tasks-page .list-table td > .ui-check')
    expect(check).toContain('display: flex;')
    expect(check).toContain('align-items: center;')
    expect(body('.tasks-page .list-table td > .ui-check input')).toContain('margin: 0;')
  })
})
