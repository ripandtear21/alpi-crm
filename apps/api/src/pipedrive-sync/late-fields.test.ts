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

  it('деньги в валюте, которой нет в списке: валюту добавили — лиду их дописывает ночная сверка, сделке — новая правка в Pipedrive или загрузка (тикет crm-build/40)', async () => {
    const { base, cache } = await opened('late_currency')
    describeNew(base)
    const money = (amount: number) => ({ [SUM]: { value: amount, currency: 'PLN' } })
    setDeals(base, { 1003: money(100), 1007: money(200) })
    const { leads } = base.fake.state
    leads.set(LEAD, lead(LEAD, { [SUM]: 90, [`${SUM}_currency`]: 'PLN', update_time: AT }))
    await pollWithin(base, cache)
    await runPoll(options(base, cache, 61))
    const amounts = async () => [
      await valuesOf(base, 'deal', 1003),
      await valuesOf(base, 'deal', 1007),
      await valuesOf(base, 'lead', LEAD),
    ]
    const written = (amount: number) => ({ 'Сума договору': { amount, currency: 'PLN' } })
    const issue = [`deal_field ${SUM} UNMAPPED_FIELD`]
    expect(await fieldNames(base, 'alpi')).toContain('Сума договору')
    expect(await amounts()).toEqual([{}, {}, {}])
    expect(await unmapped(base)).toEqual(issue)

    await sql`
      insert into project_currency (project_id, code, position)
      values (${projectOf(base, 'alpi')}::uuid, 'PLN', 4)
    `.execute(base.owner)
    await runReconcile(options(base, cache, 62))
    // Проблема записана на поле, а не на сделку: та же версия сделки ночью не перечитывается.
    expect(await amounts()).toEqual([{}, {}, written(90)])
    expect(await unmapped(base)).toEqual(issue)

    base.fake.change('deals', 1003, { update_time: '2026-12-14T11:00:00Z' })
    await runPoll(options(base, cache, 130))
    expect(await amounts()).toEqual([written(100), {}, written(90)])

    expect(await load(base)).not.toBeNull()
    expect(await amounts()).toEqual([written(100), written(200), written(90)])
    expect(await waiting(base)).toEqual([])
    expect(await unmapped(base)).toEqual([])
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
