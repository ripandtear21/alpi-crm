// Только для замеров и тестов локального стенда (тикет crm-pipedrive-sync/30): поддельный Pipedrive
// объёмом около нашего. Записи вычисляются по номеру страницы, а не лежат в памяти, — иначе замер
// памяти загрузки считал бы и сам фейк. Данные выдуманные, сеть не ходит.
//
// Замер — та же команда стенда с этим фейком вместо настоящего Pipedrive (стенд должен работать):
//   node --max-old-space-size=4096 apps/api/src/pipedrive-sync/testing/volume-fake.ts <доля> load --dry-run
import { realpathSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { runLocalStand } from '../../cli/local-stand.ts'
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
}
export type Volume = typeof FULL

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

const fieldKey = (entity: string, n: number) => `${entity}${String(n).padStart(39, '0')}`
const fieldDefs = (entity: string, count: number) =>
  Array.from({ length: count }, (_, n) => ({
    field_name: `Поле ${entity} ${n}`,
    field_code: fieldKey(entity, n),
    field_type: 'varchar',
    options: null,
    is_custom_field: true,
    ui_visibility: {},
    important_fields: { enabled: false },
  }))

/** Заполненные поля у разных записей разные: поля заводятся в проекте, где у них есть значения. */
function customFields(entity: string, count: number, filled: number, id: number) {
  const values: Record<string, string | null> = {}
  for (let n = 0; n < count; n++) {
    const on = (n + id) % count < filled
    values[fieldKey(entity, n)] = on ? `значення ${id}-${n} ${'x'.repeat((id + n) % 60)}` : null
  }
  return values
}

const OWNER = USERS[0]?.id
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
  /** Доля сделок с несколькими участниками неизвестна: здесь — каждая двадцатая, с ещё двумя. */
  const participantsOf = (id: number) => {
    const main = personOf(id)
    const other = (n: number) => ((main - 1 + n) % volume.persons) + 1
    return id % 20 === 0 ? [...new Set([main, other(7), other(9)])] : [main]
  }
  /** Лид — третья открытая сделка такого контакта, пока контакты с парой есть. */
  const leadPerson = (n: number) => (((n - 1) * 50 + 1) % volume.persons) + 1
  const deal = (id: number) => {
    const alpi = id % 10 !== 0
    const status = id <= volume.openDeals ? 'open' : id % 8 === 0 ? 'won' : 'lost'
    return {
      id,
      title: `Угода ${id}`,
      owner_id: OWNER,
      creator_user_id: CREATOR,
      person_id: personOf(id),
      org_id: alpi ? null : (id % volume.organizations) + 1,
      pipeline_id: alpi ? 1 : 2,
      stage_id: (alpi ? 11 : 21) + (id % 2),
      value: id % 5000,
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
      lost_reason: status === 'lost' ? `Причина ${id % 70}` : null,
      products_count: id <= volume.dealsWithProducts ? 1 : 0,
      participants_count: participantsOf(id).length,
      label_ids: [],
      custom_fields: customFields('d', DEAL_FIELDS, DEAL_FILLED, id),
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
        owner_id: OWNER,
        org_id: id % 30 === 0 ? (id % volume.organizations) + 1 : null,
        phones: [
          { value: `+38050${String(id).padStart(7, '0')}`, primary: true, label: 'work' },
        ] as unknown[],
        emails: [{ value: `osoba${id}@example.com`, primary: true, label: 'work' }] as unknown[],
        add_time: added(id),
        update_time: updated(id),
        is_deleted: false,
        custom_fields: customFields('p', PERSON_FIELDS, PERSON_FILLED, id),
      }),
    },
    organizations: {
      count: volume.organizations,
      make: (id: number) => ({
        id,
        name: `Організація ${id}`,
        owner_id: OWNER,
        address: null,
        add_time: added(id),
        update_time: updated(id),
        is_deleted: false,
        custom_fields: {},
      }),
    },
    activities: {
      count: volume.activities,
      make: (id: number) => ({
        id,
        subject: `Задача ${id}`,
        type: id % 2 === 0 ? 'call' : 'meeting',
        owner_id: OWNER,
        creator_user_id: CREATOR,
        deal_id: (id % deals) + 1,
        lead_id: null,
        person_id: personOf((id % deals) + 1),
        org_id: null,
        participants: [{ person_id: personOf((id % deals) + 1), primary: true }],
        due_date: `2025-${month(id)}-${day(id)}`,
        due_time: null,
        duration: null,
        busy: true,
        done: id % 10 !== 0,
        marked_as_done_time: id % 10 !== 0 ? updated(id) : null,
        priority: null,
        note: id % 3 === 0 ? `<p>Коментар ${id} ${'о'.repeat(id % 200)}</p>` : null,
        is_deleted: false,
        add_time: added(id),
        update_time: updated(id),
      }),
    },
    notes: {
      count: volume.notes,
      make: (id: number) => ({
        id,
        user_id: OWNER,
        deal_id: (id % deals) + 1,
        person_id: null,
        org_id: null,
        lead_id: null,
        content: `<p>Нотатка ${id} ${'текст '.repeat(id % 80)}</p>`,
        add_time: v1Time(added(id)),
        update_time: v1Time(updated(id)),
        active_flag: true,
        pinned_to_deal_flag: false,
      }),
    },
    leads: { count: volume.leads, make: (n: number) => lead(n, false, leadPerson(n)) },
    archivedLeads: {
      count: volume.archivedLeads,
      make: (n: number) => lead(volume.leads + n, true, personOf(n)),
    },
  }
}

function lead(id: number, archived: boolean, person: number) {
  return {
    id: `00000000-0000-4000-8000-${String(id).padStart(12, '0')}`,
    title: `Лід ${id}`,
    owner_id: OWNER,
    creator_id: CREATOR,
    person_id: person,
    organization_id: null,
    value: null,
    expected_close_date: null,
    is_archived: archived,
    label_ids: [],
    source_name: 'API',
    add_time: added(id),
    update_time: updated(id),
  }
}

/** Товар сделки с id `deal`. */
const dealProduct = (deal: number) => ({
  id: deal,
  deal_id: deal,
  product_id: PRODUCTS[0]?.id,
  item_price: 1000,
  quantity: 1,
  discount: 0,
  discount_type: 'percentage',
  tax: 0,
  tax_method: 'none',
  comments: null,
  product_variation_id: null,
  is_enabled: true,
  add_time: added(deal),
  update_time: updated(deal),
})

/** Запись, которой в Pipedrive нет ни в списке, ни по id. */
const NOWHERE = 900_000_000

/**
 * Выгрузка с изъянами: у каждой `every`-й записи списка — связь, которой нет в списках (по id есть
 * или нет нигде), или данные, которых база не примет.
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
    persons: change(all.persons, 3, (id) => ({ first_name: `Особа\u0000${id}` })),
    activities: change(activities, 2, (id) => ({ deal_id: NOWHERE + id })),
    notes: change(all.notes, 3, loose),
  }
}

/**
 * `fetch` поддельного Pipedrive: v2 — курсор (номер записи), v1 — `start`/`limit`. `every` —
 * изъян у каждой `every`-й записи (flawed), `page` — записей в ответе самое большее.
 */
export function volumeFake(
  volume: Volume,
  { every = 0, page = 500 }: { every?: number; page?: number } = {},
): typeof globalThis.fetch {
  const whole = records(volume)
  const all = every > 0 ? flawed(whole, volume, every) : whole
  type Source = { count: number; make: (n: number) => unknown }
  const byId: Record<string, (id: number) => unknown> = {
    deals: (id) => ({ ...whole.deals.make(id), is_archived: false, archive_time: null }),
    persons: whole.persons.make,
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
  }
  const short: Record<string, unknown[]> = {
    '/v1/users': USERS,
    '/v1/activityTypes': ACTIVITY_TYPES,
    '/api/v2/pipelines': PIPELINES,
    '/api/v2/stages': STAGES,
    '/api/v2/products': PRODUCTS,
    '/api/v2/dealFields': fieldDefs('d', DEAL_FIELDS),
    '/api/v2/personFields': fieldDefs('p', PERSON_FIELDS),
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
    if (source) {
      const start = Number(url.searchParams.get('cursor') ?? url.searchParams.get('start') ?? 0)
      const limit = Math.min(page, Number(url.searchParams.get('limit') ?? 500))
      const size = Math.max(0, Math.min(limit, source.count - start))
      const next = start + size < source.count ? start + size : null
      return json(
        Array.from({ length: size }, (_, i) => source.make(start + i + 1)),
        {
          next_cursor: next === null ? null : String(next),
          pagination: { more_items_in_collection: next !== null, next_start: next },
        },
      )
    }
    if (url.pathname === '/api/v2/deals/products') {
      const ids = (url.searchParams.get('deal_ids') ?? '').split(',').map(Number)
      return json(ids.filter((id) => id <= volume.dealsWithProducts).map(dealProduct))
    }
    const asked = /^\/v1\/deals\/(\d+)\/participants$/.exec(url.pathname)
    if (asked) return json(participantItems(whole.participantsOf(Number(asked[1]))))
    const [, name = '', id = ''] = /^\/api\/v2\/(deals|persons)\/(\d+)$/.exec(url.pathname) ?? []
    const one = byId[name]
    if (one && Number(id) < NOWHERE) return json(one(Number(id)))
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
