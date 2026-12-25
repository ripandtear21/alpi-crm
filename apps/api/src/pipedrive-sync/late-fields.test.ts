import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { sql } from 'kysely'
import { describe, expect, it, vi } from 'vitest'
import { createPipedriveClient, PipedriveTimeout } from '../pipedrive-filters/client.ts'
import { localDiskStorage } from '../storage/storage.ts'
import { withSyncProject } from './context.ts'
import { DEAL_PRODUCTS_KEY, writeUnmappedSection } from './fields.ts'
import { CITY_KEY, LOAD_TOKEN, SOURCE_KEY, TASK_FIELDS } from './load-fake.ts'
import { type FieldCache, newFieldCache, runPoll, runRefresh } from './poll.ts'
import { runReconcile } from './reconcile.ts'
import { lead } from './sync-fake.ts'
import { type Base, load, loadBench, NOW, openBase, syncOptions } from './testing/load-bench.ts'
import { addFile, FILE, files, idOf, projectOf } from './testing/moved-deal.ts'
import { openIssueLines } from './testing/record-sets.ts'

// Поле или вариант появились в Pipedrive между чтениями описаний, а их значение пришло раньше (тикет
// crm-pipedrive-sync/43): оно ложится в запись само. Настоящий PostgreSQL против поддельного Pipedrive,
// данные выдуманные. Описания опрос читает раз в час, минуты опроса — от NOW.

loadBench()
vi.setConfig({ testTimeout: 120_000 })

const key = (letter: string) => `${letter}${'43'.padStart(39, '0')}`
// Поля сделок и лидов: у первых двух есть значения с загрузки, остальные появятся позже.
const WAY = key('a')
const TAGS = key('b')
const NEW = key('c')
const SUM = key('d')
const SLOT = key('e')
const LEVEL = key('f')
const PERSON_NEW = `a${'44'.padStart(39, '0')}`
const SIZE = `b${'44'.padStart(39, '0')}`
const PLACE = `c${'44'.padStart(39, '0')}`
const PERSON_SUM = `d${'44'.padStart(39, '0')}`
const ORG_SUM = `e${'44'.padStart(39, '0')}`

const LEAD = '5f1d2c3b-0a1b-4c2d-8e3f-000000000043'
const OTHER_LEAD = '5f1d2c3b-0a1b-4c2d-8e3f-000000000044'
/**
 * Время правок в Pipedrive; LATER — у другой записи: курсор уходит дальше, и первую больше не
 * присылают.
 */
const AT = '2026-12-14T08:50:00Z'
const LATER = '2026-12-14T08:55:00Z'

const FIELD_PATHS = ['activityFields', 'dealFields', 'organizationFields', 'personFields'].map(
  (name) => `/api/v2/${name}`,
)

const field = (code: string, name: string, type: string, labels?: string[]) => ({
  field_name: name,
  field_code: code,
  field_type: type,
  options: labels?.map((label, i) => ({ id: i + 1, label })) ?? null,
  is_custom_field: true,
  ui_visibility: {},
  important_fields: { enabled: false },
})
const cityField = field(CITY_KEY, 'Місто', 'varchar')
const sourceField = field(SOURCE_KEY, 'Джерело', 'varchar')

/** Описания до того, как в Pipedrive завели новое. */
function describeOld({ fake }: Base) {
  fake.extra.dealFields = [
    cityField,
    field(WAY, 'Спосіб', 'enum', ['Перший']),
    field(TAGS, 'Теги', 'set', ['А', 'Б']),
  ]
  fake.extra.personFields = [sourceField, field(LEVEL, 'Рівень', 'enum', ['Перший'])]
  fake.extra.organizationFields = [field(SIZE, 'Розмір', 'enum', ['Мала'])]
}

/** То же и новое: по варианту у каждого списка и по полю у каждой сущности. */
function describeNew({ fake }: Base) {
  fake.extra.dealFields = [
    cityField,
    field(WAY, 'Спосіб', 'enum', ['Перший', 'Другий']),
    field(TAGS, 'Теги', 'set', ['А', 'Б', 'В']),
    field(NEW, 'Нове поле', 'varchar'),
    field(SUM, 'Сума договору', 'monetary'),
  ]
  fake.extra.personFields = [
    sourceField,
    field(LEVEL, 'Рівень', 'enum', ['Перший', 'Другий']),
    field(PERSON_NEW, 'Нове поле', 'varchar'),
  ]
  fake.extra.organizationFields = [
    field(SIZE, 'Розмір', 'enum', ['Мала', 'Велика']),
    field(PLACE, 'Нове поле', 'varchar'),
  ]
}

const options = (base: Base, fieldCache: FieldCache, minutes: number) => ({
  ...syncOptions(base),
  fieldCache,
  now: () => new Date(NOW.getTime() + minutes * 60_000),
})

/** База после загрузки и опроса, который только что прочитал описания. */
async function opened(name: string) {
  const base = await openBase(name, ({ deals, persons, organizations, leads }) => {
    deals.set(1005, { ...deals.get(1005), custom_fields: { [WAY]: 1, [TAGS]: [1, 2] } })
    persons.set(905, { ...persons.get(905), custom_fields: { [LEVEL]: 1 } })
    organizations.set(805, { ...organizations.get(805), custom_fields: { [SIZE]: 1 } })
    for (const id of [LEAD, OTHER_LEAD]) leads.set(id, lead(id))
  })
  describeOld(base)
  expect(await load(base)).not.toBeNull()
  const cache = newFieldCache()
  await runPoll(options(base, cache, 0))
  return { base, cache }
}

/** Pipedrive меняет поля сделок: номер → значения. */
function setDeals({ fake }: Base, deals: Record<number, Record<string, unknown>>) {
  for (const [id, custom_fields] of Object.entries(deals)) {
    fake.change('deals', Number(id), { custom_fields, update_time: AT })
  }
}

/** Опрос в том же часу: описания прежние. Последней изменилась сделка 1011. */
async function pollWithin(base: Base, cache: FieldCache) {
  base.fake.change('deals', 1011, { update_time: LATER })
  base.fake.mark()
  expect((await runPoll(options(base, cache, 30))).status).toBe('done')
  expect(asked(base)).toEqual([])
}

const asked = ({ fake }: Base) =>
  fake
    .paths()
    .filter((path) => FIELD_PATHS.includes(path))
    .sort()

type Kind = 'deal' | 'lead' | 'contact' | 'organization'

/** Свои поля записи: название поля → значение, у списков — названия вариантов. */
async function valuesOf(base: Base, type: Kind, id: number | string, code = 'alpi') {
  const table = type === 'lead' ? 'deal' : type
  const { rows } = await sql<{ custom: Record<string, unknown> }>`
    select t.custom from external_link l join project p on p.id = l.project_id
    join ${sql.table(table)} t on t.id::text = l.entity_id
    where p.code = ${code} and l.entity_type = ${type} and l.external_id = ${String(id)}
  `.execute(base.owner)
  const { rows: names } = await sql<{ id: string; name: string }>`
    select d.code as id, d.name_uk as name from field_definition d
    join project p on p.id = d.project_id where p.code = ${code} and d.entity = ${table}
    union all select id::text, name_uk from field_option
  `.execute(base.owner)
  const named = new Map(names.map((row) => [row.id, row.name]))
  const label = (value: unknown) => named.get(String(value)) ?? value
  return Object.fromEntries(
    Object.entries(rows[0]?.custom ?? {}).map(([field, value]) => [
      label(field),
      Array.isArray(value) ? value.map(label) : label(value),
    ]),
  )
}

/** Записи, чьи значения ждут поля. */
async function waiting({ owner }: Base) {
  const { rows } = await sql<{ line: string }>`
    select entity_type || ' ' || entity_id as line from pipedrive_unmapped
    where data ? 'custom_fields' order by 1
  `.execute(owner)
  return rows.map((row) => row.line)
}

const unmapped = async ({ owner }: Base) =>
  (await openIssueLines(owner)).filter((line) => line.endsWith('UNMAPPED_FIELD'))

const fieldNames = async ({ owner }: Base, code: string) => {
  const { rows } = await sql<{ name: string }>`
    select d.name_uk as name from field_definition d join project p on p.id = d.project_id
    where p.code = ${code} and d.entity = 'deal' order by d.name_uk
  `.execute(owner)
  return rows.map((row) => row.name)
}

/** Число строк и отпечаток каждой таблицы, кроме времени последнего опроса. */
async function snapshot({ owner }: Base) {
  const { rows: tables } = await sql<{ name: string }>`
    select table_name as name from information_schema.tables
    where table_schema = 'public' and table_type = 'BASE TABLE'
  `.execute(owner)
  const out: Record<string, unknown> = {}
  for (const { name } of tables) {
    const { rows } = await sql`
      select count(*)::int as n, md5(string_agg(line, ',' order by line)) as hash
      from (select (to_jsonb(t) - 'last_poll_at')::text as line from ${sql.table(name)} t) s
    `.execute(owner)
    out[name] = rows[0]
  }
  return out
}

describe('проход оборвался после чтения описаний', () => {
  it('Pipedrive не ответил вовремя — следующий проход читает описания снова, поле и значение на месте', async () => {
    const { base, cache } = await opened('late_timeout')
    describeNew(base)
    setDeals(base, { 1003: { [NEW]: 'Значення', [WAY]: 2 } })
    const cursors = async () => {
      const { rows } = await sql`
        select entity, last_update_time from pipedrive_cursor order by entity
      `.execute(base.owner)
      return rows
    }
    const before = await cursors()
    const silent = createPipedriveClient({
      token: LOAD_TOKEN,
      sleep: async () => {},
      now: () => NOW.getTime(),
      timeoutMs: 100,
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        if (new URL(String(input)).pathname !== '/api/v2/deals') return base.fake.fetch(input, init)
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('прервано')))
        })
      }) as typeof fetch,
    })
    base.fake.mark()
    const aborted = runPoll({ ...options(base, cache, 61), client: silent })
    await expect(aborted).rejects.toBeInstanceOf(PipedriveTimeout)
    expect(asked(base)).toEqual(FIELD_PATHS)
    expect(await cursors()).toEqual(before)

    base.fake.mark()
    expect((await runPoll(options(base, cache, 66))).status).toBe('done')
    expect(asked(base)).toEqual(FIELD_PATHS)
    const written = { 'Нове поле': 'Значення', Спосіб: 'Другий' }
    expect(await valuesOf(base, 'deal', 1003)).toEqual(written)
    expect(await unmapped(base)).toEqual([])
    // Поля записаны — описания снова служат час.
    base.fake.mark()
    await runPoll(options(base, cache, 120))
    expect(asked(base)).toEqual([])
  })
})

describe('поле и вариант появились между чтениями описаний', () => {
  it.each([
    ['опрос через час', 'poll', 61],
    ['ночная сверка', 'night', 31],
  ] as const)(
    '%s дописывает значения сделке, лиду, контакту и организации без новой правки',
    async (_, name, minutes) => {
      const { base, cache } = await opened(`late_${name}`)
      const { fake } = base
      describeNew(base)
      setDeals(base, { 1003: { [NEW]: 'Значення', [WAY]: 2, [TAGS]: [1, 3] } })
      const late = { [NEW]: 'Лід', [WAY]: '2', [SUM]: 5, [`${SUM}_currency`]: 'UAH' }
      fake.state.leads.set(LEAD, lead(LEAD, { ...late, update_time: AT }))
      fake.state.leads.set(OTHER_LEAD, lead(OTHER_LEAD, { update_time: LATER }))
      const person = { [PERSON_NEW]: 'Значення', [LEVEL]: 2 }
      fake.change('persons', 903, { custom_fields: person, update_time: AT })
      fake.change('persons', 904, { update_time: LATER })
      const organization = { [PLACE]: 'Значення', [SIZE]: 2 }
      fake.change('organizations', 803, { custom_fields: organization, update_time: AT })
      fake.change('organizations', 804, { update_time: LATER })

      const records = [
        ['deal', 1003],
        ['lead', LEAD],
        ['contact', 903],
        ['organization', 803],
      ] as const
      const all = async () => {
        const found: Record<string, unknown> = {}
        for (const [type, id] of records) found[type] = await valuesOf(base, type, id)
        return found
      }
      const times = async () => {
        const { rows } = await sql`
          select l.entity_type, coalesce(d.updated_at, c.updated_at, o.updated_at) as at
          from external_link l left join deal d on d.id::text = l.entity_id
          left join contact c on c.id::text = l.entity_id
          left join organization o on o.id::text = l.entity_id
          where l.external_id in ('1003', ${LEAD}, '903', '803') order by 1
        `.execute(base.owner)
        return rows
      }

      await pollWithin(base, cache)
      expect(await all()).toEqual({ deal: {}, lead: {}, contact: {}, organization: {} })
      expect(await waiting(base)).toEqual([
        'contact 903',
        'deal 1003',
        `lead ${LEAD}`,
        'organization 803',
      ])
      expect(await unmapped(base)).toHaveLength(8)
      const before = await times()

      fake.mark()
      const run = name === 'poll' ? runPoll : runReconcile
      expect((await run(options(base, cache, minutes))).status).toBe('done')
      expect(asked(base)).toEqual(FIELD_PATHS)
      expect(await all()).toEqual({
        deal: { 'Нове поле': 'Значення', Спосіб: 'Другий', Теги: ['А', 'В'] },
        lead: {
          'Нове поле': 'Лід',
          Спосіб: 'Другий',
          'Сума договору': { amount: 5, currency: 'UAH' },
        },
        contact: { 'Нове поле': 'Значення', Рівень: 'Другий' },
        organization: { 'Нове поле': 'Значення', Розмір: 'Велика' },
      })
      expect(await waiting(base)).toEqual([])
      expect(await unmapped(base)).toEqual([])
      expect(await times()).toEqual(before)

      await runPoll(options(base, cache, 62))
      const written = await snapshot(base)
      await runPoll(options(base, cache, 130))
      expect(await snapshot(base)).toEqual(written)
    },
  )

  it('поле в Pipedrive давно, а в проекте его ещё не было — первое значение его заводит', async () => {
    const { base, cache } = await opened('late_project')
    setDeals(base, { 1002: { [CITY_KEY]: 'Львів' } })
    expect(await fieldNames(base, 'franch')).toEqual([])
    await pollWithin(base, cache)
    expect(await valuesOf(base, 'deal', 1002, 'franch')).toEqual({})
    await runPoll(options(base, cache, 61))
    expect(await valuesOf(base, 'deal', 1002, 'franch')).toEqual({ Місто: 'Львів' })
    expect(await fieldNames(base, 'franch')).toEqual(['Місто'])
    expect(await unmapped(base)).toEqual([])
  })

  it('поле «Constructor»: код совпал с именем свойства объекта — значение не теряется', async () => {
    const { base, cache } = await opened('late_constructor')
    base.fake.extra.dealFields.push(field(NEW, 'Constructor', 'varchar'))
    setDeals(base, { 1003: { [NEW]: 'Значення' } })
    await pollWithin(base, cache)
    await runPoll(options(base, cache, 61))
    const { rows } = await sql<{ code: string }>`
      select code from field_definition where name_uk = 'Constructor'
    `.execute(base.owner)
    expect(rows).toEqual([{ code: 'constructor' }])
    expect(await valuesOf(base, 'deal', 1003)).toEqual({ Constructor: 'Значення' })
    expect(await waiting(base)).toEqual([])
  })

  it('ждёт только запись в корзине — поле не заводится', async () => {
    const { base, cache } = await opened('late_trash')
    describeNew(base)
    setDeals(base, { 1003: { [NEW]: 'Значення' } })
    await pollWithin(base, cache)
    await sql`
      update deal set deleted_at = now() where id = ${await idOf(base, 'alpi', 'deal', 1003)}::uuid
    `.execute(base.owner)
    await runPoll(options(base, cache, 61))
    expect(await fieldNames(base, 'alpi')).toEqual(['Місто', 'Спосіб', 'Теги'])
    expect(await waiting(base)).toEqual(['deal 1003'])
  })

  it('одного из вариантов всё ещё нет — это значение ждёт дальше, соседнее записано', async () => {
    const { base, cache } = await opened('late_partial')
    describeNew(base)
    setDeals(base, { 1003: { [TAGS]: [1, 3] }, 1007: { [TAGS]: [1, 9], [WAY]: 2 } })
    await pollWithin(base, cache)
    await runPoll(options(base, cache, 61))
    expect(await valuesOf(base, 'deal', 1003)).toEqual({ Теги: ['А', 'В'] })
    expect(await valuesOf(base, 'deal', 1007)).toEqual({ Спосіб: 'Другий' })
    expect(await waiting(base)).toEqual(['deal 1007'])
    expect(await unmapped(base)).toEqual([`deal_field ${TAGS} UNMAPPED_FIELD`])
  })

  it('вместе с вариантом сменился тип поля — значение нового вида в прежнее поле не пишется', async () => {
    const { base, cache } = await opened('late_retyped')
    base.fake.extra.dealFields = [
      cityField,
      field(WAY, 'Спосіб', 'enum', ['Перший']),
      field(TAGS, 'Теги', 'enum', ['А', 'Б', 'В']),
    ]
    setDeals(base, { 1003: { [TAGS]: 3 } })
    await pollWithin(base, cache)
    await runPoll(options(base, cache, 61))
    expect(await valuesOf(base, 'deal', 1003)).toEqual({})
    expect(await waiting(base)).toEqual(['deal 1003'])
  })

  it('перечитывание записи с теми же описаниями поле не прячет: оно заводится сразу', async () => {
    const { base, cache } = await opened('late_refresh')
    describeNew(base)
    setDeals(base, { 1003: { [NEW]: 'Значення' } })
    await pollWithin(base, cache)
    const refresh = (minutes: number) =>
      runRefresh(options(base, cache, minutes), { entity: 'contact', pipedriveId: 905 })
    base.fake.mark()
    expect(await refresh(61)).toBe('written')
    expect(asked(base)).toEqual(FIELD_PATHS)
    expect(await valuesOf(base, 'deal', 1003)).toEqual({ 'Нове поле': 'Значення' })
    base.fake.mark()
    expect(await refresh(62)).toBe('written')
    await runPoll(options(base, cache, 63))
    expect(asked(base)).toEqual([])
  })

  it('важность задачи: вариант появился после чтения — ставит ночная сверка', async () => {
    const { base, cache } = await opened('late_priority')
    const priority = async () => {
      const { rows } = await sql<{ priority: string | null }>`
        select priority from task where id = ${await idOf(base, 'alpi', 'task', 3001)}::uuid
      `.execute(base.owner)
      return rows[0]?.priority
    }
    const { state } = base.fake
    // Поле важности без «Високий» и «Терміново».
    state.activityFields = TASK_FIELDS.map((own) => ({ ...own, options: own.options?.slice(0, 2) }))
    await runPoll(options(base, cache, 61))
    state.activityFields = TASK_FIELDS
    base.fake.change('activities', 3001, { priority: 263, update_time: AT })
    base.fake.change('activities', 3003, { update_time: LATER })
    base.fake.mark()
    await runPoll(options(base, cache, 90))
    expect(asked(base)).toEqual([])
    expect(await priority()).toBeNull()
    await runReconcile(options(base, cache, 91))
    expect(await priority()).toBe('high')
  })
})

describe('деньги своего поля ждут валюту, которой нет в списке проекта (тикет crm-build/41)', () => {
  const money = (value: number, currency = 'PLN') => ({ value, currency })
  const sum = (amount: number, currency = 'PLN') => ({ 'Сума договору': { amount, currency } })

  /** Злотый в списке проекта ALPI; у «Франча» его нет. */
  const addZloty = (base: Base) =>
    sql`
      insert into project_currency (project_id, code, position)
      values (${projectOf(base, 'alpi')}::uuid, 'PLN', 4)
    `.execute(base.owner)

  /** Человек ставит своему полю `name` сумму (null — очищает): запись и журнал, как в сервисах CRM. */
  async function editSum(
    base: Base,
    type: 'deal' | 'contact',
    id: number,
    name: string,
    value: { amount: number; currency: string } | null,
  ) {
    const project = projectOf(base, 'alpi')
    const record = await idOf(base, 'alpi', type, id)
    const { rows } = await sql<{ code: string }>`
      select code from field_definition
      where project_id = ${project}::uuid and entity = ${type} and name_uk = ${name}
    `.execute(base.owner)
    const code = rows[0]?.code ?? ''
    const set = JSON.stringify(value === null ? {} : { [code]: value })
    await sql`
      update ${sql.table(type)} set custom = (custom - ${code}::text) || ${set}::jsonb, updated_at = now()
      where id = ${record}::uuid
    `.execute(base.owner)
    await sql`
      insert into change_log (project_id, entity_type, entity_id, field, after)
      values (${project}::uuid, ${type}, ${record}::uuid, ${`custom.${code}`},
        ${JSON.stringify(value)}::jsonb)
    `.execute(base.owner)
  }

  it('валюту добавили — ночная сверка дописывает сделке, лиду, контакту и организации, повтор ничего не меняет', async () => {
    const { base, cache } = await opened('late_currency')
    const { fake } = base
    describeNew(base)
    fake.extra.personFields.push(field(PERSON_SUM, 'Сума клієнта', 'monetary'))
    fake.extra.organizationFields.push(field(ORG_SUM, 'Сума компанії', 'monetary'))
    setDeals(base, { 1002: { [SUM]: money(20) }, 1003: { [SUM]: money(100) } })
    const late = { [SUM]: 90, [`${SUM}_currency`]: 'PLN', update_time: AT }
    fake.state.leads.set(LEAD, lead(LEAD, late))
    for (const [kind, id, own] of [
      ['persons', 903, PERSON_SUM],
      ['organizations', 803, ORG_SUM],
    ] as const) {
      fake.change(kind, id, { custom_fields: { [own]: money(id) }, update_time: AT })
      fake.change(kind, id + 1, { update_time: LATER })
    }
    await pollWithin(base, cache)
    await runPoll(options(base, cache, 61))
    await runReconcile(options(base, cache, 62))

    const all = async () => [
      await valuesOf(base, 'deal', 1003),
      await valuesOf(base, 'lead', LEAD),
      await valuesOf(base, 'contact', 903),
      await valuesOf(base, 'organization', 803),
    ]
    const times = async () => {
      const { rows } = await sql`
        select l.entity_type, coalesce(d.updated_at, c.updated_at, o.updated_at) as at
        from external_link l left join deal d on d.id::text = l.entity_id
        left join contact c on c.id::text = l.entity_id
        left join organization o on o.id::text = l.entity_id
        where l.external_id in ('1003', ${LEAD}, '903', '803') order by 1
      `.execute(base.owner)
      return rows
    }
    expect(await all()).toEqual([{}, {}, {}, {}])
    const before = await times()
    expect(before.length).toBeGreaterThanOrEqual(4)
    const waits = ['contact 903', 'deal 1002', 'deal 1003', `lead ${LEAD}`, 'organization 803']
    expect(await waiting(base)).toEqual(waits)

    await addZloty(base)
    fake.mark()
    await runReconcile(options(base, cache, 63))
    const asking = fake.paths().sort()
    const written = [
      sum(100),
      sum(90),
      { 'Сума клієнта': { amount: 903, currency: 'PLN' } },
      { 'Сума компанії': { amount: 803, currency: 'PLN' } },
    ]
    expect(await all()).toEqual(written)
    expect(await times()).toEqual(before)
    // «Франч» злотого не добавлял: его сделка ждёт дальше, и проблема открыта только у него.
    expect(await valuesOf(base, 'deal', 1002, 'franch')).toEqual({})
    expect(await waiting(base)).toEqual(['deal 1002'])
    expect(await unmapped(base)).toEqual([`deal_field ${SUM} UNMAPPED_FIELD`])

    fake.mark()
    await runReconcile(options(base, cache, 64))
    // Дописывание не стоило ни одного запроса к Pipedrive: сверка без него спрашивает то же самое.
    expect(fake.paths().sort()).toEqual(asking)
    expect(await all()).toEqual(written)
    expect(await times()).toEqual(before)
  })

  it('правка и очистка человеком остаются, старая версия Pipedrive новую не побеждает', async () => {
    const { base, cache } = await opened('late_currency_edited')
    const { fake } = base
    describeNew(base)
    fake.extra.personFields.push(field(PERSON_SUM, 'Сума клієнта', 'monetary'))
    const waits = { [SUM]: money(100) }
    setDeals(base, { 1003: waits, 1007: waits, 1009: waits, 1013: waits })
    const person = { custom_fields: { [PERSON_SUM]: money(50) }, update_time: AT }
    fake.change('persons', 903, person)
    fake.change('persons', 904, { update_time: LATER })
    await pollWithin(base, cache)
    const newer = { custom_fields: { [SUM]: money(7, 'EUR') }, update_time: '2026-12-14T09:40:00Z' }
    fake.change('deals', 1013, newer)
    await runPoll(options(base, cache, 61))

    await editSum(base, 'deal', 1007, 'Сума договору', { amount: 5, currency: 'EUR' })
    for (const value of [{ amount: 5, currency: 'EUR' }, null]) {
      await editSum(base, 'deal', 1009, 'Сума договору', value)
      await editSum(base, 'contact', 903, 'Сума клієнта', value)
    }
    await addZloty(base)
    // Отставший список: 1013 — снова прежней версией.
    fake.change('deals', 1013, { custom_fields: waits, update_time: AT })
    for (const minutes of [62, 63]) {
      await runReconcile(options(base, cache, minutes))
      expect(await valuesOf(base, 'deal', 1003)).toEqual(sum(100))
      expect(await valuesOf(base, 'deal', 1007)).toEqual(sum(5, 'EUR'))
      expect(await valuesOf(base, 'deal', 1009)).toEqual({})
      expect(await valuesOf(base, 'deal', 1013)).toEqual(sum(7, 'EUR'))
      expect(await valuesOf(base, 'contact', 903)).toEqual({})
    }
    expect(await waiting(base)).toEqual([])
    expect(await unmapped(base)).toEqual([])
  })

  it('список валют прежний — записи не просматриваются; валюту удалили и добавили снова — просматриваются', async () => {
    const { base, cache } = await opened('late_currency_once')
    describeNew(base)
    setDeals(base, { 1003: { [SUM]: money(100) } })
    await pollWithin(base, cache)
    await runPoll(options(base, cache, 61))
    await addZloty(base)
    await runReconcile(options(base, cache, 62))
    expect(await valuesOf(base, 'deal', 1003)).toEqual(sum(100))

    // Значение снова ждёт, а список валют тот же, что в прошлую сверку.
    const deal = await idOf(base, 'alpi', 'deal', 1003)
    await sql`update deal set custom = '{}' where id = ${deal}::uuid`.execute(base.owner)
    const data = JSON.stringify({ custom_fields: { [SUM]: money(100) } })
    await sql`
      insert into pipedrive_unmapped (project_id, entity_type, entity_id, data)
      values (${projectOf(base, 'alpi')}::uuid, 'deal', '1003', ${data}::jsonb)
      on conflict (project_id, entity_type, entity_id) do update set data = excluded.data
    `.execute(base.owner)
    await sql`
      update pipedrive_issue set resolved_at = null where pipedrive_id = ${SUM}
    `.execute(base.owner)
    await runReconcile(options(base, cache, 63))
    expect(await valuesOf(base, 'deal', 1003)).toEqual({})

    await sql`
      update project_currency set created_at = now() where code = 'PLN'
    `.execute(base.owner)
    await runReconcile(options(base, cache, 64))
    expect(await valuesOf(base, 'deal', 1003)).toEqual(sum(100))
    expect(await unmapped(base)).toEqual([])
  })

  it('поле в Pipedrive больше не денежное — прежняя сумма в него не пишется', async () => {
    const { base, cache } = await opened('late_currency_retyped')
    describeNew(base)
    setDeals(base, { 1003: { [SUM]: money(100) } })
    await pollWithin(base, cache)
    await runPoll(options(base, cache, 61))
    await addZloty(base)
    base.fake.extra.dealFields = [cityField, field(SUM, 'Сума договору', 'double')]
    await runReconcile(options(base, cache, 62))
    expect(await valuesOf(base, 'deal', 1003)).toEqual({})
    expect(await waiting(base)).toEqual(['deal 1003'])

    // Тип вернули — сумма дописывается, хотя список валют тот же.
    describeNew(base)
    await runReconcile(options(base, cache, 63))
    expect(await valuesOf(base, 'deal', 1003)).toEqual(sum(100))
    expect(await waiting(base)).toEqual([])
  })

  it('запись слита в CRM — сумма ждёт на виду и проблема открыта; слияние отменили — дописывается', async () => {
    const { base, cache } = await opened('late_currency_merged')
    const { fake } = base
    describeNew(base)
    fake.extra.personFields.push(field(PERSON_SUM, 'Сума клієнта', 'monetary'))
    setDeals(base, { 1003: { [SUM]: money(100) }, 1007: { [SUM]: money(70) } })
    fake.change('persons', 903, { custom_fields: { [PERSON_SUM]: money(50) }, update_time: AT })
    fake.change('persons', 904, { update_time: LATER })
    await pollWithin(base, cache)
    await runPoll(options(base, cache, 61))

    const merged = [
      ['deal', await idOf(base, 'alpi', 'deal', 1003)],
      ['contact', await idOf(base, 'alpi', 'contact', 903)],
    ] as const
    for (const [type, id] of merged) {
      const { rows } = await sql<{ id: string }>`
        select o.id from ${sql.table(type)} o join ${sql.table(type)} t on t.project_id = o.project_id
        where t.id = ${id}::uuid and o.id <> t.id and o.deleted_at is null order by o.id limit 1
      `.execute(base.owner)
      const survivor = rows[0]?.id ?? ''
      await sql`
        update ${sql.table(type)} set merged_into_id = ${survivor}::uuid, merged_at = now()
        where id = ${id}::uuid
      `.execute(base.owner)
      await sql`
        insert into merge_record (project_id, entity_type, survivor_id, merged_id, merged_by, undo_until)
        select ${projectOf(base, 'alpi')}::uuid, ${type}, ${survivor}::uuid, ${id}::uuid, u.id,
          now() + interval '1 day'
        from "user" u limit 1
      `.execute(base.owner)
    }
    await addZloty(base)
    for (const minutes of [62, 63]) {
      await runReconcile(options(base, cache, minutes))
      expect(await valuesOf(base, 'deal', 1003)).toEqual({})
      expect(await valuesOf(base, 'deal', 1007)).toEqual(sum(70))
      expect(await valuesOf(base, 'contact', 903)).toEqual({})
      expect(await waiting(base)).toEqual(['contact 903', 'deal 1003'])
      expect((await unmapped(base)).sort()).toEqual([
        `deal_field ${SUM} UNMAPPED_FIELD`,
        `person_field ${PERSON_SUM} UNMAPPED_FIELD`,
      ])
    }

    for (const [type, id] of merged) {
      await sql`
        update ${sql.table(type)} set merged_into_id = null, merged_at = null where id = ${id}::uuid
      `.execute(base.owner)
    }
    await sql`update merge_record set undone_at = now(), undone_by = merged_by`.execute(base.owner)
    await runReconcile(options(base, cache, 64))
    expect(await valuesOf(base, 'deal', 1003)).toEqual(sum(100))
    expect(await valuesOf(base, 'contact', 903)).toEqual({
      'Сума клієнта': { amount: 50, currency: 'PLN' },
    })
    expect(await waiting(base)).toEqual([])
    expect(await unmapped(base)).toEqual([])
  })

  it('сбой в одном проекте остальных не держит: он в журнале, следующая сверка повторяет', async () => {
    const { base, cache } = await opened('late_currency_failed')
    describeNew(base)
    setDeals(base, { 1002: { [SUM]: money(20) }, 1003: { [SUM]: money(100) } })
    await pollWithin(base, cache)
    await runPoll(options(base, cache, 61))
    await sql`
      insert into project_currency (project_id, code, position) select id, 'PLN', 4 from project
      where code in ('alpi', 'franch')
    `.execute(base.owner)
    const log: string[] = []
    const reconcile = (minutes: number) =>
      runReconcile({ ...options(base, cache, minutes), log: (line) => log.push(line) })
    const failures = () => log.filter((line) => line.includes('деньги своих полей'))

    // Каждый проект — по очереди: порядок проектов — по id, и сбой первого не должен скрыть второго.
    await sql`
      create function refuse_fill() returns trigger language plpgsql as $$
      begin raise exception 'відмова'; end $$
    `.execute(base.owner)
    for (const code of ['alpi', 'franch']) {
      const [broken, other] = code === 'alpi' ? [1003, 1002] : [1002, 1003]
      await sql`
        create trigger refuse_fill before update on pipedrive_unmapped for each row
        when (old.entity_id = ${sql.lit(String(broken))}) execute function refuse_fill()
      `.execute(base.owner)
      log.length = 0
      expect((await reconcile(code === 'alpi' ? 62 : 64)).status).toBe('done')
      expect(failures()).toHaveLength(1)
      expect(failures()[0]).toContain(projectOf(base, code))
      expect(await valuesOf(base, 'deal', broken, code)).toEqual({})
      const others = code === 'alpi' ? 'franch' : 'alpi'
      expect(await valuesOf(base, 'deal', other, others)).toEqual(sum(other === 1002 ? 20 : 100))
      await sql`drop trigger refuse_fill on pipedrive_unmapped`.execute(base.owner)

      log.length = 0
      await reconcile(code === 'alpi' ? 63 : 65)
      expect(failures()).toEqual([])
      expect(await valuesOf(base, 'deal', broken, code)).toEqual(sum(broken === 1002 ? 20 : 100))
      expect(await waiting(base)).toEqual([])
      if (code === 'franch') break

      // Обе суммы снова ждут, а валюту добавили заново.
      for (const [project, id, amount] of [
        ['franch', 1002, 20],
        ['alpi', 1003, 100],
      ] as const) {
        const deal = await idOf(base, project, 'deal', id)
        await sql`update deal set custom = '{}' where id = ${deal}::uuid`.execute(base.owner)
        const data = JSON.stringify({ custom_fields: { [SUM]: money(amount) } })
        await sql`
          insert into pipedrive_unmapped (project_id, entity_type, entity_id, data)
          values (${projectOf(base, project)}::uuid, 'deal', ${String(id)}, ${data}::jsonb)
          on conflict (project_id, entity_type, entity_id) do update set data = excluded.data
        `.execute(base.owner)
      }
      await sql`
        update pipedrive_issue set resolved_at = null where pipedrive_id = ${SUM}
      `.execute(base.owner)
      await sql`
        update project_currency set created_at = now() where code = 'PLN'
      `.execute(base.owner)
    }
  })
})

describe('чего дописывание не трогает', () => {
  it('поле, которое CRM не переносит, описаний лишний раз не читает, повтор ничего не пишет', async () => {
    const { base, cache } = await opened('late_unsupported')
    base.fake.extra.dealFields.push(field(SLOT, 'Проміжок', 'timerange'))
    setDeals(base, { 1003: { [SLOT]: { value: '10:00', until: '11:00' } } })
    await pollWithin(base, cache)
    const reads: number[] = []
    let before: unknown = null
    for (const minutes of [35, 55, 61, 66, 119, 122, 130]) {
      base.fake.mark()
      await runPoll(options(base, cache, minutes))
      reads.push(asked(base).length)
      if (minutes === 61) before = await snapshot(base)
    }
    // Два чтения четырёх списков за два часа — как без этого поля.
    expect(reads).toEqual([0, 0, 4, 0, 0, 4, 0])
    expect(await snapshot(base)).toEqual(before)
    expect(await waiting(base)).toEqual(['deal 1003'])
    expect(await unmapped(base)).toEqual([`deal_field ${SLOT} UNMAPPED_FIELD`])
  })

  /** Человек ставит полю сделки значение (null — очищает): запись и журнал, как в сервисе сделок. */
  const edit = async (base: Base, id: number, name: string, value: string | null) =>
    sql`
      with f as (
        select d.id, d.code, coalesce(
          (select o.id::text from field_option o where o.field_id = d.id and o.name_uk = ${value}),
          ${value}::text
        ) as value
        from field_definition d join project p on p.id = d.project_id
        where p.code = 'alpi' and d.entity = 'deal' and d.name_uk = ${name}
      ), edited as (
        update deal set custom = (custom - f.code) || case when f.value is null then '{}'::jsonb
          else jsonb_build_object(f.code, f.value) end
        from f where deal.id = ${await idOf(base, 'alpi', 'deal', id)}::uuid
        returning deal.id, deal.project_id, f.code, f.value
      )
      insert into change_log (project_id, entity_type, entity_id, field, after)
      select project_id, 'deal', id, 'custom.' || code, to_jsonb(value) from edited
    `.execute(base.owner)

  it('более поздняя правка человека: поставил другое значение или очистил — так и остаётся', async () => {
    const { base, cache } = await opened('late_edited')
    describeNew(base)
    const second = { [WAY]: 2 }
    // Другие разделы служебной строки сделки пишутся и после правки: её они не отменяют.
    const later = [1005, 1011, 1013, 1015]
    const numbers = [1003, 1007, 1009, ...later]
    setDeals(base, Object.fromEntries(numbers.map((id) => [id, second])))
    await pollWithin(base, cache)
    const products = (id: number, lines: Record<string, unknown>) =>
      withSyncProject(base.app, projectOf(base, 'alpi'), (trx) =>
        writeUnmappedSection(trx, 'deal', String(id), DEAL_PRODUCTS_KEY, lines),
      )
    const line = { '7005': { tax: 1 } }
    for (const id of later) await products(id, line)
    await edit(base, 1003, 'Спосіб', 'Перший')
    for (const id of later) {
      await edit(base, id, 'Спосіб', 'Перший')
      await edit(base, id, 'Спосіб', null)
    }
    // Товары прежние, изменились, их больше нет; файл больше предела.
    await products(1005, line)
    await products(1011, { '7005': { tax: 2 } })
    await products(1013, {})
    addFile(base, FILE, { deal_id: 1015, file_size: 10 ** 9 })
    const storage = localDiskStorage(mkdtempSync(join(tmpdir(), 'pipedrive-late-')))
    expect((await files({ ...base, storage })).files).toMatchObject({ link: 1 })
    // Правка другого поля дописыванию не мешает.
    await edit(base, 1007, 'Місто', 'Київ')
    // Значение без строки журнала — тоже не чужое.
    await edit(base, 1009, 'Спосіб', 'Перший')
    await sql`
      delete from change_log where entity_id = ${await idOf(base, 'alpi', 'deal', 1009)}::uuid
    `.execute(base.owner)

    await runPoll(options(base, cache, 61))
    expect(await valuesOf(base, 'deal', 1003)).toEqual({ Спосіб: 'Перший' })
    for (const id of later) expect(await valuesOf(base, 'deal', id), String(id)).toEqual({})
    expect(await valuesOf(base, 'deal', 1007)).toEqual({ Місто: 'Київ', Спосіб: 'Другий' })
    expect(await valuesOf(base, 'deal', 1009)).toEqual({ Спосіб: 'Перший' })
    // Отменённое правкой больше не ждёт, проблема закрыта.
    expect(await waiting(base)).toEqual([])
    expect(await unmapped(base)).toEqual([])
  })

  it('номер слит в другую запись — его значение победителю не достаётся', async () => {
    const { base, cache } = await opened('late_merged')
    describeNew(base)
    setDeals(base, { 1003: { [NEW]: 'Проигравшей' }, 1007: { [NEW]: 'Своє' } })
    await pollWithin(base, cache)
    await sql`
      update external_link set entity_id = ${await idOf(base, 'alpi', 'deal', 1009)},
        created_at = now()
      where entity_type = 'deal' and external_id = '1003'
    `.execute(base.owner)
    await runPoll(options(base, cache, 61))
    expect(await valuesOf(base, 'deal', 1009)).toEqual({})
    expect(await valuesOf(base, 'deal', 1007)).toEqual({ 'Нове поле': 'Своє' })
    expect(await waiting(base)).toEqual([])
  })
})
