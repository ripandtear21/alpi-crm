import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

// Тест-запрет (тикет crm-pipedrive-look/40; .scratch/crm-pipedrive-look/spec.md, «Личные
// настройки: формат дат и денег»): даты, время, числа и деньги интерфейса пишет только модуль
// формата `apps/web/src/format/`, по личным настройкам dmy/us и 24h/12h. Прямой вызов Intl или
// toLocale*String в другом месте пишет по языку интерфейса и не слушает настройки, поэтому
// роняет тест с именем файла и строкой. Тесты (`*.test.*`) не исключены: их ожидания тоже идут
// через модуль (`createFormat`) или фиксированными строками.

const INTL = /\bIntl\s*\.\s*(?:DateTimeFormat|NumberFormat)\b|\btoLocale(?:Date|Time)?String\b/

// Часы компьютера ничего не решают и не показывают (тикет crm-build/35): день, время и пояс берут из
// useZones() и общего модуля `packages/shared/src/time-zone`. Поэтому запрещены чтение и правка даты
// местными часами, пояс компьютера, момент из дня без пояса и день UTC вместо дня человека.
const COMPUTER_CLOCK = [
  /\.\s*[gs]et(?:FullYear|Month|Date|Day|Hours|Minutes|Seconds|Milliseconds)\s*\(/,
  /\bgetTimezoneOffset\b/,
  /\bresolvedOptions\s*\(\s*\)\s*\.\s*timeZone\b/,
  /\bto(?:Date|Time)String\s*\(/,
  /\b(?:new\s+Date|Date\.parse)\s*\(\s*`[^`]*T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?`/,
  /\btoISOString\s*\(\s*\)\s*\.\s*(?:slice|split|substring)\b/,
]
const FORBIDDEN = [INTL, ...COMPUTER_CLOCK]

const SOURCE = /\.(?:[cm]?[jt]sx?)$/

/** Строки файла с прямым вызовом: «путь:строка: текст». */
function directCalls(file: string, text: string): string[] {
  return text
    .split('\n')
    .flatMap((line, index) =>
      FORBIDDEN.some((rule) => rule.test(line)) ? [`${file}:${index + 1}: ${line.trim()}`] : [],
    )
}

// Путь — строкой: глобальный URL в тестах от happy-dom, readdirSync его не принимает.
const formatDir = dirname(fileURLToPath(import.meta.url))
const srcDir = dirname(formatDir)
const repoDir = dirname(dirname(dirname(srcDir)))

function sourceFiles(): string[] {
  return readdirSync(srcDir, { recursive: true, encoding: 'utf8' })
    .map((name) => join(srcDir, name))
    .filter((path) => SOURCE.test(path) && !path.startsWith(formatDir + sep))
}

describe('прямые Intl, toLocale*String и часы компьютера вне модуля формата', () => {
  it('находит каждый вид вызова и называет файл и строку', () => {
    const text = [
      'const a = 1',
      "const b = new Intl.DateTimeFormat('uk', { dateStyle: 'short' })",
      'const c = new Intl . NumberFormat(locale)',
      'date.toLocaleDateString(language)',
      'date.toLocaleTimeString()',
      'amount.toLocaleString()',
      'name.toLocaleLowerCase()',
      'new Intl.Collator(language)',
    ].join('\n')
    expect(directCalls('src/x.tsx', text)).toEqual([
      "src/x.tsx:2: const b = new Intl.DateTimeFormat('uk', { dateStyle: 'short' })",
      'src/x.tsx:3: const c = new Intl . NumberFormat(locale)',
      'src/x.tsx:4: date.toLocaleDateString(language)',
      'src/x.tsx:5: date.toLocaleTimeString()',
      'src/x.tsx:6: amount.toLocaleString()',
    ])
  })

  it('находит часы компьютера, а не дату по UTC и не момент с поясом', () => {
    const forbidden = [
      'const h = date.getHours()',
      'date.setDate(date.getDate() + 1)',
      'now.getTimezoneOffset()',
      'new Intl.Collator().resolvedOptions().timeZone',
      'now.toDateString()',
      `new Date(\`\${day}T00:00:00\`)`,
      `Date.parse(\`\${day}T23:59\`)`,
      'new Date().toISOString().slice(0, 10)',
    ]
    const allowed = [
      'date.getUTCHours()',
      'date.setUTCDate(1)',
      'setDate(value)',
      `new Date(\`\${day}T00:00:00Z\`)`,
      'new Date().toISOString()',
      'date.getTime()',
      `type(input, \`\${day}T12:30\`)`,
    ]
    expect(directCalls('src/x.tsx', [...forbidden, ...allowed].join('\n'))).toEqual(
      forbidden.map((line, index) => `src/x.tsx:${index + 1}: ${line}`),
    )
  })

  it('в apps/web/src вне format/ их нет', () => {
    const files = sourceFiles()
    // Обход дошёл до экранов: пустой список файлов не должен сойти за «нарушений нет».
    expect(files.some((path) => path.endsWith(join('layout', 'notifications-bell.tsx')))).toBe(true)
    const found = files.flatMap((path) =>
      directCalls(relative(repoDir, path).split(sep).join('/'), readFileSync(path, 'utf8')),
    )
    expect(found).toEqual([])
  })
})
