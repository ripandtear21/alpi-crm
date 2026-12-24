import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { DEAL_LABEL_COLORS } from '@alpi/shared'
import { describe, expect, it } from 'vitest'

// Цвета меток (тикет crm-pipedrive-look/01): у каждого из 8 ключей packages/shared/src/deal-labels.ts
// есть цвет, подложка и подпись в светлой и тёмной темах, класс .deal-label--<ключ>, и подпись
// плашки на её подложке поверх каждого фона темы — не ниже AA. Подложка полупрозрачная, поэтому
// цвет считается после наложения, как в styles/tokens.test.ts. CSS Vitest не обрабатывает —
// файлы читаются с диска.
const AA = 4.5

const here = fileURLToPath(import.meta.url)
const read = (path: string) =>
  readFileSync(here.replace(/deal-labels-css\.test\.ts$/, path), 'utf8').replace(
    /\/\*[\s\S]*?\*\//g,
    '',
  )
const labelsCss = read('deal-labels.css')
const tokensCss = read('../../styles/tokens.css')

type Theme = 'dark' | 'light'
const THEMES: Theme[] = ['dark', 'light']
const GROUNDS = ['bg', 'surface', 'raised', 'hover']

/** Тело правила темы `theme` в файле `css`. */
function themeBlock(css: string, theme: Theme): string {
  const start = css.indexOf(`:root[data-theme="${theme}"]`)
  if (start < 0) throw new Error(`нет правила темы ${theme}`)
  const block = css.slice(start)
  return block.slice(block.indexOf('{') + 1, block.indexOf('}'))
}

function token(css: string, theme: Theme, name: string): string {
  const match = themeBlock(css, theme).match(new RegExp(`--${name}:\\s*([^;]+);`))
  if (!match?.[1]) throw new Error(`в теме ${theme} нет токена --${name}`)
  return match[1].trim()
}

type Rgba = [number, number, number, number]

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

function luminance([r, g, b]: Rgba): number {
  const channel = (c: number) => {
    const s = c / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)
}

function contrast(a: Rgba, b: Rgba): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number]
  return (hi + 0.05) / (lo + 0.05)
}

/** Тело правила с селектором ровно `selector`. */
function rule(selector: string): string {
  const found = [...labelsCss.matchAll(/([^{}]+)\{([^{}]*)\}/g)].find(
    (match) => (match[1] ?? '').trim() === selector,
  )
  return found?.[2] ?? ''
}

describe('цвета меток', () => {
  for (const color of DEAL_LABEL_COLORS) {
    for (const theme of THEMES) {
      it(`${color}, ${theme}: цвет, подложка и подпись заданы`, () => {
        for (const suffix of ['', '-wash', '-ink']) {
          expect(() => parse(token(labelsCss, theme, `deal-label-${color}${suffix}`))).not.toThrow()
        }
      })

      for (const ground of GROUNDS) {
        it(`${color}, ${theme}: подпись плашки на подложке поверх --${ground} — не ниже AA`, () => {
          const ink = parse(token(labelsCss, theme, `deal-label-${color}-ink`))
          const wash = over(
            parse(token(labelsCss, theme, `deal-label-${color}-wash`)),
            parse(token(tokensCss, theme, ground)),
          )
          expect(contrast(ink, wash)).toBeGreaterThanOrEqual(AA)
        })
      }
    }

    it(`${color}: класс .deal-label--${color} берёт токены своего ключа`, () => {
      const body = rule(`.deal-label--${color}`)
      expect(body).toContain(`--deal-label: var(--deal-label-${color});`)
      expect(body).toContain(`--deal-label-wash: var(--deal-label-${color}-wash);`)
      expect(body).toContain(`--deal-label-ink: var(--deal-label-${color}-ink);`)
    })
  }

  // Карточка канбана с «ще N» (тикет crm-fields/10) — той же высоты, что с одной полоской.
  it('строка «ще N» — высотой с полоску', () => {
    const height = (selector: string) => /(?:^|\s)height:\s*([^;]+);/.exec(rule(selector))?.[1]
    expect(height('.deal-label-stripe')).toBe('4px')
    expect(height('.deal-label-stripe-row')).toBe('4px')
  })

  it('тёмная тема — и тема по умолчанию', () => {
    expect(labelsCss).toMatch(/:root,\s*:root\[data-theme="dark"\]\s*\{/)
  })
})
