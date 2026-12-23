import { randomBytes } from 'node:crypto'
import { linkSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { createDb, type Database, migrateToLatest } from '@alpi/db'
import { startTestDatabase, type TestDatabase } from '@alpi/db/testing'
import { type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { createPipedriveClient } from '../../pipedrive-filters/client.ts'
import { LOAD_ENTITIES, type LoadEntity } from '../entities.ts'
import { failedRecords, type LoadResult, loadFailures, runLoad } from '../load.ts'
import { deal, LOAD_TOKEN, person } from '../load-fake.ts'
import { setRoute } from '../routes.ts'
import { lead } from '../sync-fake.ts'
import { LABEL_OPTIONS } from './acceptance-data.ts'
import { CRASH_MESSAGE, Crash, crashArchive, crashDb } from './crash.ts'
import { dbContent } from './db-content.ts'
import { type FakePipedrive, fakePipedrive } from './fake-pipedrive.ts'

// Только для тестов: перебор обрывов загрузки (тикет crm-pipedrive-sync/31). Маленькая выгрузка,
// где не записывается по записи каждого списка, грузится с обрывом в каждой точке (crash.ts) и
// продолжается; после продолжения должно быть то же, что у загрузки без обрыва: содержимое всех
// таблиц, ошибки в итоге, код выхода и сошедшаяся сверка. Точка — своя база и своя папка архива.

const NOW = new Date('2026-12-14T09:00:00Z')
const T1 = '2025-03-01T08:00:00Z'
const T3 = '2025-05-03T10:45:00Z'
/** Записей между местами: обрывов между ними — на каждой сущности несколько. */
const PLACE = 2
/** Обрывов в одном тесте; идут одновременно, каждый — в своей базе. */
const TOGETHER = 6
/** Тестов на весь перебор: точек — не больше CHUNKS × TOGETHER. */
const CHUNKS = 36
/** Файлов на один перебор: CI разносит файлы по заданиям. */
const PARTS = 3

type Raw = Record<string, unknown>
const LEADS = ['5f1d2c3b-0a1b-4c2d-8e3f-000000000001', '5f1d2c3b-0a1b-4c2d-8e3f-000000000002']
const won = { status: 'won', won_time: T3, close_time: T3 }

/**
 * Запись до обрыва ждала связь, а потом получила свою ошибку: её транзакция откатилась, и прежняя
 * PENDING_LINK осталась открытой. Записи нет, ошибка — в итоге, досвязывание её пробует.
 */
const staleLink = (issue: { code: string; pipedrive_id: string }) =>
  issue.code === 'PENDING_LINK' &&
  FAILED.some((failed) => failed.endsWith(` ${issue.pipedrive_id}`))

/** Ссылка, которую база не принимает: ошибка записи — по одной на список. */
const REJECTED: [string, string][] = [
  ['organization', '802'],
  ['contact', '906'],
  ['deal', '1003'],
  ['lead', LEADS[1] ?? ''],
  ['deal_product', '7002'],
  ['task', '3002'],
  ['note', '4002'],
]
/** Ошибки загрузки без обрыва; у метки и строки товара — под номером сделки. */
const FAILED = [
  'user 605',
  'organization 802',
  'contact 906',
  'deal 1003',
  'deal 1005',
  `lead ${LEADS[1]}`,
  'deal_product 1002',
  'task 3002',
  'note 4002',
].sort()

/**
 * Выгрузка: ошибка в каждом списке; контакт 905 до обрыва не записывается, после — записывается,
 * его ждут сделки 1005 (её метку база отклоняет), 1007 и 1011 (вторая открытая); контакта 998 и
 * организации 803 нет в списках, по id они есть; сделки 9999 и организации 899 нет нигде.
 */
function smallPipedrive(): FakePipedrive {
  const fake = fakePipedrive()
  const { state, extra } = fake
  const map = (records: Raw[]) => new Map(records.map((r) => [Number(r.id), r]))
  extra.dealFields.push({
    field_name: 'Мітка',
    field_code: 'label',
    field_type: 'set',
    options: LABEL_OPTIONS,
    is_custom_field: false,
  })
  state.users = [
    ...state.users.filter((u) => u.id !== 602),
    { id: 605, name: 'Не пишеться', email: 'zlamanyi@example.test', active_flag: true },
  ]
  const org = state.organizations.get(801) ?? {}
  state.organizations = map([org, { ...org, id: 802, name: 'Не пишеться' }])
  state.byId.set('organizations/803', { ...org, id: 803, name: 'Нова' })
  state.persons = map([
    person(901, { org_id: 801 }),
    person(905, { org_id: 801 }),
    person(906, { org_id: null }),
    person(907, { org_id: 803 }),
    person(932, { org_id: null }),
  ])
  state.byId.set('persons/998', person(998, { org_id: 899 }) as Raw)
  const [line] = state.dealProducts.values()
  state.deals = map([
    deal(1, { person_id: 901, org_id: 801, label_ids: [2], products_count: 1 }),
    deal(2, { person_id: 901, products_count: 1 }),
    deal(3, { ...won, person_id: 901, products_count: 0 }),
    deal(5, { person_id: 905, label_ids: [1], products_count: 0 }),
    deal(7, { ...won, person_id: 905, products_count: 1 }),
    deal(9, { ...won, person_id: 998, org_id: 899, products_count: 0 }),
    deal(11, { person_id: 905, products_count: 0, label_ids: [2] }),
  ])
  state.dealProducts = map([
    { ...line, id: 7001, deal_id: 1001 },
    { ...line, id: 7002, deal_id: 1002 },
    { ...line, id: 7007, deal_id: 1007 },
  ])
  state.leads = new Map(
    LEADS.map((id, i) => [id, lead(id, { person_id: i === 0 ? 932 : 907, add_time: T1 })]),
  )
  const [task] = state.activities.values()
  state.activities = map([
    { ...task, id: 3001, deal_id: 1001 },
    { ...task, id: 3002, deal_id: 1001 },
    { ...task, id: 3005, deal_id: 1005 },
    { ...task, id: 3009, deal_id: null, person_id: 901, org_id: 803 },
  ])
  const note = [...state.notes.values()][1]
  state.notes = map([
    { ...note, id: 4001, deal_id: 1001 },
    { ...note, id: 4002, deal_id: 1001 },
    { ...note, id: 4005, deal_id: 1005 },
    { ...note, id: 4009, deal_id: 9999 },
  ])
  return fake
}

interface Outcome {
  content: Record<string, string[]>
  failed: string[]
  exit: boolean
  lines: string[]
}

/** Какой запуск обрывается: первая загрузка или её продолжение после обрыва на сделках. */
const STAGES = ['first', 'resumed'] as const
/** Что после обрыва: те же сущности; другой набор, а за ним полная загрузка. */
const CONTINUATIONS = ['same', 'other'] as const

/** Файлы перебора: вместе — все точки обрыва каждого запуска с каждым продолжением. */
export const SWEEP_FILES = STAGES.flatMap((stage) =>
  CONTINUATIONS.flatMap((continuation) =>
    Array.from({ length: PARTS }, (_, i) => `load-crash-${stage}-${continuation}-${i + 1}.test.ts`),
  ),
)

/** Тесты части `part` (с нуля): номера точек каждого, когда всего точек `total`. */
export function chunksOf(part: number, total: number): { chunk: number; points: number[] }[] {
  const all = Array.from({ length: total }, (_, at) => at)
  return Array.from({ length: CHUNKS }, (_, chunk) => chunk)
    .filter((chunk) => chunk % PARTS === part)
    .map((chunk) => ({ chunk, points: all.filter((at) => at % CHUNKS === chunk) }))
}
/** Точек самое большее. */
export const MAX_POINTS = CHUNKS * TOGETHER
export const SWEEP_PARTS = PARTS

/** Тесты перебора файла `url` (`import.meta.url`): что он обрывает, сказано в его имени. */
export function crashSweep(url: string): void {
  const file = basename(url)
  if (!SWEEP_FILES.includes(file)) throw new Error(`${file} — не файл перебора (SWEEP_FILES)`)
  const [stage, continuation, number] = file.replace(/^load-crash-|\.test\.ts$/g, '').split('-')
  const part = Number(number) - 1
  let testDb: TestDatabase
  let startedAt: Date
  let admin: Kysely<Database>
  let role: { username: string; password: string }
  let projects: { code: string; id: string }[]
  let expected: Outcome
  /** База и архив, с которых начинается каждая точка. */
  let start: Base
  let points: string[]
  const folders: string[] = []

  interface Base {
    name: string
    archive: string
    ownerUrl: string
    appUrl: string
  }
  const folder = () => {
    const path = mkdtempSync(join(tmpdir(), 'pipedrive-crash-'))
    folders.push(path)
    return path
  }
  function baseOf(name: string, archive: string): Base {
    const url = new URL(testDb.connectionString)
    url.pathname = `/${name}`
    const ownerUrl = url.href
    Object.assign(url, role)
    return { name, archive, ownerUrl, appUrl: url.href }
  }
  async function copy(from: Base, name: string): Promise<Base> {
    await sql`create database ${sql.id(name)} template ${sql.id(from.name)}`.execute(admin)
    const base = baseOf(name, folder())
    // Жёсткие ссылки: загрузка узнаёт списки, к которым относится место, по времени файла, а копия
    // его округляет. Файл архива не меняется на месте (writeList заменяет его целиком).
    for (const run of readdirSync(from.archive)) {
      mkdirSync(join(base.archive, run), { mode: 0o700 })
      for (const file of readdirSync(join(from.archive, run))) {
        linkSync(join(from.archive, run, file), join(base.archive, run, file))
      }
    }
    return base
  }
  async function drop(base: Base) {
    await sql`drop database ${sql.id(base.name)} with (force)`.execute(admin)
    rmSync(base.archive, { recursive: true, force: true })
  }
  async function asOwner<T>(base: Base, fn: (owner: Kysely<Database>) => Promise<T>): Promise<T> {
    const owner = createDb(base.ownerUrl)
    try {
      return await fn(owner)
    } finally {
      await owner.destroy()
    }
  }

  /** Загрузка; null — оборвалась на точке `crash`. */
  async function load(base: Base, crash: Crash, entities?: LoadEntity[]) {
    const db = crashDb(base.appUrl, crash)
    const serviceDb = crashDb(base.ownerUrl, crash)
    crashArchive(base.archive, crash)
    try {
      return await runLoad({
        db,
        serviceDb,
        client: createPipedriveClient({
          token: LOAD_TOKEN,
          fetch: smallPipedrive().fetch,
          sleep: async () => {},
          now: () => NOW.getTime(),
        }),
        archiveRoot: base.archive,
        projects,
        dryRun: false,
        secret: LOAD_TOKEN,
        now: () => NOW,
        log: (message) => {
          crash.phase = message.replace(/^Продолжение загрузки.*/, 'Продолжение загрузки')
        },
        placeStep: PLACE,
        ...(entities ? { entities } : {}),
      })
    } catch (error) {
      if (!(error instanceof Error) || error.message !== CRASH_MESSAGE) throw error
      return null
    } finally {
      crashArchive(base.archive, null)
      await db.destroy()
      await serviceDb.destroy()
    }
  }

  async function outcome(base: Base, result: LoadResult | null): Promise<Outcome> {
    if (!result) throw new Error('загрузка не закончилась')
    const content = await asOwner(base, (owner) => dbContent(owner, startedAt))
    // Закрытая проблема — след промежуточного состояния, у загрузки без обрыва его не было. Версия
    // (`source_time`) у открытой — от того, кто поднял её последним: сама сделка или соперница.
    content.pipedrive_issue = (content.pipedrive_issue ?? [])
      .map((row) => JSON.parse(row))
      .filter((row) => row.resolved_at === null && !staleLink(row))
      .map(({ id: _, source_time: __, ...row }) => JSON.stringify(row))
      .sort()
    // Строка, из которой все значения уже легли в поля, остаётся пустой.
    content.pipedrive_unmapped = (content.pipedrive_unmapped ?? []).filter(
      (row) => JSON.stringify(JSON.parse(row).data) !== '{}',
    )
    const lines = loadFailures(result)
    return {
      content,
      failed: failedRecords(result)
        .map((f) => `${f.entity} ${f.id}`)
        .sort(),
      exit: lines.length > 0,
      lines: lines.filter((line) => line.startsWith('Сверка')),
    }
  }

  /** Причина ошибки контакта 905 ушла, пока загрузка стояла. */
  const heal = (base: Base) =>
    asOwner(base, (owner) =>
      sql`alter table external_link drop constraint test_heal`.execute(owner),
    )

  beforeAll(async () => {
    startedAt = new Date()
    testDb = await startTestDatabase()
    admin = createDb(testDb.connectionString)
    await sql`create database template_clean`.execute(admin)
    role = { username: 'crash_app', password: randomBytes(16).toString('hex') }
    const clean = baseOf('template_clean', folder())
    await asOwner(clean, async (owner) => {
      await migrateToLatest(owner)
      await sql`
        create role ${sql.id(role.username)} login password ${sql.lit(role.password)}
          in role alpi_app
      `.execute(owner)
      // Ждать диск на каждой фиксации незачем: обрывается процесс загрузки, а не сервер базы.
      for (const name of [role.username, 'postgres']) {
        await sql`alter role ${sql.id(name)} set synchronous_commit = off`.execute(owner)
      }
      projects = await owner
        .insertInto('project')
        .values([
          { code: 'alpi', name: 'ALPI' },
          { code: 'franch', name: 'Франч' },
        ])
        .returning(['id', 'code'])
        .execute()
      await setRoute(owner, { pipedrivePipelineId: 1, projectCode: 'alpi' })
      await setRoute(owner, { pipedrivePipelineId: 2, projectCode: 'franch' })
      await sql`
        alter table "user" add constraint test_user check (email <> 'zlamanyi@example.test')
      `.execute(owner)
      await sql`
        alter table external_link add constraint test_link check (
          (entity_type || ' ' || external_id)
            <> all (${sql.lit(`{${REJECTED.map((r) => `"${r.join(' ')}"`).join(',')}}`)}::text[])
        )
      `.execute(owner)
      await sql`
        create function test_label() returns trigger language plpgsql as $$
        begin
          if (select name from deal_label where id = new.label_id) = 'Гаряча' then
            raise exception 'метка' using errcode = '23514';
          end if;
          return new;
        end $$
      `.execute(owner)
      await sql`
        create trigger test_label before insert on deal_label_link
          for each row execute function test_label()
      `.execute(owner)
    })

    const whole = await copy(clean, 'whole')
    expected = await outcome(whole, await load(whole, new Crash()))

    start = await copy(clean, 'start')
    await asOwner(start, (owner) =>
      sql`
        alter table external_link add constraint test_heal
          check (entity_type <> 'contact' or external_id <> '905')
      `.execute(owner),
    )
    if (stage === 'resumed') {
      const probe = await copy(start, 'probe')
      const all = new Crash()
      await load(probe, all)
      // Третье сохранение состояния на сделках: место уже за сделкой 1005.
      const saves = all.points.flatMap((p, i) =>
        /^Запись: deal \| .*pipedrive_cursor/.test(p) ? [i] : [],
      )
      expect(await load(start, new Crash(saves[2]))).toBeNull()
      await heal(start)
    }
    const counted = await copy(start, 'counted')
    const count = new Crash()
    await load(counted, count)
    points = count.points
  })

  afterAll(async () => {
    await admin?.destroy()
    await testDb?.stop()
    for (const path of folders) rmSync(path, { recursive: true, force: true })
  })

  it('загрузка без обрыва: по ошибке в каждом списке, сверка сошлась; обрывы есть на каждом шаге', () => {
    expect(expected.failed).toEqual(FAILED)
    expect(expected).toMatchObject({ exit: true, lines: [] })
    const phases = points.join('\n')
    if (stage === 'first') {
      for (const name of LOAD_ENTITIES) expect(phases).toContain(`Запись: ${name} |`)
    } else {
      // Дождавшиеся сделки пишутся раньше непройденных (relinkPassed).
      expect(phases).toMatch(/Продолжение deal: .* \| .*insert into "deal"/)
    }
    expect(phases).toMatch(/Досвязывание, проход \d+ \| файл persons/)
    expect(phases).toMatch(/Досвязывание, проход 2/)
    expect(points.length, `точек обрыва: ${points.length}`).toBeLessThanOrEqual(MAX_POINTS)
  })

  /** Обрыв на точке `at` и продолжение: чем итог отличается от загрузки без обрыва. */
  async function tryPoint(at: number): Promise<string[]> {
    const base = await copy(start, `point_${at}`)
    const where = `${at}: ${points[at]}`
    try {
      if ((await load(base, new Crash(at))) !== null) return [`${where}: обрыва не было`]
      if (stage === 'first') await heal(base)
      const other = LOAD_ENTITIES[at % LOAD_ENTITIES.length] as LoadEntity
      if (continuation === 'other') await load(base, new Crash(), [other])
      const actual = await outcome(base, await load(base, new Crash()))
      const problems: string[] = []
      const differ = (what: string, a: unknown, b: unknown) => {
        if (JSON.stringify(a) === JSON.stringify(b)) return
        const by = continuation === 'other' ? ` (--entities ${other})` : ''
        problems.push(`${where}${by}: ${what}: ${JSON.stringify(a)} вместо ${JSON.stringify(b)}`)
      }
      differ('ошибки', actual.failed, expected.failed)
      differ('код выхода', actual.exit, expected.exit)
      differ('сверка', actual.lines, expected.lines)
      for (const [table, rows] of Object.entries(expected.content)) {
        const own = actual.content[table] ?? []
        differ(
          table,
          own.filter((row) => !rows.includes(row)),
          [],
        )
        differ(
          `${table}, нет строк`,
          rows.filter((row) => !own.includes(row)),
          [],
        )
        differ(`${table}, строк`, own.length, rows.length)
      }
      return problems
    } finally {
      await drop(base)
    }
  }

  it.each(chunksOf(part, MAX_POINTS).map(({ chunk }) => chunk))(
    'обрывы, часть %i: продолжение даёт то же, что загрузка без обрыва',
    async (chunk) => {
      const own = chunksOf(part, points.length).find((c) => c.chunk === chunk)?.points ?? []
      const problems = await Promise.all(own.map(tryPoint))
      expect(problems.flat()).toEqual([])
    },
    120_000,
  )
}
