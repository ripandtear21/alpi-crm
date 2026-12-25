import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

// Только для тестов (тикет crm-pipedrive-look/70): поля, которые API пишет в историю записи
// (change_log), — из исходников apps/api/src. Новое поле в API попадает в список само, и тест
// ленты требует для него подпись, а не техническое имя.
//
// Что читается: списки LOGGED_FIELDS, поля строк (`field: '…'` или `field: КОНСТАНТА`) и списки
// diffFields(…, ['…']) в файлах, которые зовут recordChanges или recordChangeOfEach, и поля
// переноса истории Pipedrive.
// Поля относятся к видам записей, для которых файл пишет историю. Пользовательские поля
// (`custom.<код>`) подписывает описание поля (custom-change.tsx) — их здесь нет.
//
// Поля не должны теряться молча: список, который разбор не может прочитать целиком, файл из
// WRITERS без этих вызовов, recordChangeOfEach без понятного вида записи или поля и пропавшее поле
// из REQUIRED — ошибка, а не короткий список.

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

/** Файлы, которые пишут историю сделок, контактов и организаций: без её вызовов — ошибка. */
const WRITERS = [
  'contacts/contacts.ts',
  'deals/bulk.ts',
  'deals/deals.ts',
  'deals/dependents.ts',
  'deals/labels.ts',
  'deals/lines.ts',
  'deals/transfer.ts',
  'duplicates/routes.ts',
  'fields/values.ts',
  'history/bulk-undo/deal-fields.ts',
  'intake/deal-targets.ts',
  'intake/process.ts',
  'merge/contact-registry.ts',
  'merge/contacts.ts',
  'merge/deal-core.ts',
  'organizations/detach.ts',
  'organizations/organizations.ts',
]

/** Поля, которые API точно пишет: нет хотя бы одного — разбор разошёлся с исходниками. */
const REQUIRED: Record<HistoryEntity, readonly string[]> = {
  deal: [
    'title',
    'lostComment',
    'lostReasonText',
    'products',
    'labels',
    'mergedDealId',
    'mergedIntoId',
    'notDuplicateOf',
  ],
  contact: ['firstName', 'organizationId', 'ownerId', 'mergedContactId', 'notDuplicateOf'],
  organization: ['name', 'ownerId', 'deletedAt'],
}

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

/** Имена из списка `'a', 'b'`; пустой список, «...» и всё, кроме строк, — ошибка. */
function namesOf(list: string, where: string): string[] {
  const names = [...list.matchAll(/'(\w+)'/g)].map((match) => match[1] ?? '')
  const rest = list.replace(/'\w+'/g, '').replace(/[\s,]/g, '')
  if (names.length === 0 || rest !== '') {
    throw new Error(`${where}: список полей истории не прочитан целиком: [${list.trim()}]`)
  }
  return names
}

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

/**
 * Виды записей вызова recordChangeOfEach(author, вид, ids, изменение): вид — строка или переменная
 * цикла `for (const type of ['…'] as const)`; прочитать нельзя — ошибка.
 */
function typesOfEach(call: string, text: string, where: string): string[] {
  const type = call.split(',')[1]?.trim() ?? ''
  if (/^'\w+'$/.test(type)) return namesOf(type, where)
  const loop = /^\w+$/.test(type)
    ? text.match(new RegExp(`for \\(const ${type} of \\[([^\\]]*)\\]`))?.[1]
    : undefined
  if (loop === undefined) throw new Error(`${where}: не прочитан вид записи: ${type}`)
  return namesOf(loop, where)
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
    for (const field of namesOf(list, LOGGED_FIELDS_OF[entity])) found[entity].add(field)
  }
  for (const file of [...WRITERS, PIPEDRIVE_HISTORY]) {
    if (!texts.has(file)) throw new Error(`нет файла ${file}, который пишет историю`)
  }
  for (const [file, text] of texts) {
    // value-lists.ts пишет историю справочников, а не записей (вид записи там — переменная).
    if (file === 'change-log/record.ts' || file === 'value-lists/value-lists.ts') continue
    const calls = callsOf(text, 'recordChanges')
    const each = callsOf(text, 'recordChangeOfEach')
    if (calls.length + each.length === 0 && WRITERS.includes(file)) {
      throw new Error(`${file}: нет вызовов recordChanges и recordChangeOfEach`)
    }
    const entities = new Set<HistoryEntity>(file === PIPEDRIVE_HISTORY ? ['deal'] : [])
    for (const call of calls) {
      const type = call.match(/\btype: '(\w+)'/)?.[1]
      // Вид записи — переменная (`{ type, id }`): история может быть любой записи.
      for (const entity of ENTITIES) if (!type || type === entity) entities.add(entity)
    }
    for (const call of each) {
      const where = `${file}, recordChangeOfEach`
      if (rowFields(call).length === 0) throw new Error(`${where}: не прочитано поле истории`)
      const types = typesOfEach(call, text, where)
      for (const entity of ENTITIES) if (types.includes(entity)) entities.add(entity)
    }
    if (entities.size === 0) continue
    const compared = callsOf(text, 'diffFields').flatMap((call) => {
      // Третий аргумент — LOGGED_FIELDS (прочитан выше) или список на месте.
      if (/\bLOGGED_FIELDS\s*,?\s*$/.test(call)) return []
      return namesOf(call.match(/\[([^\]]*)\]\s*,?\s*$/)?.[1] ?? '', `${file}, diffFields`)
    })
    for (const entity of entities) {
      for (const field of [...rowFields(text), ...compared]) found[entity].add(field)
    }
  }
  for (const entity of ENTITIES) {
    const lost = REQUIRED[entity].filter((field) => !found[entity].has(field))
    if (lost.length > 0) throw new Error(`история ${entity}: не найдены поля ${lost.join(', ')}`)
  }
  const listOf = (entity: HistoryEntity) =>
    [...found[entity]].filter((field) => !NOT_WRITTEN[entity]?.includes(field)).sort()
  return {
    deal: listOf('deal'),
    contact: listOf('contact'),
    organization: listOf('organization'),
  }
}
