import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// Шапка списка задач (тикет crm-pipedrive-look/35, правка проверки PR #192): «Список / Календар»
// и «+ Задача» стоят слева, сразу за заголовком, как на панели Pipedrive (§5.1). Шапка списков
// (lists.css, .list-head) разносит детей по краям (space-between); экран задач это отменяет.
// happy-dom страницу не раскладывает, поэтому проверяются правила файла; порядок в DOM
// проверяет tasks-page.test.tsx.
const css = readFileSync(
  fileURLToPath(import.meta.url).replace(/tasks-page-css\.test\.ts$/, 'tasks-page.css'),
  'utf8',
)
const plain = css.replace(/\/\*[\s\S]*?\*\//g, '')
const rules = [...plain.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((match) => ({
  selector: (match[1] ?? '').trim(),
  body: match[2] ?? '',
}))

describe('шапка списка задач: действия слева', () => {
  it('шапка прижимает заголовок и группу действий к левому краю', () => {
    const head = rules.find((rule) => rule.selector === '.list-head.tasks-head')
    expect(head?.body).toContain('justify-content: flex-start;')
  })

  it('никакое правило не отодвигает действия вправо', () => {
    const pushing = rules.filter(
      (rule) =>
        /(tasks-head|list-head)/.test(rule.selector) &&
        /margin-(left|right|inline-start|inline-end): auto/.test(rule.body),
    )
    expect(pushing.map((rule) => rule.selector)).toEqual([])
  })
})
