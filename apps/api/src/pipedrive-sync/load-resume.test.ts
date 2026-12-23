import { randomBytes } from 'node:crypto'
import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDb, type Database, migrateToLatest } from '@alpi/db'
import { startTestDatabase, type TestDatabase } from '@alpi/db/testing'
import { type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { runPipedriveSyncCli } from '../cli/pipedrive-sync.ts'
import { createPipedriveClient } from '../pipedrive-filters/client.ts'
import { ARCHIVE_LISTS } from './archive.ts'
import { type EntityResult, type LoadEntity, PLACE_STEP, type WritePlace } from './entities.ts'
import {
  failedRecords,
  type LoadResult,
  loadFailures,
  MAX_SAVED_FAILED,
  renderLoadReport,
  runLoad,
} from './load.ts'
import { deal, LOAD_TOKEN, person } from './load-fake.ts'
import { runPoll } from './poll.ts'
import { runReconcile } from './reconcile.ts'
import { setRoute } from './routes.ts'
import { FAKE_LEAD_ID, lead } from './sync-fake.ts'
import { acceptancePipedrive } from './testing/acceptance-data.ts'
import { dbContent } from './testing/db-content.ts'
import type { FakePipedrive } from './testing/fake-pipedrive.ts'
import { recordSets } from './testing/record-sets.ts'

// Ускорение загрузки не меняет того, что она пишет (тикет crm-pipedrive-sync/31). Одна и та же
// поддельная выгрузка грузится в две базы: «ровная» — прежним путём (индекс external_link до
// 0068, каждая сущность без остановки), «рваная» — новым (обрыв посреди каждой сущности и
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
  ownerUrl: string
  app: Kysely<Database>
  appUrl: string
  archive: string
  projects: { code: string; id: string }[]
  fake: FakePipedrive
  fetch: typeof globalThis.fetch
}

type Raw = Record<string, unknown>

/** Лид контакта 903, у которого в воронке ещё две открытые сделки — 1003 и 1051. */
const THIRD_OPEN = '5f1d2c3b-0a1b-4c2d-8e3f-000000000903'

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
    [3108, { deal_id: 1051 }],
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
    [4207, { deal_id: 1051 }],
    [4208, { deal_id: null, lead_id: THIRD_OPEN }],
  ] as [number, Raw][]) {
    state.notes.set(id, { ...note, id, ...extra })
  }
  state.leads.set(THIRD_OPEN, lead(THIRD_OPEN, { person_id: 903 }))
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

const opened: Base[] = []

async function openBase(database: string): Promise<Base> {
  const root = createDb(testDb.connectionString)
  try {
    await sql`create database ${sql.id(database)}`.execute(root)
  } finally {
    await root.destroy()
  }
  const url = new URL(testDb.connectionString)
  url.pathname = `/${database}`
  const ownerUrl = url.href
  const owner = createDb(ownerUrl)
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
  const base = {
    owner,
    ownerUrl,
    app,
    appUrl: url.href,
    archive: mkdtempSync(join(tmpdir(), 'pipedrive-resume-')),
    projects,
    fake,
    fetch: withDuplicates(fake),
  }
  opened.push(base)
  return base
}

beforeAll(async () => {
  startedAt = new Date()
  testDb = await startTestDatabase()
  even = await openBase('even')
  torn = await openBase('torn')
  // Индекс, с которым загрузка работала до миграции 0068.
  await sql`drop index external_link_record_idx`.execute(even.owner)
  await sql`
    create index external_link_entity_idx
      on external_link (project_id, entity_type, source, entity_id)
  `.execute(even.owner)
})

afterAll(async () => {
  for (const base of opened) {
    await base.app.destroy()
    await base.owner.destroy()
    rmSync(base.archive, { recursive: true, force: true })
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

async function load(base: Base, extra: Partial<Parameters<typeof runLoad>[0]> = {}) {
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
    ...extra,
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

/** Строки «место не подошло, сущность — с начала» с причиной. */
const startedOver = (logs: string[]) => logs.filter((m) => / — с начала, /.test(m))

/** Состояние оборванной загрузки. */
async function savedState(base: Base) {
  const row = await base.owner
    .selectFrom('pipedrive_cursor')
    .select('backfill_state')
    .where('entity', '=', 'load')
    .executeTakeFirstOrThrow()
  return row.backfill_state as {
    run: string
    results: Partial<Record<LoadEntity, EntityResult>>
    places: Partial<Record<LoadEntity, WritePlace>>
  }
}

/** Место, сохранённое оборванной загрузкой. */
async function savedPlace(base: Base) {
  const { places } = await savedState(base)
  const [saved, ...others] = Object.entries(places)
  expect(others).toEqual([])
  return saved ? { entity: saved[0], ...saved[1] } : undefined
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

async function isLinked(base: Base, entityType: string, id: number | string): Promise<boolean> {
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
    // Сверка архива с базой сошлась на всех списках: ложной тревоги нет.
    const checks = whole.result?.checks ?? []
    expect(checks.map((c) => c.list)).toEqual([...ARCHIVE_LISTS])
    for (const c of checks) {
      const skipped = Object.values(c.skipped).reduce((sum, n) => sum + n, 0)
      expect(c.written + skipped + c.failed + c.repeated, c.list).toBe(c.records)
      expect(c.missing, c.list).toBe(0)
    }
    expect(checks.find((c) => c.list === 'persons')).toMatchObject({
      skipped: { 'удалено в Pipedrive': 1 },
      failed: 2,
      repeated: 1,
    })
    // Персона 933 записана, её организации 899 нет нигде.
    expect(checks.find((c) => c.list === 'persons')?.waiting).toBe(1)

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
      expect.arrayContaining(['1060 NO_ROUTE', '1062 PENDING_LINK', '1064 UNKNOWN_CURRENCY']),
    )
    expect(await openIssues(torn, 'user')).toContain('699 UNKNOWN_USER')
  })

  it('две открытые сделки контакта в одной воронке и его лид — открыты все, с задачами и заметками', async () => {
    const records = await recordSets(torn.owner)
    expect(records).toEqual(await recordSets(even.owner))
    const text = records.join('\n')
    for (const own of ['deal 1003', 'deal 1051', `lead ${THIRD_OPEN}`]) {
      expect(text).toContain(`alpi | ${own} | open | контакт: contact 903`)
      expect(text).toMatch(new RegExp(`note \\d+ \\| сделка: ${own}$`, 'm'))
    }
    for (const id of [1003, 1051]) expect(text).toMatch(new RegExp(`task .*сделка: deal ${id}`))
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

  it('маршрут завели между обрывом и повтором — запись начинается со справочников', async () => {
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
    expect(resumed.logs).toContain('Запись: dictionary')
    expect(startedOver(resumed.logs)).toEqual([
      expect.stringContaining('Изменились проекты загрузки, маршруты воронок'),
      expect.stringMatching(/^Запись deal — с начала, .* заново записано то, что идёт раньше неё$/),
    ])
    expect(await openIssues(torn, 'deal')).not.toContain('1060 NO_ROUTE')
  })

  it('список выгружен заново, записей столько же — сохранённое место к нему не относится', async () => {
    torn.fake.state.deals.set(1074, deal(74, { person_id: 950, status: 'won', won_time: T3 }))
    await stopAt(torn, 'deal', 1074)
    expect((await load(torn)).result).toBeNull()
    await goOn(torn)
    const total = (await savedPlace(torn))?.total
    rmSync(join(torn.archive, (await savedState(torn)).run, 'deals.jsonl'))
    // Новая сделка — первой в списке вместо прежней первой: с прежнего места она осталась бы
    // незаписанной.
    const [, ...deals] = [...torn.fake.state.deals]
    torn.fake.state.deals.clear()
    torn.fake.state.deals.set(1075, deal(75, { person_id: 950, status: 'won', won_time: T3 }))
    for (const [id, raw] of deals) torn.fake.state.deals.set(id, raw)
    const resumed = await load(torn)
    expect(resumed.result?.archived.find((a) => a.list === 'deals')?.count).toBe(total)
    expect(continued(resumed.logs)).toEqual([])
    expect(startedOver(resumed.logs)).toEqual([
      expect.stringMatching(/^Запись deal — с начала, .*: изменились файлы её списков в архиве/),
    ])
    expect(await isLinked(torn, 'deal', 1075)).toBe(true)
  })
})

/** Команда `pipedrive-sync load`: вывод, код выхода и последний файл итога. */
async function command(base: Base, args: string[] = []) {
  const lines: string[] = []
  const exit = await runPipedriveSyncCli(
    ['load', ...base.projects.flatMap((p) => ['--project', `${p.code}=${p.id}`]), ...args],
    {
      env: {
        PIPEDRIVE_API_TOKEN: LOAD_TOKEN,
        DATABASE_URL: base.appUrl,
        MIGRATION_DATABASE_URL: base.ownerUrl,
        PIPEDRIVE_SYNC_ARCHIVE_DIR: base.archive,
      },
      cwd: base.archive,
      out: { log: (m) => lines.push(m), error: (m) => lines.push(m) },
      fetch: base.fetch,
      now: () => NOW,
      sleep: async () => {},
    },
  )
  const file = lines.find((line) => line.startsWith('Итог: '))?.slice('Итог: '.length)
  return { exit, output: lines.join('\n'), report: file ? readFileSync(file, 'utf8') : null }
}

const errorTable = (report: string | null) => report?.split('## Ошибки записи')[1]

/** Строка сущности в таблице «Запись» итога; пометка о прошлом запуске убрана. */
const entityRow = (report: string | null, entity: string) =>
  report
    ?.split('## Запись')[1]
    ?.split('\n')
    .find((line) => line.startsWith(`| ${entity} |`))
    ?.replace('записано в прошлом запуске: ', '')
    // Порядок исходов jsonb не хранит.
    .split(/, | \| /)
    .sort()
    .join(', ')

/** Запись ссылки `entityType` № `externalId` отклоняется ограничением базы — ошибка записи. */
async function rejectLink(base: Base, entityType: string, externalId: number | string) {
  await sql`
    alter table external_link add constraint ${sql.id(`test_${entityType}`)}
      check (entity_type <> ${sql.lit(entityType)} or external_id <> ${sql.lit(String(externalId))})
  `.execute(base.owner)
}
const acceptLink = (base: Base, entityType: string) =>
  sql`alter table external_link drop constraint ${sql.id(`test_${entityType}`)}`.execute(base.owner)

/** Убирает из выгрузки то, чего загрузка не пишет у открытых сделок (код 1). */
function withoutLosses({ fake: { state } }: Base) {
  // Тип задачи и автор заметки, которых в CRM нет.
  state.activities.delete(3106)
  state.notes.delete(4205)
}

describe('итог прерванной загрузки называет все ошибки записи', () => {
  it('два обрыва подряд после ошибок в контактах и сделках: итог и код выхода как у ровной; следующая загрузка чистая', async () => {
    const whole = await openBase('report_even')
    const base = await openBase('report_torn')
    const expected = await command(whole)
    expect(expected.exit).toBe(1)
    expect(errorTable(expected.report)).toContain('| contact | 934 | 22021 |')
    expect(errorTable(expected.report)).toContain('| deal | 1068 | FORMAT |')

    await stopAt(base, 'task', 3018)
    expect(await command(base)).toMatchObject({ exit: 1, report: null })
    await stopAt(base, 'note', 4013)
    expect(await command(base)).toMatchObject({ exit: 1, report: null })
    await goOn(base)
    const resumed = await command(base)
    expect(resumed.exit).toBe(1)
    expect(errorTable(resumed.report)).toBe(errorTable(expected.report))
    const count = /Не записано записей: \d+/
    expect(resumed.output.match(count)?.[0]).toBe(expected.output.match(count)?.[0])
    for (const entity of ['organization', 'contact', 'deal']) {
      expect(entityRow(resumed.report, entity)).toBe(entityRow(expected.report, entity))
    }
    expect(resumed.report).toContain('Загрузка прерывалась.')

    // Записи с ошибкой в Pipedrive исправили: новая загрузка не помнит ошибок законченной.
    const { state } = base.fake
    for (const id of [934, 936]) state.persons.delete(id)
    for (const id of [1067, 1068]) state.deals.delete(id)
    for (const id of [3102, 3103]) state.activities.delete(id)
    for (const id of [4203]) state.notes.delete(id)
    const next = await command(base)
    expect(next.output).not.toContain('Продолжение')
    expect(errorTable(next.report)?.trim()).toBe('Нет.')
    // Осталась потеря: записи открытых сделок без типа и без автора.
    expect(next.exit).toBe(1)
    withoutLosses(base)
    // Всё, что должно быть записано, записано; закрытые сделки со своими причинами — для человека.
    const last = await command(base)
    expect(last.output).not.toContain('Не записано')
    expect(last.output).toContain('Для человека, deals: NO_ROUTE — 1 (id 1060)')
    expect(last.report).toContain('| deals | NO_ROUTE | решает человек | 1 | 1060 | нет |')
    expect(last.exit).toBe(3)
  })

  it('причина ошибки ушла: продолжение записывает и законченную сущность, и пройденную часть', async () => {
    const base = await openBase('retry')
    await rejectLink(base, 'contact', 903)
    await rejectLink(base, 'deal', 1004)
    await stopAt(base, 'deal', 1036)
    expect((await load(base)).result).toBeNull()
    const places = (await savedState(base)).places
    expect(places.deal?.result.failed).toContainEqual({ id: 1004, code: '23514' })
    expect(await isLinked(base, 'contact', 903)).toBe(false)
    await goOn(base)
    await acceptLink(base, 'contact')
    await acceptLink(base, 'deal')
    const resumed = await load(base)
    expect(continued(resumed.logs)).toHaveLength(1)
    expect(summary(resumed, 'contact').failed.map((f) => f.id)).toEqual([934, 936])
    expect(summary(resumed, 'deal').failed.map((f) => f.id)).toEqual([1067, 1068])
    expect(await isLinked(base, 'contact', 903)).toBe(true)
    expect(await isLinked(base, 'deal', 1004)).toBe(true)
    // Сделки контакта записались раньше него — их связало досвязывание.
    const pending = await openIssues(base, 'deal')
    expect(pending.filter((issue) => issue.endsWith('PENDING_LINK'))).toEqual(['1062 PENDING_LINK'])
    // Обе открытые сделки контакта — в CRM: пройденная до обрыва дождалась его раньше непройденной.
    expect(await isLinked(base, 'deal', 1003)).toBe(true)
    expect(await isLinked(base, 'deal', 1051)).toBe(true)
    expect(await isLinked(base, 'task', 3003)).toBe(true)
  })

  /**
   * База, где ошибка записи одна: метки сделок отклоняются, метка есть только у сделки 1005. Её и
   * сделку 1007 держит контакт 905; `change` — правки сделок до загрузки.
   */
  async function labelBase(name: string, change: Record<number, Raw> = {}) {
    const base = await openBase(name)
    const { state } = base.fake
    for (const id of [934, 936]) state.persons.delete(id)
    for (const id of [1067, 1068]) state.deals.delete(id)
    for (const id of [3102, 3103]) state.activities.delete(id)
    state.notes.delete(4203)
    withoutLosses(base)
    state.leads.clear()
    const edits: Record<number, Raw> = {
      1005: { label_ids: [1], ...change[1005] },
      1007: { person_id: 905, status: 'won', won_time: T3, ...change[1007] },
      1031: { label_ids: [] },
    }
    for (const [id, extra] of Object.entries(edits)) {
      state.deals.set(Number(id), { ...state.deals.get(Number(id)), ...extra })
    }
    await sql`
      create function test_label() returns trigger language plpgsql as $$
      begin raise exception 'метка' using errcode = '23514'; end $$
    `.execute(base.owner)
    await sql`
      create trigger test_label before insert on deal_label_link
        for each row execute function test_label()
    `.execute(base.owner)
    return base
  }
  /** Контакт 905 не записался, обрыв на сделках; к повтору причина ушла. */
  async function stopWithoutContact(base: Base) {
    await rejectLink(base, 'contact', 905)
    await stopAt(base, 'deal', 1036)
    expect((await load(base)).result).toBeNull()
    await goOn(base)
    await acceptLink(base, 'contact')
  }
  const dealOutcomes = (loaded: Awaited<ReturnType<typeof load>>) =>
    loaded.result?.entities.find((e) => e.name === 'deal')?.result.outcomes ?? {}

  it('сделка дождалась контакта при продолжении, а её метка отклонена: ошибка в итоге, счёт как у ровной', async () => {
    const whole = await load(await labelBase('label_even'))
    const base = await labelBase('label_torn')
    await stopWithoutContact(base)
    const resumed = await load(base)
    if (!whole.result || !resumed.result) throw new Error('загрузка не закончилась')
    expect(continued(resumed.logs)).toHaveLength(1)
    expect(await isLinked(base, 'deal', 1005)).toBe(true)
    expect(failedRecords(resumed.result)).toEqual([{ entity: 'deal', id: 1005, code: '23514' }])
    expect(loadFailures(resumed.result)).toEqual(['Не записано записей: 1 — id и коды в итоге'])
    expect(summary(resumed, 'deal')).toEqual(summary(whole, 'deal'))
    expect(dealOutcomes(resumed).blocked).toBe(dealOutcomes(whole).blocked)
  })

  it('обрыв, пока пишутся дождавшиеся сделки: ошибка уже записанной не теряется, код выхода 1', async () => {
    const whole = await load(await labelBase('label_even_twice'))
    const base = await labelBase('label_twice')
    await stopWithoutContact(base)
    // Сделка 1005 записана, её метка отклонена; на следующей, 1007, — обрыв.
    await stopAt(base, 'deal', 1007)
    expect((await load(base)).result).toBeNull()
    expect(await isLinked(base, 'deal', 1005)).toBe(true)
    expect(await openIssues(base, 'deal')).not.toContain('1005 PENDING_LINK')
    await goOn(base)
    const resumed = await command(base)
    expect(resumed.exit).toBe(1)
    expect(errorTable(resumed.report)?.match(/\| deal \| 1005 \| 23514 \|/g)).toHaveLength(1)
    expect(resumed.output).toContain('Не записано записей: 1 —')
    expect(entityRow(resumed.report, 'deal')).toContain(`blocked ${dealOutcomes(whole).blocked}`)
    expect(await isLinked(base, 'deal', 1007)).toBe(true)
  })

  it('связи сделки всё ещё нет: её ошибку считает только досвязывание, blocked — только незаписанные', async () => {
    // У 1005 нет ещё и организации (сделка пишется без неё), у 1007 контакта нет вовсе.
    const change = { 1005: { org_id: 899 }, 1007: { person_id: 999 } }
    const whole = await load(await labelBase('label_even_open', change))
    const base = await labelBase('label_open', change)
    await stopWithoutContact(base)
    const { logs, result } = await load(base)
    if (!result) throw new Error('загрузка не закончилась')
    expect(continued(logs)).toHaveLength(1)
    expect(await isLinked(base, 'deal', 1005)).toBe(true)
    expect(await openIssues(base, 'deal')).toEqual(
      expect.arrayContaining(['1005 PENDING_LINK', '1007 PENDING_LINK']),
    )
    expect(failedRecords(result)).toEqual([{ entity: 'deal', id: 1005, code: '23514' }])
    expect(dealOutcomes({ logs, result }).blocked).toBe(dealOutcomes(whole).blocked)
  })

  it('обрыв в досвязывании после записанной сделки: ошибка её метки не теряется, код выхода 1', async () => {
    // Контакта 998 нет в списке: обе сделки ждут его и пишутся досвязыванием.
    const base = await labelBase('label_relink', {
      1005: { person_id: 998 },
      1007: { person_id: 998 },
    })
    base.fake.state.byId.set('persons/998', person(998, { org_id: null }) as Raw)
    await stopAt(base, 'deal', 1007)
    expect((await load(base)).result).toBeNull()
    expect(await isLinked(base, 'deal', 1005)).toBe(true)
    expect(await openIssues(base, 'deal')).not.toContain('1005 PENDING_LINK')
    await goOn(base)
    const resumed = await command(base)
    expect(resumed.exit).toBe(1)
    expect(errorTable(resumed.report)?.match(/\| deal \| 1005 \| 23514 \|/g)).toHaveLength(1)
    expect(await isLinked(base, 'deal', 1007)).toBe(true)
  })

  it('запись пропала без следа: сверка называет список, число и id, код выхода 1', async () => {
    const base = await labelBase('lost')
    await sql`drop trigger test_label on deal_label_link`.execute(base.owner)
    await stopAt(base, 'note', 4013)
    expect((await load(base)).result).toBeNull()
    await goOn(base)
    for (const [type, id] of [
      ['contact', '920'],
      ['task', '3005'],
      ['task', '3006'],
    ] as const) {
      await base.owner
        .deleteFrom('external_link')
        .where('entity_type', '=', type)
        .where('external_id', '=', id)
        .execute()
    }
    const resumed = await command(base)
    expect(resumed.exit).toBe(1)
    expect(resumed.output).toContain('Сверка не сошлась: persons — 1 записей архива без следа')
    expect(resumed.output).toContain('Сверка не сошлась: activities — 2 записей архива без следа')
    expect(resumed.output).not.toContain('Не записано записей')
    expect(resumed.report).toContain('Без следа, activities: 3005, 3006.')
    // Новая загрузка проходит все записи — всё снова на месте.
    const next = await command(base)
    expect(next).toMatchObject({ exit: 3 })
    expect(next.output).not.toContain('Сверка не сошлась')
  })

  it('полный --dry-run на прерванной папке дочитал архив: сделки — с начала, причина в выводе', async () => {
    const base = await openBase('dry_between')
    await stopAt(base, 'deal', 1036)
    expect((await load(base)).result).toBeNull()
    await goOn(base)
    // Дочитанная сделка меняет файл списка сделок.
    base.fake.state.byId.set('deals/9999', {
      ...deal(81, { person_id: 901, status: 'won', won_time: T3 }),
      id: 9999,
    } as Raw)
    await command(base, ['--dry-run'])
    expect(await savedPlace(base)).toMatchObject({ entity: 'deal', done: 30 })
    const { logs } = await load(base)
    expect(continued(logs)).toEqual([])
    expect(startedOver(logs)).toEqual([
      expect.stringMatching(/^Запись deal — с начала, .*: изменились файлы её списков в архиве/),
    ])
  })

  it('ошибки пользователя и лида: продолжение записывает обоих, в итоге их нет', async () => {
    const base = await openBase('healed')
    await sql`
      alter table "user" add constraint test_user check (email <> 'tvorets@example.test')
    `.execute(base.owner)
    await rejectLink(base, 'lead', FAKE_LEAD_ID)
    await stopAt(base, 'task', 3018)
    expect((await load(base)).result).toBeNull()
    await goOn(base)
    await sql`alter table "user" drop constraint test_user`.execute(base.owner)
    await acceptLink(base, 'lead')
    const { result } = await load(base)
    if (!result) throw new Error('загрузка не закончилась')
    expect(await isLinked(base, 'lead', FAKE_LEAD_ID)).toBe(true)
    expect(failedRecords(result).filter((f) => ['user', 'lead'].includes(f.entity))).toEqual([])
  })

  it('обрыв в досвязывании: дочитанные записи дописываются, их ошибки — в итоге', async () => {
    const base = await openBase('relink')
    const { state } = base.fake
    // Обоих контактов нет в списке, по id они есть: 999 не пишется, на 998 — обрыв.
    state.byId.set('persons/999', person(999, { org_id: null, first_name: BAD_TEXT }) as Raw)
    state.byId.set('persons/998', person(998, { org_id: null }) as Raw)
    state.deals.set(1076, deal(76, { person_id: 998, status: 'won', won_time: T3 }))
    await stopAt(base, 'contact', 998)
    expect((await load(base)).result).toBeNull()
    await goOn(base)
    const resumed = await load(base)
    const { relink } = resumed.result ?? {}
    expect(relink?.fetched).toBe(2)
    expect(summary(resumed, 'contact').failed).toContainEqual({ id: 999, code: '22021' })
    expect(await isLinked(base, 'contact', 998)).toBe(true)
    expect(await openIssues(base, 'deal')).not.toContain('1076 PENDING_LINK')
  })

  it('ошибок больше предела состояния: лишние — числом в итоге, код выхода 1, состояние не растёт', async () => {
    const base = await openBase('many')
    for (let id = 20_001; id <= 20_000 + MAX_SAVED_FAILED + 3; id++) {
      base.fake.state.persons.set(id, person(id, { add_time: null, update_time: null }) as Raw)
    }
    await stopAt(base, 'task', 3018)
    const step = { placeStep: PLACE_STEP }
    expect((await load(base, step)).result).toBeNull()
    // Второй обрыв там же: лишние ошибки не посчитаны дважды.
    expect((await load(base, step)).result).toBeNull()
    await goOn(base)
    const saved = (await savedState(base)).results.contact
    expect(saved?.failed).toHaveLength(MAX_SAVED_FAILED)
    // Ещё две ошибки контактов — из самой выгрузки (934, 936).
    expect(saved?.unlisted).toBe(5)
    const { result } = await load(base, step)
    if (!result) throw new Error('загрузка не закончилась')
    expect(failedRecords(result).filter((f) => f.entity === 'contact')).toHaveLength(
      MAX_SAVED_FAILED,
    )
    expect(renderLoadReport(result)).toContain('Ещё ошибок: 5 —')
    const listed = failedRecords(result).length
    expect(loadFailures(result)[0]).toBe(`Не записано записей: ${listed + 5} — id и коды в итоге`)
  })

  it('--entities после обрыва: ошибки и недописанное остальных сущностей — в итоге', async () => {
    const base = await openBase('subset')
    await stopAt(base, 'deal', 1036)
    expect((await load(base)).result).toBeNull()
    await goOn(base)
    const { result } = await load(base, { entities: ['note'] })
    if (!result) throw new Error('загрузка не закончилась')
    expect(result.entities.map((e) => e.name)).toEqual([
      'user',
      'dictionary',
      'field',
      'organization',
      'contact',
      'deal',
      'note',
    ])
    expect(failedRecords(result)).toContainEqual({ entity: 'contact', id: 934, code: '22021' })
    expect(entityRow(renderLoadReport(result), 'deal')).toContain('не дописано: пройдено 30 из')
  })

  it('--from-archive другой папки: места и ошибок прерванной загрузки в ней нет', async () => {
    const base = await openBase('other_archive')
    await stopAt(base, 'deal', 1036)
    expect((await load(base)).result).toBeNull()
    await goOn(base)
    const { run } = await savedState(base)
    cpSync(join(base.archive, run), join(base.archive, '2026-12-13'), { recursive: true })
    const other = await load(base, { fromArchive: '2026-12-13' })
    expect(other.result).toMatchObject({ run: '2026-12-13', resumed: false })
    expect(other.result?.entities.filter((e) => e.skipped)).toEqual([])
    expect(continued(other.logs)).toEqual([])
    expect(summary(other, 'contact').failed.map((f) => f.id)).toEqual([934, 936])
  })

  it('состояние прежней версии команды без настроек и итогов: запись — с начала, итог полный', async () => {
    const base = await openBase('old_state')
    await stopAt(base, 'task', 3018)
    expect((await load(base)).result).toBeNull()
    await goOn(base)
    await sql`
      update pipedrive_cursor set backfill_state = backfill_state - 'results' - 'places' - 'fetched' - 'scope'
      where entity = 'load'
    `.execute(base.owner)
    const again = await load(base)
    expect(again.logs.join('\n')).toContain('от прежней версии команды: запись — с начала')
    expect(summary(again, 'contact').failed.map((f) => f.id)).toEqual([934, 936])
    expect(again.result?.entities.filter((e) => e.skipped)).toEqual([])
  })
})

describe('обрыв, затем запуск с другим набором сущностей', () => {
  const T5 = '2026-02-10T10:00:00Z'
  /** Записей между местами: у коротких списков поддельной выгрузки место тоже есть. */
  const step = { placeStep: 2 }
  let base: Base

  beforeAll(async () => {
    base = await openBase('mixed')
    expect((await load(base, step)).result).not.toBeNull()
  })

  /** В Pipedrive завели метку `id` и поставили её на сделку `dealId`. */
  function addLabel({ fake }: Base, id: number, dealId: number) {
    fake.extra.dealFields = fake.extra.dealFields.map((field) => {
      const { field_code, options } = field as { field_code?: string; options?: Raw[] }
      if (field_code !== 'label') return field
      return {
        ...(field as Raw),
        options: [...(options ?? []), { id, label: `Нова ${id}`, color: 'red' }],
      }
    })
    fake.change('deals', dealId, { label_ids: [id], update_time: T4 })
  }
  async function labelCount({ owner }: Base, dealId: number): Promise<number> {
    const { rows } = await sql<{ n: number }>`
      select count(*)::int as n from deal_label_link d
      join external_link l on l.entity_type = 'deal' and l.entity_id = d.deal_id::text
      where l.external_id = ${String(dealId)}
    `.execute(owner)
    return rows[0]?.n ?? 0
  }

  /** Последней в список сущности приходит новая запись — на ней загрузка и обрывается. */
  const added: Record<string, [number, (state: FakePipedrive['state']) => void]> = {
    organization: [
      860,
      ({ organizations }) => {
        organizations.set(860, { ...organizations.get(803), id: 860, name: 'Нова' })
      },
    ],
    contact: [
      960,
      ({ persons }) => {
        persons.set(960, person(960, { org_id: null }) as Raw)
      },
    ],
    deal: [
      1081,
      ({ deals }) => {
        deals.set(1081, deal(81, { person_id: 901, status: 'won', won_time: T3 }))
      },
    ],
    deal_product: [
      7080,
      ({ deals, dealProducts }) => {
        const [line] = dealProducts.values()
        deals.set(1081, { ...deals.get(1081), products_count: 1, update_time: T5 })
        dealProducts.set(7080, { ...line, id: 7080, deal_id: 1081 })
      },
    ],
    task: [
      3200,
      ({ activities }) => {
        activities.set(3200, { ...activities.get(3001), id: 3200 })
      },
    ],
    note: [
      4300,
      ({ notes }) => {
        notes.set(4300, { ...notes.get(4001), id: 4300 })
      },
    ],
  }

  it.each(Object.keys(added).map((entity, i) => [entity, 1011 + 2 * i] as const))(
    '--entities %s оборвалась, затем полная: сущность после переписанных справочников — с начала',
    async (entity, dealId) => {
      const [id, add] = added[entity] ?? [0, () => {}]
      addLabel(base, 100 + dealId, dealId)
      add(base.fake.state)
      await stopAt(base, entity, id)
      expect((await load(base, { ...step, entities: [entity as LoadEntity] })).result).toBeNull()
      await goOn(base)
      expect(await savedPlace(base)).toMatchObject({ entity })

      const full = await load(base, step)
      expect(await labelCount(base, dealId)).toBe(1)
      expect(await openIssues(base, 'deal')).not.toContain(`${dealId} PENDING_LABEL`)
      expect(continued(full.logs)).toEqual([])
      expect(startedOver(full.logs)).toEqual([
        expect.stringMatching(/ заново записано то, что идёт раньше неё$/),
      ])
      expect(full.result?.entities.filter((e) => e.skipped)).toEqual([])
      expect(await isLinked(base, entity, id)).toBe(true)
    },
  )

  it('--entities deal,task оборвалась на задачах, затем полная: дописанные сделки тоже получают метку', async () => {
    addLabel(base, 201, 1023)
    base.fake.state.activities.set(3201, { ...base.fake.state.activities.get(3001), id: 3201 })
    await stopAt(base, 'task', 3201)
    expect((await load(base, { ...step, entities: ['deal', 'task'] })).result).toBeNull()
    await goOn(base)
    expect(await openIssues(base, 'deal')).toContain('1023 PENDING_LABEL')
    expect((await load(base, step)).result).not.toBeNull()
    expect(await labelCount(base, 1023)).toBe(1)
    expect(await openIssues(base, 'deal')).not.toContain('1023 PENDING_LABEL')
  })

  it('та же --entities после обрыва продолжает с места: перед сущностью ничего не писалось', async () => {
    base.fake.state.deals.set(1083, deal(83, { person_id: 901, status: 'won', won_time: T3 }))
    await stopAt(base, 'deal', 1083)
    expect((await load(base, { ...step, entities: ['deal'] })).result).toBeNull()
    await goOn(base)
    const resumed = await load(base, { ...step, entities: ['deal'] })
    expect(continued(resumed.logs)).toHaveLength(1)
    expect(resumed.result?.unfinished).toEqual([])
  })

  it('полная оборвалась на сделках, --entities note: код 1, состояние цело, полная дописывает с места', async () => {
    base.fake.state.deals.set(1085, deal(85, { person_id: 901, status: 'won', won_time: T3 }))
    await stopAt(base, 'deal', 1085)
    expect((await load(base, step)).result).toBeNull()
    await goOn(base)
    const partial = await command(base, ['--entities', 'note'])
    expect(partial.exit).toBe(1)
    expect(partial.output).toContain(
      'Прерванная загрузка не дописана (deal, lead, deal_product, task)',
    )
    expect(await savedPlace(base)).toMatchObject({ entity: 'deal' })

    const full = await load(base, step)
    expect(continued(full.logs)).toHaveLength(1)
    expect(full.result?.unfinished).toEqual([])
    // Заметки писались раньше своих сделок — теперь ещё раз, после них.
    expect(full.result?.entities.filter((e) => !e.skipped).map((e) => e.name)).toEqual([
      'deal',
      'deal_product',
      'task',
      'note',
      'lead',
    ])
    expect(await isLinked(base, 'deal', 1085)).toBe(true)
    // Дописана: следующая загрузка — новая.
    const next = await load(base, step)
    expect(next.result?.resumed).toBe(false)
  })

  it('--entities deal, обрыв, --entities field: место сделок снято и тогда, когда их в этом запуске не просили', async () => {
    addLabel(base, 202, 1025)
    base.fake.state.deals.set(1087, deal(87, { person_id: 901, status: 'won', won_time: T3 }))
    await stopAt(base, 'deal', 1087)
    expect((await load(base, { ...step, entities: ['deal'] })).result).toBeNull()
    await goOn(base)
    const fields = await load(base, { ...step, entities: ['field'] })
    expect(fields.result?.unfinished).toEqual(['deal'])
    expect(renderLoadReport(fields.result as LoadResult)).toContain('не дописано: пройдено')
    const deals = await load(base, { ...step, entities: ['deal'] })
    expect(continued(deals.logs)).toEqual([])
    expect(await labelCount(base, 1025)).toBe(1)
  })
})
