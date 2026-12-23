import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDb, type Database, migrateToLatest } from '@alpi/db'
import { startTestDatabase, type TestDatabase } from '@alpi/db/testing'
import { type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createPipedriveClient } from '../pipedrive-filters/client.ts'
import { runLoad } from './load.ts'
import { deal, LOAD_TOKEN, person } from './load-fake.ts'
import { runPoll } from './poll.ts'
import { runReconcile } from './reconcile.ts'
import { setRoute } from './routes.ts'
import { acceptancePipedrive } from './testing/acceptance-data.ts'
import { dbContent } from './testing/db-content.ts'
import type { FakePipedrive } from './testing/fake-pipedrive.ts'

// Ускорение загрузки не меняет того, что она пишет (тикет crm-pipedrive-sync/31). Одна и та же
// поддельная выгрузка грузится в две базы: «ровная» — прежним путём (индекс external_link до
// 0065, каждая сущность без остановки), «рваная» — новым (обрыв посреди каждой сущности и
// продолжение с сохранённого места). После каждого шага содержимое всех таблиц обеих баз
// сравнивается целиком (testing/db-content.ts). Тесты идут по порядку и продолжают состояние баз.

const NOW = new Date('2026-12-14T09:00:00Z')
const STEP = 10
const T3 = '2025-05-03T10:45:00Z'
const T4 = '2026-01-10T10:00:00Z'

/** Код PostgreSQL «недопустимый символ»: нулевой байт в тексте — ошибка одной записи. */
const BAD_TEXT = 'зламаний\u0000текст'

interface Base {
  owner: Kysely<Database>
  app: Kysely<Database>
  archive: string
  projects: { code: string; id: string }[]
  fake: FakePipedrive
  fetch: typeof globalThis.fetch
}

type Raw = Record<string, unknown>

/** Выгрузка: к данным приёмки — ошибки записей, дубли id, пропавшие связи, корзина, архив. */
function dataset(): FakePipedrive {
  const fake = acceptancePipedrive()
  const { state } = fake
  const closed = { status: 'lost', lost_reason: 'Дорого', lost_time: T3, close_time: T3 }
  const open = { status: 'open', lost_reason: null, lost_time: null, close_time: null }
  for (const [n, extra] of [
    // Воронка без маршрута, ответственного нет, персоны нет, без персоны, валюта не из CRM.
    [60, { ...closed, pipeline_id: 9, stage_id: 91 }],
    [61, { ...closed, owner_id: 699 }],
    [62, { ...closed, person_id: 999 }],
    [63, { ...closed, person_id: null }],
    [64, { ...closed, currency: 'PLN' }],
    // Удалённая, архивная, с нулевым байтом (22021), без времени версии (FORMAT).
    [65, { ...closed, is_deleted: true }],
    [66, { ...closed, is_archived: true, archive_time: T3 }],
    [67, { ...closed, title: BAD_TEXT }],
    [68, { ...closed, add_time: null, update_time: null }],
    [69, { ...open, person_id: 931, org_id: 802 }],
    [70, { ...open, person_id: 933, org_id: 803 }],
  ] as [number, Raw][]) {
    state.deals.set(1000 + n, deal(n, extra))
  }
  for (const [id, extra] of [
    [931, { org_id: 802 }],
    [933, { org_id: 899 }],
    [934, { first_name: BAD_TEXT }],
    [935, { is_deleted: true }],
    [936, { add_time: null, update_time: null }],
    [937, { phones: [{ value: 'не номер', primary: true }] }],
  ] as [number, Raw][]) {
    state.persons.set(id, person(id, extra) as Raw)
  }
  const line = [...state.dealProducts.values()][0] ?? {}
  for (const n of [31, 32]) {
    state.deals.set(1000 + n, { ...state.deals.get(1000 + n), products_count: 1 })
    state.dealProducts.set(7000 + n, { ...line, id: 7000 + n, deal_id: 1000 + n })
  }
  const task = [...state.activities.values()][0] ?? {}
  for (const [id, extra] of [
    [3101, { deal_id: 9999 }],
    [3102, { subject: BAD_TEXT }],
    [3103, { add_time: null, update_time: null }],
    [3104, { is_deleted: true }],
    [3105, { deal_id: null, person_id: 903, org_id: 801 }],
    [3106, { type: 'unknown_type' }],
    [3107, { deal_id: 1066 }],
  ] as [number, Raw][]) {
    state.activities.set(id, { ...task, id, ...extra })
  }
  const note = [...state.notes.values()][1] ?? {}
  for (const [id, extra] of [
    [4201, { deal_id: 9999 }],
    [4202, { deal_id: null, org_id: 801 }],
    [4203, { add_time: null, update_time: null }],
    [4204, { active_flag: false }],
    [4205, { user_id: 699 }],
    [4206, { deal_id: 1066 }],
  ] as [number, Raw][]) {
    state.notes.set(id, { ...note, id, ...extra })
  }
  return fake
}

/** Списки с дублями id: первая персона, сделка и задача приходят ещё раз в конце списка. */
function withDuplicates(fake: FakePipedrive): typeof globalThis.fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const response = await fake.fetch(input, init)
    const url = new URL(input instanceof Request ? input.url : String(input))
    if (!/^\/api\/v2\/(persons|deals|activities)$/.test(url.pathname)) return response
    const body = (await response.json()) as { data: unknown[] }
    return new Response(JSON.stringify({ ...body, data: [...body.data, ...body.data.slice(0, 1)] }))
  }) as typeof globalThis.fetch
}

let testDb: TestDatabase
let even: Base
let torn: Base
/** Начало теста: времена не раньше него — «сейчас» (testing/db-content.ts). */
let startedAt: Date

async function openBase(database: string): Promise<Base> {
  const url = new URL(testDb.connectionString)
  url.pathname = `/${database}`
  const owner = createDb(url.href)
  await migrateToLatest(owner)
  const password = randomBytes(16).toString('hex')
  const role = `resume_${database}`
  await sql`create role ${sql.id(role)} login password ${sql.lit(password)} in role alpi_app`.execute(
    owner,
  )
  url.username = role
  url.password = password
  const projects = await owner
    .insertInto('project')
    .values([
      { code: 'alpi', name: 'ALPI' },
      { code: 'franch', name: 'Франч' },
    ])
    .returning(['id', 'code'])
    .execute()
  const app = createDb(url.href)
  await setRoute(app, { pipedrivePipelineId: 1, projectCode: 'alpi' })
  await setRoute(app, { pipedrivePipelineId: 2, projectCode: 'franch' })
  const fake = dataset()
  return {
    owner,
    app,
    archive: mkdtempSync(join(tmpdir(), 'pipedrive-resume-')),
    projects,
    fake,
    fetch: withDuplicates(fake),
  }
}

beforeAll(async () => {
  startedAt = new Date()
  testDb = await startTestDatabase()
  const root = createDb(testDb.connectionString)
  try {
    await sql`create database even`.execute(root)
    await sql`create database torn`.execute(root)
  } finally {
    await root.destroy()
  }
  even = await openBase('even')
  torn = await openBase('torn')
  // Индекс, с которым загрузка работала до миграции 0065.
  await sql`drop index external_link_record_idx`.execute(even.owner)
  await sql`
    create index external_link_entity_idx
      on external_link (project_id, entity_type, source, entity_id)
  `.execute(even.owner)
})

afterAll(async () => {
  for (const base of [even, torn]) {
    await base?.app.destroy()
    await base?.owner.destroy()
  }
  await testDb?.stop()
})

const client = (base: Base) =>
  createPipedriveClient({
    token: LOAD_TOKEN,
    fetch: base.fetch,
    sleep: async () => {},
    now: () => NOW.getTime(),
  })

async function load(base: Base) {
  const logs: string[] = []
  const run = runLoad({
    db: base.app,
    serviceDb: base.owner,
    client: client(base),
    archiveRoot: base.archive,
    projects: base.projects,
    dryRun: false,
    secret: LOAD_TOKEN,
    now: () => NOW,
    log: (message) => logs.push(message),
    placeStep: STEP,
  })
  return {
    logs,
    result: await run.catch((error: unknown) => {
      if (!(error instanceof Error) || !error.message.includes('обрыв теста')) throw error
      return null
    }),
  }
}

/** Загрузка обрывается на первой записи ссылки `entityType` с номером `externalId`. */
async function stopAt(base: Base, entityType: string, externalId: number) {
  await sql`
    create or replace function test_stop() returns trigger language plpgsql as $$
    begin
      if new.entity_type = ${sql.lit(entityType)} and new.external_id = ${sql.lit(String(externalId))} then
        raise exception 'обрыв теста';
      end if;
      return new;
    end $$
  `.execute(base.owner)
  await sql`
    create or replace trigger test_stop before insert on external_link
      for each row execute function test_stop()
  `.execute(base.owner)
}

const goOn = (base: Base) => sql`drop trigger test_stop on external_link`.execute(base.owner)

/** Строки «продолжение с места» — без строки о продолжении самой загрузки. */
const continued = (logs: string[]) => logs.filter((m) => /^Продолжение (?!загрузки)/.test(m))

/** Место, сохранённое оборванной загрузкой. */
async function savedPlace(base: Base) {
  const row = await base.owner
    .selectFrom('pipedrive_cursor')
    .select('backfill_state')
    .where('entity', '=', 'load')
    .executeTakeFirstOrThrow()
  return (row.backfill_state as { place?: { entity: string; done: number; total: number } }).place
}

/** Содержимое обеих баз совпало во всех таблицах; возвращает его. */
async function expectSame() {
  const expected = await dbContent(even.owner, startedAt)
  const actual = await dbContent(torn.owner, startedAt)
  expect(Object.keys(actual)).toEqual(Object.keys(expected))
  for (const [table, rows] of Object.entries(expected)) {
    expect(actual[table], table).toEqual(rows)
  }
  return actual
}

/** Итог сущности: сколько исходов и какие записи не записались. */
function summary(loaded: Awaited<ReturnType<typeof load>>, entity: string) {
  const found = loaded.result?.entities.find((e) => e.name === entity)
  if (!found) throw new Error(`нет итога ${entity}`)
  const { outcomes, failed } = found.result
  return { total: Object.values(outcomes).reduce((sum, n) => sum + n, 0), failed }
}

async function openIssues(base: Base, entity: string) {
  const rows = await base.owner
    .selectFrom('pipedrive_issue')
    .select(['pipedrive_id', 'code'])
    .where('entity', '=', entity)
    .where('resolved_at', 'is', null)
    .orderBy('pipedrive_id')
    .orderBy('code')
    .execute()
  return rows.map((r) => `${r.pipedrive_id} ${r.code}`)
}

async function isLinked(base: Base, entityType: string, id: number): Promise<boolean> {
  const rows = await base.owner
    .selectFrom('external_link')
    .select('id')
    .where('entity_type', '=', entityType)
    .where('external_id', '=', String(id))
    .execute()
  return rows.length > 0
}

/** Одно и то же изменение в Pipedrive и CRM обеих баз. */
async function inBoth(change: (base: Base) => Promise<void> | void) {
  for (const base of [even, torn]) await change(base)
}

const syncOptions = (base: Base) => ({
  db: base.app,
  client: client(base),
  now: () => NOW,
  log: () => {},
})

describe('загрузка с обрывами пишет то же, что ровная', () => {
  it('обрыв посреди каждой сущности: продолжение с последнего сохранённого места, содержимое базы то же', async () => {
    const whole = await load(even)
    expect(whole.result).not.toBeNull()

    // Сущность, ссылка, на которой обрыв, и сколько записей к этому времени отмечено пройденными.
    const stops: [string, number, number][] = [
      ['contact', 925, 20],
      ['deal', 1036, 30],
      ['deal_product', 7032, 30],
      ['task', 3018, 10],
      ['note', 4013, 10],
    ]
    let expected: string[] = []
    for (const [entity, id, done] of stops) {
      await stopAt(torn, entity, id)
      const broken = await load(torn)
      await goOn(torn)
      expect(broken.result, entity).toBeNull()
      expect(continued(broken.logs)).toEqual(expected)
      const place = await savedPlace(torn)
      expect(place).toMatchObject({ entity, done })
      expected = [`Продолжение ${entity}: пройдено записей ${done} из ${place?.total}`]
    }
    const last = await load(torn)
    expect(continued(last.logs)).toEqual(expected)
    // Итог продолженной сущности — за весь список, вместе с ошибками пройденных записей.
    expect(summary(last, 'note')).toEqual(summary(whole, 'note'))
    await expectSame()
  })

  it('ошибка одной записи не роняет соседние и даёт ту же проблему с тем же кодом', async () => {
    // Повтор той же выгрузки целиком: в итоге — все ошибки записей, у обеих баз одни и те же.
    const [whole, resumed] = [await load(even), await load(torn)]
    for (const entity of ['contact', 'deal', 'task', 'note']) {
      expect(summary(resumed, entity)).toEqual(summary(whole, entity))
    }
    expect(summary(resumed, 'contact').failed).toEqual([
      { id: 934, code: '22021' },
      { id: 936, code: 'FORMAT' },
    ])
    expect(summary(resumed, 'deal').failed).toEqual([
      { id: 1067, code: '22021' },
      { id: 1068, code: 'FORMAT' },
    ])
    expect(summary(resumed, 'task').failed).toEqual([
      { id: 3102, code: '22021' },
      { id: 3103, code: 'FORMAT' },
    ])
    expect(await isLinked(torn, 'contact', 934)).toBe(false)
    for (const [entity, ids] of [
      ['contact', [933, 937]],
      ['deal', [1066, 1069]],
      ['task', [3105]],
    ] as [string, number[]][]) {
      for (const id of ids) expect(await isLinked(torn, entity, id), `${entity} ${id}`).toBe(true)
    }
    expect(await openIssues(torn, 'deal')).toEqual(await openIssues(even, 'deal'))
    expect(await openIssues(torn, 'deal')).toEqual(
      expect.arrayContaining([
        '1060 NO_ROUTE',
        '1062 PENDING_LINK',
        '1064 UNKNOWN_CURRENCY',
      ]),
    )
    expect(await openIssues(torn, 'user')).toContain('699 UNKNOWN_USER')
  })

  it('повтор загрузки — ни одной новой строки, содержимое не меняется', async () => {
    const before = await expectSame()
    expect((await load(torn)).result).not.toBeNull()
    expect(await dbContent(torn.owner, startedAt)).toEqual(before)
  })

  it('изменения, корзина, отказ триггера: вторая загрузка с обрывом пишет то же', async () => {
    await inBoth(async ({ fake, owner }) => {
      fake.change('persons', 903, { first_name: 'Змінена', update_time: T4 })
      fake.change('deals', 1005, { title: 'Змінена', update_time: T4 })
      fake.change('deals', 1012, { is_deleted: true, update_time: T4 })
      fake.change('activities', 3004, { is_deleted: true, update_time: T4 })
      fake.state.persons.set(950, person(950) as Raw)
      fake.state.deals.set(1071, deal(71, { person_id: 950, status: 'won', won_time: T3 }))
      // Причина проигрыша в архиве CRM: проигранная сделка с ней не пишется (DL002).
      await owner.updateTable('lost_reason').set({ archived_at: NOW }).execute()
      const lost = { status: 'lost', lost_reason: 'Дорого', won_time: null, lost_time: T4 }
      fake.change('deals', 1035, { ...lost, close_time: T4, update_time: T4 })
    })
    const whole = await load(even)
    await stopAt(torn, 'deal', 1071)
    expect((await load(torn)).result).toBeNull()
    await goOn(torn)
    expect(await savedPlace(torn)).toMatchObject({ entity: 'deal', done: 60 })
    const resumed = await load(torn)
    expect(continued(resumed.logs)).toHaveLength(1)
    // Отказ — среди записей, пройденных до обрыва: в итог он попал из сохранённого места.
    expect(summary(resumed, 'deal')).toEqual(summary(whole, 'deal'))
    expect(summary(resumed, 'deal').failed).toContainEqual({ id: 1035, code: 'DL002' })
    expect(await openIssues(torn, 'deal')).toContain('1035 LOST_REASON_ARCHIVED')
    await expectSame()
  })

  it('опрос и ночная сверка после загрузки: изменения, объединения и удаления — то же', async () => {
    await inBoth(async (base) => {
      const { fake } = base
      fake.change('deals', 1006, { title: 'Після завантаження', update_time: T4 })
      fake.merge('persons', 905, 906)
      fake.merge('deals', 1009, 1011)
      fake.merge('organizations', 804, 805)
      fake.remove('deals', 1007)
      fake.remove('activities', 3010)
      expect((await runPoll(syncOptions(base))).status).toBe('done')
      expect((await runReconcile(syncOptions(base))).status).toBe('done')
    })
    const content = await expectSame()
    // Объединение дошло: у копии победителя — обе ссылки.
    expect(content.external_link?.some((row) => row.includes('<contact:905, contact:906>'))).toBe(
      true,
    )
  })

  it('маршрут завели между обрывом и повтором — сущность пишется с начала списка', async () => {
    torn.fake.state.deals.set(1073, deal(73, { person_id: 950, status: 'won', won_time: T3 }))
    await stopAt(torn, 'deal', 1073)
    expect((await load(torn)).result).toBeNull()
    await goOn(torn)
    expect(await savedPlace(torn)).toMatchObject({ entity: 'deal' })
    expect(await openIssues(torn, 'deal')).toContain('1060 NO_ROUTE')
    await setRoute(torn.app, { pipedrivePipelineId: 9, projectCode: 'alpi' })
    const resumed = await load(torn)
    expect(resumed.result).not.toBeNull()
    expect(continued(resumed.logs)).toEqual([])
    expect(await openIssues(torn, 'deal')).not.toContain('1060 NO_ROUTE')
  })

  it('список выгружен заново другой длины — сохранённое место к нему не относится', async () => {
    torn.fake.state.deals.set(1074, deal(74, { person_id: 950, status: 'won', won_time: T3 }))
    await stopAt(torn, 'deal', 1074)
    expect((await load(torn)).result).toBeNull()
    await goOn(torn)
    const row = await torn.owner
      .selectFrom('pipedrive_cursor')
      .select('backfill_state')
      .where('entity', '=', 'load')
      .executeTakeFirstOrThrow()
    const { run } = row.backfill_state as { run: string }
    rmSync(join(torn.archive, run, 'deals.jsonl'))
    // Новая сделка — первой в списке: с прежнего места она осталась бы незаписанной.
    const deals = [...torn.fake.state.deals]
    torn.fake.state.deals.clear()
    torn.fake.state.deals.set(1075, deal(75, { person_id: 950, status: 'won', won_time: T3 }))
    for (const [id, raw] of deals) torn.fake.state.deals.set(id, raw)
    const resumed = await load(torn)
    expect(continued(resumed.logs)).toEqual([])
    expect(await isLinked(torn, 'deal', 1075)).toBe(true)
  })
})
