import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// Только для тестов (тикет crm-pipedrive-look/70): поля, которые API пишет в историю записи
// (change_log), — из исходников apps/api/src. Новое поле в API попадает в список само, и тест
// ленты требует для него подпись, а не техническое имя.
//
// Что читается: списки LOGGED_FIELDS, поля строк (`field: '…'` или `field: КОНСТАНТА`) и списки
// diffFields(…, ['…']) в файлах, которые зовут recordChanges, и поля переноса истории Pipedrive.
// Поля относятся к видам записей, для которых файл пишет историю. Пользовательские поля
// (`custom.<код>`) подписывает описание поля (custom-change.tsx) — их здесь нет.

export type HistoryEntity = 'deal' | 'contact' | 'organization'
const ENTITIES: readonly HistoryEntity[] = ['deal', 'contact', 'organization']

// Не `new URL('…', import.meta.url)`: такую запись Vite заменяет адресом файла сборки.
const API_SRC = join(dirname(fileURLToPath(import.meta.url)), '../../../api/src')

/** Списки LOGGED_FIELDS: файл → чья история. */
const LOGGED_FIELDS_OF: Record<HistoryEntity, string> = {
  deal: 'deals/store.ts',
  contact: 'contacts/contacts.ts',
  organization: 'organizations/organizations.ts',
}

/** Перенос истории сделок Pipedrive пишет функцией базы, а не recordChanges. */
const PIPEDRIVE_HISTORY = 'pipedrive-sync/history.ts'

/** Имена из тех же файлов, которых в истории вида записи не бывает. */
const NOT_WRITTEN: Partial<Record<HistoryEntity, readonly string[]>> = {
  deal: [
    // duplicates/routes.ts: отметку «возможный дубль» снимает только у контактов.
    'possibleDuplicate',
    // merge/deal-core.ts: сравнивает labelIds, а пишет полем `labels`.
    'labelIds',
  ],
}

const source = (file: string) =>
  readFileSync(join(API_SRC, file), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '')

const quoted = (text: string) => [...text.matchAll(/'(\w+)'/g)].map((match) => match[1] ?? '')

/** Аргументы каждого вызова `name(` в тексте — до парной закрывающей скобки. */
function callsOf(text: string, name: string): string[] {
  return [...text.matchAll(new RegExp(`\\b${name}\\(`, 'g'))].map((match) => {
    const start = match.index + match[0].length
    let depth = 1
    let end = start
    while (end < text.length && depth > 0) {
      if (text[end] === '(') depth += 1
      if (text[end] === ')') depth -= 1
      end += 1
    }
    return text.slice(start, end - 1)
  })
}

/** Поля истории записи каждого вида, которые пишет API, по алфавиту. */
export function apiHistoryFields(): Record<HistoryEntity, string[]> {
  const files = readdirSync(API_SRC, { recursive: true, encoding: 'utf8' })
    .map((file) => file.replaceAll('\\', '/'))
    .filter((file) => file.endsWith('.ts') && !file.endsWith('.test.ts'))
  const texts = new Map(files.map((file) => [file, source(file)]))
  const constants = new Map(
    [...texts.values()].flatMap((text) =>
      [...text.matchAll(/const ([A-Z_]+) = '(\w+)'/g)].map(
        (m) => [m[1] ?? '', m[2] ?? ''] as const,
      ),
    ),
  )
  const found: Record<HistoryEntity, Set<string>> = {
    deal: new Set(),
    contact: new Set(),
    organization: new Set(),
  }
  const rowFields = (text: string) =>
    [...text.matchAll(/\bfield: (?:'(\w+)'|([A-Z_]+)\b)/g)].map((match) => {
      const field = match[1] ?? constants.get(match[2] ?? '')
      if (field === undefined) throw new Error(`не найдена константа поля истории ${match[2]}`)
      return field
    })

  for (const entity of ENTITIES) {
    const list = texts.get(LOGGED_FIELDS_OF[entity])?.match(/\bLOGGED_FIELDS = \[([^\]]*)\]/)?.[1]
    if (list === undefined) throw new Error(`нет LOGGED_FIELDS в ${LOGGED_FIELDS_OF[entity]}`)
    for (const field of quoted(list)) found[entity].add(field)
  }
  for (const [file, text] of texts) {
    const calls = file === 'change-log/record.ts' ? [] : callsOf(text, 'recordChanges')
    const entities = new Set<HistoryEntity>(file === PIPEDRIVE_HISTORY ? ['deal'] : [])
    for (const call of calls) {
      const type = call.match(/\btype: '(\w+)'/)?.[1]
      // Вид записи — переменная (`{ type, id }`): история может быть любой записи.
      for (const entity of ENTITIES) if (!type || type === entity) entities.add(entity)
    }
    if (entities.size === 0) continue
    const compared = callsOf(text, 'diffFields').flatMap((call) =>
      quoted(call.match(/\[([^\]]*)\]\s*,?\s*$/)?.[1] ?? ''),
    )
    for (const entity of entities) {
      for (const field of [...rowFields(text), ...compared]) found[entity].add(field)
    }
  }
  const listOf = (entity: HistoryEntity) =>
    [...found[entity]].filter((field) => !NOT_WRITTEN[entity]?.includes(field)).sort()
  return {
    deal: listOf('deal'),
    contact: listOf('contact'),
    organization: listOf('organization'),
  }
}
