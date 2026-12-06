import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// Выбранный вид (тикет crm-pipedrive-look/11) подсвечен токенами текущего пункта --nav-on*:
// серый --hover на светлой странице даёт ~1.04:1 и выбранную «Воронку» не видно
// (docs/design/actum-design-system.md, «--nav-on*»). Контраст самих токенов проверяет
// styles/tokens.test.ts.
const css = readFileSync(
  fileURLToPath(import.meta.url).replace(/view-switcher-css\.test\.ts$/, 'view-switcher.css'),
  'utf8',
).replace(/\/\*[\s\S]*?\*\//g, '')

describe('переключатель видов: высота', () => {
  // Тикет crm-pipedrive-look/50: ссылка 30 px + рамка .ui-segmented по 3 px = 36 px (--control-h),
  // как у остальных контролов панели раздела.
  it('ссылка — 30 px в высоту', () => {
    const rule = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].find(
      (match) => (match[1] ?? '').trim() === '.view-switcher a',
    )?.[2]
    expect(rule).toMatch(/(?:^|[\s;])height:\s*30px;/)
  })
})

describe('переключатель видов: выбранный вид', () => {
  it('фон и текст — токены текущего пункта --nav-on и --nav-on-ink', () => {
    const rule = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].find(
      (match) => (match[1] ?? '').trim() === '.view-switcher a[aria-current="page"]',
    )?.[2]
    expect(rule).toBeDefined()
    expect(rule).toMatch(/background:\s*var\(--nav-on\);/)
    expect(rule).toMatch(/(?:^|[\s;])color:\s*var\(--nav-on-ink\);/)
  })
})
