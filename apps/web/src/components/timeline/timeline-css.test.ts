import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// Цвета ленты и «Фокуса» (тикет crm-tasks/06, правка проверки PR #113): токены `--*-ink`
// (`--danger-ink`, `--win-ink`, `--accent-ink`…) — цвет текста поверх заливки того же цвета
// (styles/tokens.css): белый в светлой теме, почти чёрный в тёмной. Без своей заливки такой текст
// не виден ни в одной теме. Простой текст красится `--danger`, `--win` или `--ink*`.
//
// CSS в тестах Vitest не обрабатывает — читаем файл с диска, как styles/tokens.test.ts.
const css = readFileSync(
  fileURLToPath(import.meta.url).replace(/timeline-css\.test\.ts$/, 'timeline.css'),
  'utf8',
)

/** Правила файла: селектор и тело, без комментариев. */
function rules(): { selector: string; body: string }[] {
  const plain = css.replace(/\/\*[\s\S]*?\*\//g, '')
  return [...plain.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((match) => ({
    selector: (match[1] ?? '').trim(),
    body: match[2] ?? '',
  }))
}

const colorOf = (selector: string) =>
  rules()
    .find((rule) => rule.selector === selector)
    ?.body.match(/(?:^|;|\s)color:\s*([^;]+);/)?.[1]
    ?.trim()

describe('цвета текста ленты и «Фокуса»', () => {
  it('текст без своей заливки не красится токеном --*-ink', () => {
    const offenders = rules()
      .filter((rule) => /(?:^|;|\s)color:\s*var\(--[a-z]+-ink\)/.test(rule.body))
      .filter((rule) => !/background(?:-color)?:/.test(rule.body))
      .map((rule) => rule.selector)
    expect(offenders).toEqual([])
  })

  it('просроченная дата — --danger, сегодняшняя — --win, «Видалено» — --danger', () => {
    expect(colorOf('.focus__when--overdue')).toBe('var(--danger)')
    expect(colorOf('.focus__when--today')).toBe('var(--win)')
    expect(colorOf('.timeline__task-state--deleted')).toBe('var(--danger)')
  })
})
