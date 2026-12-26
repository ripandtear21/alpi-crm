// Только для замеров и тестов локального стенда (тикет crm-pipedrive-sync/30): поддельный Pipedrive
// объёмом около нашего. Записи вычисляются по номеру страницы, а не лежат в памяти, — иначе замер
// памяти загрузки считал бы и сам фейк. Данные выдуманные, сеть не ходит.
//
// Записи похожи на жизнь (тикет crm-pipedrive-sync/37): номера не только украинские, сделки без
// человека, задачи без даты, скидки, участники, поля в группах. Доли — в EVERY: настоящих мы не знаем,
// их назовёт пробный прогон, и подгонять — там. Что должно получиться в CRM, считает по этим же
// записям volume-content.ts.
//
// Замер — та же команда стенда с этим фейком вместо настоящего Pipedrive (стенд должен работать):
//   node --max-old-space-size=4096 apps/api/src/pipedrive-sync/testing/volume-fake.ts <доля> load --dry-run
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { MAX_NOTE_LENGTH } from '@alpi/shared'
import { runLocalStand } from '../../cli/local-stand.ts'
import { FIELD_GROUPS } from '../field-groups.ts'
import {
  ACTIVITY_TYPES,
  PIPELINES,
  PRODUCTS,
  participantItems,
  STAGES,
  TASK_FIELDS,
  USERS,
} from '../load-fake.ts'

/** Токен замера — выдуманный. */
export const VOLUME_TOKEN = 'vygadanyi-volume-token-0123456789abcdef'

/**
 * Объём при доле 1 — docs/research/pipedrive-sync.md, раздел 3.2: где там диапазон (контакты,
 * задачи, заметки), взята середина.
 */
const FULL = {
  deals: 206_000,
  /** Открытые — первые по номеру; у каждой пятидесятой пары — один контакт и лид (personOf, leads). */
  openDeals: 90_000,
  archivedDeals: 14_000,
  dealsWithProducts: 10_000,
  persons: 150_000,
  organizations: 5_000,
  activities: 600_000,
  notes: 250_000,
  leads: 1_000,
  archivedLeads: 8_700,
  /** Ссылки на Google Drive; сколько их у нас, не известно. */
  files: 5_000,
}
export type Volume = typeof FULL

/**
 * Доли видов данных: `[каждая, остаток]` — запись № n такая, когда n % каждая === остаток. Настоящих
 * долей мы не знаем. Виды накладываются: у одной записи их бывает несколько.
 */
export const EVERY = {
  // Контакты: у одного — один вид номера, первый подходящий (phonesOf).
  phoneOfThree: [300, 6],
  foreignPhone: [10, 1],
  shortPhone: [40, 2],
  localPhone: [5, 3],
  extensionPhone: [25, 4],
  noPhone: [15, 5],
  jobTitle: [6, 0],
  birthday: [9, 0],
  labels: [5, 0],
  messenger: [7, 0],
  // Сделки и лиды.
  dealWithoutPerson: [8, 5],
  titleOnly: [40, 7],
  lostWithoutReason: [9, 4],
  /** Участников двое вместе с основным контактом; у части из них — пятеро. */
  participants: [19, 9],
  fiveParticipants: [97, 9],
  leadWithoutPerson: [10, 4],
  /** Человек лида — из воронки «Франч»: своих сделок в проекте лидов у него нет. */
  leadOtherProject: [10, 6],
  // У прочих сделок с товаром строка одна.
  threeLines: [151, 9],
  // Задачи.
  taskWithoutDate: [7, 3],
  taskTime: [4, 0],
  taskPlace: [9, 4],
  taskPriority: [5, 1],
  // Заметки: с таблицей; ровно предельной длины; длиннее предела — таких CRM не хранит.
  noteTable: [50, 10],
  noteLongest: [1000, 7],
  noteTooLong: [5000, 8],
  // Задачи и заметки не на сделке: на человеке, у которого часто есть копия в другом проекте, и на компании.
  ofPerson: [11, 5],
  ofOrganization: [23, 6],
} as const satisfies Record<string, readonly [number, number]>
export const is = (kind: keyof typeof EVERY, n: number) => n % EVERY[kind][0] === EVERY[kind][1]

/** Контактов с одним и тем же номером (телефон школы или офиса). */
export const SHARED_BY_MANY = 500
export const MANY_PHONE = '+380445550000'

export function volumeAt(scale: number): Volume {
  return Object.fromEntries(
    Object.entries(FULL).map(([name, n]) => [name, Math.max(1, Math.round(n * scale))]),
  ) as Volume
}

/**
 * Полей у сделки — около 160, как у нас (docs/research/our-pipedrive.md, раздел 2.1); заполнено 20:
 * сколько заполнено у нас в среднем, не известно. Пустые приходят со значением null — худший
 * случай: отдаёт ли их список v2, не проверено.
 */
const DEAL_FIELDS = 160
const DEAL_FILLED = 20
const PERSON_FIELDS = 17
const PERSON_FILLED = 4

/** Записи с таким номером и дальше в Pipedrive нет ни в списке, ни по id. */
const NOWHERE = 900_000_000

const fieldKey = (letter: string, n: number) => `${letter}${String(n).padStart(39, '0')}`

/**
 * Поля записи: сперва с названиями и типами из таблицы групп (field-groups.ts) — они ложатся в разные
 * группы, — затем безымянные текстовые: им группы не найдётся.
 */
function fieldDefs(entity: 'deal' | 'contact', letter: string, count: number) {
  const named = Object.values(FIELD_GROUPS[entity]).flatMap((types) =>
    Object.entries(types).flatMap(([type, names]) => names.map((name) => ({ type, name }))),
  )
  return Array.from({ length: count }, (_, n) => {
    const { type, name } = named[n] ?? { type: 'varchar', name: `Поле ${letter} ${n}` }
    return {
      field_name: name,
      field_code: fieldKey(letter, n),
      field_type: type,
      options:
        type === 'enum' || type === 'set'
          ? [1, 2, 3].map((k) => ({ id: 10_000 + n * 10 + k, label: `Варіант ${n}-${k}` }))
          : null,
      is_custom_field: true,
      ui_visibility: {},
      important_fields: { enabled: false },
    }
  })
}
type FieldDef = ReturnType<typeof fieldDefs>[number]
export const VOLUME_DEAL_FIELDS = fieldDefs('deal', 'd', DEAL_FIELDS)
export const VOLUME_PERSON_FIELDS = fieldDefs('contact', 'p', PERSON_FIELDS)

/** Метки контакта — тоже поле персоны, но не пользовательское. */
export const PERSON_LABELS = [
  { id: 41, label: 'VIP' },
  { id: 42, label: 'Партнер' },
  { id: 43, label: 'Випускник' },
]
const PERSON_LABEL_FIELD = {
  field_name: 'Мітка',
  field_code: 'label_ids',
  field_type: 'set',
  options: PERSON_LABELS,
  is_custom_field: false,
}

/** Значение поля № `n` у записи `id` в том виде, в каком его отдаёт v2. */
function fieldValue({ field_type: type, options }: FieldDef, n: number, id: number): unknown {
  const option = (k: number) => options?.[(id + k) % 3]?.id
  switch (type) {
    case 'double':
      return ((id * 7 + n) % 10_000) / 4
    case 'monetary':
      return { value: ((id + n) % 5000) + 0.5, currency: id % 2 === 0 ? 'EUR' : 'UAH' }
    case 'date':
      return `2025-${month(id + n)}-${day(id)}`
    case 'daterange':
      return { value: `2025-${month(id)}-01`, until: `2025-${month(id)}-${day(id)}` }
    case 'time':
      return { value: `${String(id % 24).padStart(2, '0')}:30:00`, timezone_id: 1 }
    case 'address':
      return { value: `Київ, вул. Вигадана, ${id}` }
    case 'enum':
      return option(n)
    case 'set':
      return id % 2 === 0 ? [option(0), option(1)] : [option(0)]
    default:
      return `значення ${id}-${n} ${'x'.repeat((id + n) % 60)}`.trim()
  }
}

/** Заполненные поля у разных записей разные: поля заводятся в проекте, где у них есть значения. */
function customFields(defs: readonly FieldDef[], filled: number, id: number) {
  const values: Record<string, unknown> = {}
  for (const [n, def] of defs.entries()) {
    const on = (n + id) % defs.length < filled
    values[def.field_code] = on ? fieldValue(def, n, id) : null
  }
  return values
}

const OWNER = USERS[0]?.id
/**
 * Ответственные проектов: записи одного проекта — у своего, общие и ссылки на файлы — у OWNER. Участие ответственного в чужом
 * проекте и его имя на копии, заведённой ради чужой записи, — ошибка загрузки.
 */
export const MANAGER = { alpi: 604, franch: 605 }
const VOLUME_USERS = [
  ...USERS,
  { id: MANAGER.alpi, name: 'Менеджер ALPI', email: 'alpi@example.test', active_flag: true },
  { id: MANAGER.franch, name: 'Менеджер Франч', email: 'franch@example.test', active_flag: true },
]
/** Каждая десятая сделка — «Франча». */
const inAlpi = (deal: number) => deal % 10 !== 0
/** Ответственный записи со сделками `deals`; без сделок она в ALPI. */
function managerOf(deals: number[]) {
  if (!deals.some((id) => !inAlpi(id))) return MANAGER.alpi
  return deals.some(inAlpi) ? OWNER : MANAGER.franch
}
const CREATOR = USERS[2]?.id
const day = (id: number) => String((id % 27) + 1).padStart(2, '0')
const month = (id: number) => String((id % 12) + 1).padStart(2, '0')
const added = (id: number) => `2024-${month(id)}-${day(id)}T08:00:00Z`
const updated = (id: number) => `2025-${month(id)}-${day(id)}T09:30:00Z`
const v1Time = (iso: string) => iso.slice(0, 19).replace('T', ' ')

/** Номер записи → запись Pipedrive; номера с 1. */
function records(volume: Volume) {
  const deals = volume.deals + volume.archivedDeals
  /** У открытых сделок 1 и 2, 51 и 52… — один контакт в одной воронке. */
  const personOf = (id: number) => {
    const paired = id % 50 === 1 && id < volume.openDeals
    return paired ? id + 1 : ((id - 1) % volume.persons) + 1
  }
  const dealPerson = (id: number) =>
    is('dealWithoutPerson', id) || is('titleOnly', id) ? null : personOf(id)
  /** Все участники сделки, основной контакт — первым. */
  const participantsOf = (id: number) => {
    const main = dealPerson(id)
    if (main === null) return []
    const others = is('fiveParticipants', id) ? [7, 9, 11, 13] : is('participants', id) ? [7] : []
    return [...new Set([main, ...others.map((n) => ((main - 1 + n) % volume.persons) + 1)])]
  }
  /** Лид — третья открытая сделка такого контакта, пока контакты с парой есть. */
  const leadPerson = (n: number) =>
    // Персоны с номером, кратным десяти, — у сделок с таким же номером, а те — во «Франче».
    is('leadOtherProject', n)
      ? ((n * 10 - 1) % volume.persons) + 1
      : (((n - 1) * 50 + 1) % volume.persons) + 1
  const dealOrganization = (id: number) =>
    inAlpi(id) || is('titleOnly', id) ? null : (id % volume.organizations) + 1
  /** Каждая `step`-я сделка с `first`. */
  const every = (first: number, step: number) =>
    Array.from({ length: Math.floor((deals - first) / step) + 1 }, (_, n) => first + n * step)
  // Сделки человека — с его номером через каждые volume.persons и одна из пары (personOf).
  const personManager = (id: number) =>
    managerOf([id - 1, ...every(id, volume.persons)].filter((d) => d > 0 && dealPerson(d) === id))
  const organizationManager = (id: number) =>
    managerOf(
      every(id - 1, volume.organizations).filter((d) => d > 0 && dealOrganization(d) === id),
    )
  /** На чём задача или заметка: сделка, а у части — человек (лида или участник сделки) или компания. */
  const attached = (id: number) => {
    const none = { deal_id: null, person_id: null, org_id: null }
    if (is('ofPerson', id)) {
      const n = Math.floor(id / EVERY.ofPerson[0])
      const guests = every(EVERY.participants[1], EVERY.participants[0])
      const guest = guests[(n >> 1) % guests.length] ?? 1
      const person =
        n % 2 === 0
          ? leadPerson(((n >> 1) % volume.leads) + 1)
          : (participantsOf(guest)[1] ?? personOf(guest))
      return { on: { ...none, person_id: person }, owner: personManager(person) }
    }
    if (is('ofOrganization', id)) {
      const organization = (Math.floor(id / EVERY.ofOrganization[0]) % volume.organizations) + 1
      return {
        on: { ...none, org_id: organization },
        owner: organizationManager(organization),
      }
    }
    const deal = (id % deals) + 1
    return { on: { ...none, deal_id: deal }, owner: managerOf([deal]) }
  }
  const leadOf = (id: number, archived: boolean, person: number | null) =>
    // У лида Pipedrive есть человек или компания.
    lead(id, archived, person, person === null ? organizationManager(1) : personManager(person))
  const deal = (id: number) => {
    const alpi = inAlpi(id)
    const status = id <= volume.openDeals ? 'open' : id % 8 === 0 ? 'won' : 'lost'
    // Только название: ни человека, ни компании, ни суммы, ни полей.
    const bare = is('titleOnly', id)
    return {
      id,
      title: `Угода ${id}`,
      owner_id: managerOf([id]),
      creator_user_id: CREATOR,
      person_id: dealPerson(id),
      org_id: dealOrganization(id),
      pipeline_id: alpi ? 1 : 2,
      stage_id: (alpi ? 11 : 21) + (id % 2),
      value: bare ? null : id % 5000,
      currency: id % 3 === 0 ? 'EUR' : 'UAH',
      status,
      is_deleted: false,
      is_archived: id > volume.deals,
      archive_time: id > volume.deals ? updated(id) : null,
      add_time: added(id),
      update_time: updated(id),
      stage_change_time: added(id),
      won_time: status === 'won' ? updated(id) : null,
      lost_time: status === 'lost' ? updated(id) : null,
      close_time: status === 'open' ? null : updated(id),
      expected_close_date: null,
      lost_reason: status === 'lost' && !is('lostWithoutReason', id) ? `Причина ${id % 70}` : null,
      products_count: dealProducts(volume, id).length,
      participants_count: participantsOf(id).length,
      label_ids: [],
      custom_fields: customFields(VOLUME_DEAL_FIELDS, bare ? 0 : DEAL_FILLED, id),
    }
  }
  return {
    participantsOf,
    deals: { count: volume.deals, make: deal },
    archivedDeals: { count: volume.archivedDeals, make: (n: number) => deal(volume.deals + n) },
    persons: {
      count: volume.persons,
      make: (id: number) => ({
        id,
        name: `Особа ${id}`,
        first_name: 'Особа',
        last_name: String(id),
        owner_id: personManager(id),
        org_id: id % 30 === 0 ? (id % volume.organizations) + 1 : null,
        phones: phonesOf(id, volume),
        emails: [{ value: `osoba${id}@example.com`, primary: true, label: 'work' }],
        job_title: is('jobTitle', id) ? `Керівник відділу ${id % 50}` : null,
        birthday: is('birthday', id) ? `${1960 + (id % 45)}-${month(id)}-${day(id)}` : null,
        label_ids: is('labels', id)
          ? PERSON_LABELS.slice(0, (id % 3) + 1).map((label) => label.id)
          : [],
        im: is('messenger', id)
          ? [
              { value: `@osoba${id}`, label: 'telegram', primary: true },
              { value: `osoba${id}.example`, label: 'skype', primary: false },
            ]
          : [],
        add_time: added(id),
        update_time: updated(id),
        is_deleted: false,
        custom_fields: customFields(VOLUME_PERSON_FIELDS, PERSON_FILLED, id),
      }),
    },
    organizations: {
      count: volume.organizations,
      make: (id: number) => ({
        id,
        name: `Організація ${id}`,
        owner_id: organizationManager(id),
        address: null,
        add_time: added(id),
        update_time: updated(id),
        is_deleted: false,
        custom_fields: {},
      }),
    },
    activities: {
      count: volume.activities,
      make: (id: number) => {
        const { on, owner } = attached(id)
        const person_id = on.deal_id === null ? on.person_id : dealPerson(on.deal_id)
        return {
          id,
          subject: `Задача ${id}`,
          type: id % 2 === 0 ? 'call' : 'meeting',
          owner_id: owner,
          creator_user_id: CREATOR,
          ...on,
          lead_id: null,
          person_id,
          participants: person_id === null ? [] : [{ person_id, primary: true }],
          ...taskWhen(id),
          location: is('taskPlace', id) ? { value: `Київ, вул. Вигадана, ${id % 300}` } : null,
          busy: true,
          done: id % 10 !== 0,
          marked_as_done_time: id % 10 !== 0 ? updated(id) : null,
          priority: is('taskPriority', id) ? PRIORITY_IDS[Math.floor(id / 5) % 4] : null,
          note: id % 3 === 0 ? `<p>Коментар ${id} ${'о'.repeat(id % 200)}</p>` : null,
          is_deleted: false,
          add_time: added(id),
          update_time: updated(id),
        }
      },
    },
    notes: {
      count: volume.notes,
      make: (id: number) => {
        const { on, owner } = attached(id)
        return {
          id,
          user_id: owner,
          ...on,
          lead_id: null,
          content: noteHtml(id),
          add_time: v1Time(added(id)),
          update_time: v1Time(updated(id)),
          active_flag: true,
          pinned_to_deal_flag: false,
        }
      },
    },
    leads: {
      count: volume.leads,
      make: (n: number) => leadOf(n, false, is('leadWithoutPerson', n) ? null : leadPerson(n)),
    },
    archivedLeads: {
      count: volume.archivedLeads,
      make: (n: number) => leadOf(volume.leads + n, true, personOf(n)),
    },
  }
}

/** Номера вариантов важности (TASK_FIELDS, load-fake.ts); последнего CRM не знает. */
const PRIORITY_IDS = [261, 262, 263, 264]

/** Срок задачи: без даты; день; день, время (UTC) и длительность. */
function taskWhen(id: number) {
  if (is('taskWithoutDate', id)) return { due_date: null, due_time: null, duration: null }
  const due_date = `2025-${month(id)}-${day(id)}`
  return is('taskTime', id)
    ? { due_date, due_time: '08:30:00', duration: '00:45' }
    : { due_date, due_time: null, duration: null }
}

/** Номер контакта: у каждого свой, кроме короткого и двух общих. */
function phonesOf(id: number, volume: Volume) {
  const own = String(id).padStart(7, '0')
  const phone = (value: string, label = 'work') => [{ value, primary: true, label }]
  // Номер пятисот — у контактов с середины списка.
  const many = Math.min(SHARED_BY_MANY, Math.floor(volume.persons / 4))
  const middle = Math.floor(volume.persons / 2)
  if (id > middle && id <= middle + many) return phone(MANY_PHONE, 'office')
  const first = id - ((id - EVERY.phoneOfThree[1]) % EVERY.phoneOfThree[0])
  if (id >= first && id < first + 3) return phone(`+38063${String(first).padStart(7, '0')}`)
  if (is('foreignPhone', id)) return phone(`+44 7700 ${own.slice(0, 3)} ${own.slice(3)}`, 'mobile')
  if (is('shortPhone', id)) return phone(String(100 + (id % 900)), 'внутрішній')
  if (is('localPhone', id))
    return phone(`067 ${own.slice(0, 3)} ${own.slice(3, 5)} ${own.slice(5)}`)
  if (is('extensionPhone', id)) return phone(`+38044${own} доб. ${id % 90}`)
  return is('noPhone', id) ? [] : phone(`+38050${own}`)
}

function noteHtml(id: number): string {
  /** Абзац длиной `length` знаков вместе с тегами. */
  const filled = (length: number) => {
    const start = `<p>Нотатка ${id} `
    return `${start}${'д'.repeat(length - start.length - '</p>'.length)}</p>`
  }
  if (is('noteLongest', id)) return filled(MAX_NOTE_LENGTH)
  if (is('noteTooLong', id)) return filled(MAX_NOTE_LENGTH + 1)
  if (is('noteTable', id)) {
    const row = (...cells: string[]) =>
      `<tr>${cells.map((cell) => `<td>${cell}</td>`).join('')}</tr>`
    return `<p>Нотатка ${id}</p><table><tbody>${row('Етап', 'Сума')}${row('Аванс', String(id))}</tbody></table>`
  }
  return `<p>Нотатка ${id} ${'текст '.repeat(id % 80)}</p>`
}

function lead(id: number, archived: boolean, person: number | null, owner: number | undefined) {
  return {
    id: `00000000-0000-4000-8000-${String(id).padStart(12, '0')}`,
    title: `Лід ${id}`,
    owner_id: owner,
    creator_id: CREATOR,
    person_id: person,
    organization_id: person === null ? 1 : null,
    value: null,
    expected_close_date: null,
    is_archived: archived,
    label_ids: [],
    source_name: 'API',
    add_time: added(id),
    update_time: updated(id),
  }
}

/** Товары каталога; в load-fake.ts он один. */
const VOLUME_PRODUCTS = [
  ...PRODUCTS,
  { id: 502, name: 'Пакет PRO', is_deleted: false, prices: [{ currency: 'EUR', price: 250 }] },
  { id: 503, name: 'Консультація', is_deleted: false, prices: [{ currency: 'UAH', price: 700 }] },
]

const LINE = {
  item_price: 1000,
  quantity: 1,
  discount: 0,
  discount_type: 'percentage',
  tax: 0,
  tax_method: 'none',
  comments: null as string | null,
  /** Сумма строки, посчитанная здесь руками. */
  sum: 1000,
}
/**
 * Виды строк товаров — по кругу. Скидка суммой — со всей строки: так ли считает её Pipedrive, проверит
 * пробный прогон.
 */
const LINES = [
  LINE,
  { ...LINE, discount: 10, sum: 900 },
  { ...LINE, quantity: 3, item_price: 100, discount: 25, discount_type: 'amount', sum: 275 },
  { ...LINE, tax: 20, tax_method: 'exclusive', sum: 1200 },
  { ...LINE, tax: 20, tax_method: 'inclusive' },
  { ...LINE, quantity: 2.5, item_price: 99.9, discount: 12.5, comments: 'Зі знижкою', sum: 218.53 },
  { ...LINE, item_price: -50, sum: -50 },
  { ...LINE, quantity: 0.25, item_price: 480, comments: 'Чверть години', sum: 120 },
]

/** Строки товаров сделки с id `deal`. */
function dealProducts(volume: Volume, deal: number) {
  if (deal > volume.dealsWithProducts) return []
  return Array.from({ length: is('threeLines', deal) ? 3 : 1 }, (_, n) => ({
    // Номер первой строки — номер сделки, остальных — дальше всех сделок.
    id: n === 0 ? deal : NOWHERE + deal * 10 + n,
    deal_id: deal,
    product_id: VOLUME_PRODUCTS[(deal + n) % VOLUME_PRODUCTS.length]?.id,
    ...(LINES[(deal + n) % LINES.length] ?? LINE),
    currency: deal % 3 === 0 ? 'EUR' : 'UAH',
    product_variation_id: null,
    is_enabled: true,
    add_time: added(deal),
    update_time: updated(deal),
  }))
}

/** Ссылка на Google Drive (`/v1/files`): у сделки, а каждая пятая — у контакта. */
function driveFile(id: number, volume: Volume) {
  const record = ((id - 1) % Math.min(volume.deals, volume.persons)) + 1
  const ofPerson = id % 5 === 0
  return {
    id,
    user_id: OWNER,
    deal_id: ofPerson ? null : record,
    person_id: ofPerson ? record : null,
    org_id: null,
    lead_id: null,
    note_id: null,
    file_name: `Документ ${id}`,
    file_size: 0,
    remote_location: 'googledocs',
    remote_id: `vygadka-${id}`,
    url: `https://vygadka.pipedrive.com/v1/files/${id}/download`,
    add_time: v1Time(added(id)),
    update_time: v1Time(added(id)),
    active_flag: true,
  }
}

/**
 * Выгрузка с изъянами: у каждой `every`-й записи списка — связь, которой нет в списках (по id есть
 * или нет нигде), или валюта, которой CRM не знает.
 */
function flawed(all: ReturnType<typeof records>, volume: Volume, every: number) {
  type Source<T> = { count: number; make: (n: number) => T }
  const total = volume.deals + volume.archivedDeals
  const change = <T extends object>(
    source: Source<T>,
    nth: number,
    extra: (id: number) => object,
  ) =>
    ({
      count: source.count,
      make: (n: number) =>
        n % every === nth ? { ...source.make(n), ...extra(n) } : source.make(n),
    }) as Source<T>
  const loose = (id: number) => ({ deal_id: total + id })
  const deals = change(all.deals, 1, (id) => ({ person_id: volume.persons + id }))
  const activities = change(all.activities, 1, loose)
  return {
    ...all,
    deals: change(deals, 2, () => ({ currency: 'XXX' })),
    activities: change(activities, 2, (id) => ({ deal_id: NOWHERE + id })),
    notes: change(all.notes, 3, loose),
  }
}

/** Записи поддельного Pipedrive, какими их отдают списки; номера — с 1. */
export function volumeRecords(volume: Volume, every = 0) {
  const whole = records(volume)
  return {
    ...(every > 0 ? flawed(whole, volume, every) : whole),
    whole,
    productsOf: (deal: number) => dealProducts(volume, deal),
    files: { count: volume.files, make: (id: number) => driveFile(id, volume) },
  }
}

/** Сделка, которой ночью больше нет: ничья из тех, по чьим сделкам решают, где быть другим записям. */
export const NIGHT_GONE = 3
/** Столько первых задач и заметок ночью правили. */
const NIGHT_EDITED = 5000

/**
 * `fetch` поддельного Pipedrive: v2 — курсор (номер записи), v1 — `start`/`limit`. `every` —
 * изъян у каждой `every`-й записи (flawed), `page` — записей в ответе самое большее. `night` — тот же
 * Pipedrive после дня работы: сделки NIGHT_GONE нет, у задач и заметок не на сделке — новое время.
 */
export function volumeFake(
  volume: Volume,
  { every = 0, page = 500, night = false }: { every?: number; page?: number; night?: boolean } = {},
): typeof globalThis.fetch {
  const { whole, ...all } = volumeRecords(volume, every)
  /** Записи № `from`…`to` списка `path`. */
  const read = (path: string, { make }: Source, from: number, to: number) => {
    const found = Array.from({ length: to - from + 1 }, (_, i) => make(from + i) as object)
    if (!night) return found
    if (path === '/api/v2/deals')
      return found.filter((d) => (d as { id: number }).id !== NIGHT_GONE)
    const edited = path === '/api/v2/activities' || path === '/v1/notes'
    return found.map((record, i) =>
      edited && from + i <= NIGHT_EDITED && (record as { deal_id: unknown }).deal_id === null
        ? {
            ...record,
            update_time: path === '/v1/notes' ? '2026-01-11 10:00:00' : '2026-01-11T10:00:00Z',
          }
        : record,
    )
  }
  type Source = { count: number; make: (n: number) => unknown }
  /** Запись списка по id — та же, с тем же изъяном; остальные id есть только так. */
  const one =
    <T>(listed: { count: number; make: (n: number) => T }, rest: (id: number) => T) =>
    (id: number) =>
      id <= listed.count ? listed.make(id) : rest(id)
  const deal = one<object>(all.deals, whole.deals.make)
  const byId: Record<string, (id: number) => unknown> = {
    deals: (id) => ({ ...deal(id), is_archived: false, archive_time: null }),
    persons: one<object>(all.persons, whole.persons.make),
  }
  const paged: Record<string, Source> = {
    '/api/v2/deals': all.deals,
    '/api/v2/deals/archived': all.archivedDeals,
    '/api/v2/persons': all.persons,
    '/api/v2/organizations': all.organizations,
    '/api/v2/activities': all.activities,
    '/v1/notes': all.notes,
    '/v1/leads': all.leads,
    '/v1/leads/archived': all.archivedLeads,
    '/v1/files': all.files,
  }
  const short: Record<string, unknown[]> = {
    '/v1/recents': [],
    '/v1/users': VOLUME_USERS,
    '/v1/activityTypes': ACTIVITY_TYPES,
    '/api/v2/pipelines': PIPELINES,
    '/api/v2/stages': STAGES,
    '/api/v2/products': VOLUME_PRODUCTS,
    '/api/v2/dealFields': VOLUME_DEAL_FIELDS,
    '/api/v2/personFields': [...VOLUME_PERSON_FIELDS, PERSON_LABEL_FIELD],
    '/api/v2/organizationFields': [],
    '/api/v2/activityFields': TASK_FIELDS,
  }
  return (async (input: string | URL | Request) => {
    const url = new URL(String(input))
    const json = (data: unknown, additional: unknown = {}) =>
      new Response(JSON.stringify({ success: true, data, additional_data: additional }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    if (url.host !== 'api.pipedrive.com') throw new Error('фейк: чужой адрес')
    const source = paged[url.pathname]
    // Второе чтение — изменённые с начала прохода (withReturned, entities.ts): записи все давние.
    const again =
      url.searchParams.has('updated_since') && /\/(deals|leads|notes)$/.test(url.pathname)
    if (again) return json([], { next_cursor: null })
    if (source) {
      const start = Number(url.searchParams.get('cursor') ?? url.searchParams.get('start') ?? 0)
      const limit = Math.min(page, Number(url.searchParams.get('limit') ?? 500))
      const size = Math.max(0, Math.min(limit, source.count - start))
      const next = start + size < source.count ? start + size : null
      return json(read(url.pathname, source, start + 1, start + size), {
        next_cursor: next === null ? null : String(next),
        pagination: { more_items_in_collection: next !== null, next_start: next },
      })
    }
    if (url.pathname === '/api/v2/deals/products') {
      const ids = (url.searchParams.get('deal_ids') ?? '').split(',').map(Number)
      return json(ids.flatMap(all.productsOf))
    }
    const asked = /^\/v1\/deals\/(\d+)\/participants$/.exec(url.pathname)
    if (asked) return json(participantItems(whole.participantsOf(Number(asked[1]))))
    const [, name = '', id = ''] = /^\/api\/v2\/(deals|persons)\/(\d+)$/.exec(url.pathname) ?? []
    const find = byId[name]
    const gone = night && name === 'deals' && Number(id) === NIGHT_GONE
    if (find && !gone && Number(id) < NOWHERE) return json(find(Number(id)))
    const list = short[url.pathname]
    return list ? json(list) : new Response('{}', { status: 404 })
  }) as typeof globalThis.fetch
}

/** Замер: команда стенда на фейке, строки вывода — со временем, в конце — пики памяти. */
async function measure([scaleArg, ...args]: string[]): Promise<number> {
  const scale = Number(scaleArg)
  if (!(scale > 0 && scale <= 1) || args.length === 0) {
    console.error('Использование: volume-fake.ts <доля от 0 до 1> load [--dry-run]')
    return 2
  }
  const started = performance.now()
  const mb = (bytes: number) => Math.round(bytes / 1024 / 1024)
  let heap = 0
  const sample = () => {
    heap = Math.max(heap, process.memoryUsage().heapUsed)
  }
  const timer = setInterval(sample, 100)
  timer.unref()
  const stamp = (text: string) => {
    sample()
    const seconds = ((performance.now() - started) / 1000).toFixed(1)
    console.log(`[${seconds} с, куча до ${mb(heap)} МБ] ${text}`)
    heap = 0
  }
  const volume = volumeAt(scale)
  stamp(`доля ${scale}: ${JSON.stringify(volume)}`)
  const code = await runLocalStand(args, {
    env: process.env,
    out: { log: stamp, error: stamp },
    readToken: async () => VOLUME_TOKEN,
    // Без пауз клиента (10 запросов в секунду): они — время Pipedrive, а не загрузки.
    pipedrive: { fetch: volumeFake(volume), sleep: async () => {} },
  })
  // maxRSS — в килобайтах на обеих системах (libuv).
  stamp(`код ${code}; память процесса до ${mb(process.resourceUsage().maxRSS * 1024)} МБ`)
  return code
}

function isMain(): boolean {
  const entry = process.argv[1]
  return entry !== undefined && realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url))
}

if (isMain()) process.exitCode = await measure(process.argv.slice(2))
