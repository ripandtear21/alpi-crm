import { randomBytes } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDb, type Database, migrateToLatest, withProject } from '@alpi/db'
import { startTestDatabase, type TestDatabase } from '@alpi/db/testing'
import { type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { runPipedriveSyncCli } from '../cli/pipedrive-sync.ts'
import { readList } from './archive.ts'
import { createLoadContext, entityDef, LOAD_MAX_PAGES } from './entities.ts'
import { LoadError, withDryRun, withLoadLock } from './load.ts'
import {
  ACTIVITIES,
  DEAL_PRODUCTS,
  DEALS,
  deal,
  fakeLoadPipedrive,
  LOAD_PERSONAL,
  LOAD_TOKEN,
  NOTES,
  ORGANIZATIONS,
  PERSONS,
  person,
} from './load-fake.ts'

// Первичная загрузка (тикет crm-pipedrive-sync/15) целиком через команду `pipedrive-sync load`:
// настоящий PostgreSQL, роль приложения и служебная роль, поддельный Pipedrive (load-fake.ts).
// Тесты идут по порядку и продолжают состояние базы и папки архива.

const NOW = new Date('2026-12-14T09:00:00Z')

let testDb: TestDatabase
let owner: Kysely<Database>
let ownerUrl: string
let appUrl: string
let archive: string
let alpi: string
let franch: string
let other: string
/** Контакт проекта «other» (не из --project); ссылку Pipedrive ему даёт один тест. */
let otherContact: string

async function newProject(code: string): Promise<string> {
  const { id } = await owner
    .insertInto('project')
    .values({ code, name: code })
    .returning('id')
    .executeTakeFirstOrThrow()
  return id
}

beforeAll(async () => {
  testDb = await startTestDatabase()
  ownerUrl = testDb.connectionString
  owner = createDb(ownerUrl)
  await migrateToLatest(owner)
  const password = randomBytes(16).toString('hex')
  await sql`create role load_app login password ${sql.lit(password)} in role alpi_app`.execute(
    owner,
  )
  const url = new URL(ownerUrl)
  url.username = 'load_app'
  url.password = password
  appUrl = url.href
  archive = mkdtempSync(join(tmpdir(), 'pipedrive-load-'))
  alpi = await newProject('alpi')
  franch = await newProject('franch')
  other = await newProject('other')
  const contact = await owner
    .insertInto('contact')
    .values({ project_id: other, first_name: 'Своя', last_name: 'Копія' })
    .returning('id')
    .executeTakeFirstOrThrow()
  otherContact = contact.id
})

afterAll(async () => {
  await owner?.destroy()
  await testDb?.stop()
})

async function cli(args: string[], fake = fakeLoadPipedrive()) {
  const lines: string[] = []
  const errors: string[] = []
  /** Весь вывод в том порядке, в каком он идёт на экран. */
  const screen: string[] = []
  const exit = await runPipedriveSyncCli(args, {
    env: {
      PIPEDRIVE_API_TOKEN: LOAD_TOKEN,
      DATABASE_URL: appUrl,
      MIGRATION_DATABASE_URL: ownerUrl,
      PIPEDRIVE_SYNC_ARCHIVE_DIR: archive,
    },
    cwd: archive,
    out: {
      log: (m) => screen.push(m) && lines.push(m),
      error: (m) => screen.push(m) && errors.push(m),
    },
    fetch: fake.fetch,
    now: () => NOW,
    sleep: async () => {},
  })
  return { exit, lines, errors, screen, fake, output: [...lines, ...errors].join('\n') }
}

const load = (args: string[] = [], fake = fakeLoadPipedrive()) =>
  cli(['load', '--project', `alpi=${alpi}`, '--project', `franch=${franch}`, ...args], fake)

/** Число строк каждой таблицы схемы public. */
async function rowCounts(): Promise<Record<string, number>> {
  const tables = await owner
    .selectFrom('information_schema.tables' as never)
    .select('table_name as name' as never)
    .where('table_schema' as never, '=', 'public' as never)
    .where('table_type' as never, '=', 'BASE TABLE' as never)
    .execute()
  const counts: Record<string, number> = {}
  for (const { name } of tables as { name: string }[]) {
    const { rows } = await sql<{
      n: number
    }>`select count(*)::int as n from ${sql.table(name)}`.execute(owner)
    counts[name] = rows[0]?.n ?? 0
  }
  return counts
}

/** Строк в таблице сделок по статистике базы и когда её собрали командой, а не автоочисткой. */
async function dealStatistics() {
  const { rows } = await sql<{ tuples: number; collected: string | null }>`
    select c.reltuples::int as tuples, s.last_analyze::text as collected
    from pg_class c join pg_stat_user_tables s on s.relid = c.oid
    where c.oid = 'public.deal'::regclass
  `.execute(owner)
  return rows[0]
}

/** Строки сущности CRM со ссылкой Pipedrive в проекте. */
async function linked(projectId: string, entityType: string): Promise<string[]> {
  const rows = await owner
    .selectFrom('external_link')
    .select('external_id')
    .where('project_id', '=', projectId)
    .where('entity_type', '=', entityType)
    .where('source', '=', 'pipedrive')
    .orderBy('external_id')
    .execute()
  return rows.map((r) => r.external_id)
}

async function openIssues(code: string) {
  return owner
    .selectFrom('pipedrive_issue')
    .select(['entity', 'pipedrive_id', 'project_id'])
    .where('code', '=', code)
    .where('resolved_at', 'is', null)
    .execute()
}

async function mirror(projectId: string): Promise<boolean> {
  const row = await owner
    .selectFrom('project')
    .select('pipedrive_mirror')
    .where('id', '=', projectId)
    .executeTakeFirstOrThrow()
  return row.pipedrive_mirror
}

describe('pipedrive-sync route', () => {
  it('route set и route list — маршруты воронок ролью приложения', async () => {
    expect((await cli(['route', 'set', '1', 'alpi'])).exit).toBe(0)
    expect((await cli(['route', 'set', '2', 'franch'])).exit).toBe(0)
    const list = await cli(['route', 'list'])
    expect(list.exit).toBe(0)
    expect(list.lines.join('\n')).toBe('1\talpi\tpd-1\n2\tfranch\tpd-2')
    const wrong = await cli(['route', 'set', 'x'])
    expect(wrong.exit).toBe(2)
  })
})

describe('pipedrive-sync load', () => {
  it('маршрут в проект не из --project — загрузка не начинается, ни одного запроса', async () => {
    expect((await cli(['route', 'set', '3', 'other'])).exit).toBe(0)
    const run = await load()
    expect(run.exit).toBe(1)
    expect(run.output).toContain('Маршрут воронки 3 ведёт в проект «other»')
    expect(run.fake.requests).toHaveLength(0)
    expect(await mirror(alpi)).toBe(false)
    await owner.deleteFrom('pipedrive_route').where('pipedrive_pipeline_id', '=', 3).execute()
  })

  it('ссылка Pipedrive в проекте не из --project — загрузка не начинается: задачи и заметки ушли бы туда', async () => {
    // Копия персоны 930 в «other»: задача или заметка этой персоны без сделки пошла бы в «other».
    await owner
      .insertInto('external_link')
      .values({
        project_id: other,
        entity_type: 'contact',
        entity_id: otherContact,
        source: 'pipedrive',
        external_id: '930',
      })
      .execute()
    const run = await load()
    expect(run.exit).toBe(1)
    expect(run.output).toContain('В проектах не из --project есть записи из Pipedrive («other»)')
    expect(run.fake.requests).toHaveLength(0)
    expect(await mirror(alpi)).toBe(false)
    await owner.deleteFrom('external_link').where('project_id', '=', other).execute()
  })

  it('--from-archive с опечаткой — ошибка до записи, зеркало не включено, запросов нет', async () => {
    const run = await load(['--from-archive', '2030-01-01'])
    expect(run.exit).toBe(1)
    expect(run.output).toContain('Папки архива «2030-01-01» нет')
    expect(run.fake.requests).toHaveLength(0)
    expect(await mirror(alpi)).toBe(false)
    expect(await mirror(franch)).toBe(false)
  })

  it('выгрузка оборвалась — зеркало не включено', async () => {
    const run = await load([], fakeLoadPipedrive({ failPath: '/v1/users' }))
    expect(run.exit).toBe(1)
    expect(run.output).toContain('Pipedrive ответил 500 на GET /users')
    expect(await mirror(alpi)).toBe(false)
    // Дальше тесты начинают с чистого архива: папка этого запуска и его состояние убираются.
    await owner.deleteFrom('pipedrive_cursor').where('entity', '=', 'load').execute()
    rmSync(join(archive, '2026-12-14'), { recursive: true })
  })

  it('--dry-run: в базе ничего не изменилось, зеркало не включено, итог есть', async () => {
    const before = await rowCounts()
    const run = await load(['--dry-run'])
    expect(run.errors).toEqual([])
    expect(run.exit).toBe(0)
    expect(await rowCounts()).toEqual(before)
    expect(await mirror(alpi)).toBe(false)
    expect(await mirror(franch)).toBe(false)
    expect(run.output).toContain('Проверка --dry-run: всё записанное откатилось')
    // В базе ничего нового: статистику собирать незачем.
    expect((await dealStatistics())?.collected).toBeNull()
    // Итог посчитан внутри транзакции: записанное видно, хотя потом откатилось.
    expect(run.output).toContain('Сделки: Pipedrive 50, CRM 50')
    const report = readFileSync(join(archive, 'load-2026-12-14.md'), 'utf8')
    expect(report).toContain('Режим: проверка `--dry-run`')
    expect(report).toContain('| deal | 50 |')
  })

  it('load в два пустых проекта: все сущности на месте, проекты в зеркале, итог = числам Pipedrive', async () => {
    const run = await load()
    expect(run.errors).toEqual([])
    expect(run.exit).toBe(0)
    expect(await mirror(alpi)).toBe(true)
    expect(await mirror(franch)).toBe(true)
    expect(await mirror(other)).toBe(false)

    const alpiDeals = DEALS.filter((d) => d.pipeline_id === 1).map((d) => String(d.id))
    const franchDeals = DEALS.filter((d) => d.pipeline_id === 2).map((d) => String(d.id))
    expect(await linked(alpi, 'deal')).toEqual(alpiDeals.sort())
    expect(await linked(franch, 'deal')).toEqual(franchDeals.sort())
    // Персона — в проекте своих сделок: нечётные 901… — ALPI, чётные — «Франч».
    const persons = PERSONS.map((p) => p.id)
    expect(await linked(alpi, 'contact')).toEqual(
      persons
        .filter((id) => id % 2 === 1)
        .map(String)
        .sort(),
    )
    expect(await linked(franch, 'contact')).toEqual(
      persons
        .filter((id) => id % 2 === 0)
        .map(String)
        .sort(),
    )
    expect(await linked(alpi, 'organization')).toEqual(['801', '803', '805'])
    expect(await linked(franch, 'organization')).toEqual(['802', '804'])
    expect(
      [...(await linked(alpi, 'deal_product')), ...(await linked(franch, 'deal_product'))].sort(),
    ).toEqual(DEAL_PRODUCTS.map((p) => String(p.id)).sort())
    const tasks = [...(await linked(alpi, 'task')), ...(await linked(franch, 'task'))]
    expect(tasks).toHaveLength(20)
    const notes = [...(await linked(alpi, 'note')), ...(await linked(franch, 'note'))]
    expect(notes.sort()).toEqual(NOTES.map((n) => String(n.id)).sort())
    // Тип задачи найден по key_string из /v1/activityTypes (долг тикета 15).
    const untyped = await owner
      .selectFrom('task')
      .select('id')
      .where('type_id', 'is', null)
      .execute()
    expect(untyped).toEqual([])
    expect(await openIssues('PENDING_LINK')).toEqual([])

    // Проект не из --project не тронут.
    for (const type of ['organization', 'contact', 'deal', 'task', 'note']) {
      expect(await linked(other, type)).toEqual([])
    }

    // Итог: числа Pipedrive и CRM совпадают по каждой воронке, этапу и валюте.
    expect(run.output).toContain('Сделки: Pipedrive 50, CRM 50')
    const report = readFileSync(join(archive, 'load-2026-12-14-2.md'), 'utf8')
    const rows = report
      .split('\n')
      .filter((l) => /^\| [12] \| \d+ \| (UAH|EUR) \|/.test(l))
      .map((l) => l.split('|').map((c) => c.trim()))
    expect(rows.length).toBeGreaterThan(0)
    for (const r of rows) {
      expect(r[4]).toBe(r[6])
      expect(r[5]).toBe(r[7])
    }
    const total = rows.reduce((s, r) => s + Number(r[5]), 0)
    expect(total).toBe(DEALS.reduce((s, d) => s + d.value, 0))
    expect(report).toContain('| organization | 5 |')
    expect(report).toContain('| contact | 30 |')
    expect(report).toContain('| task | 20 |')
    expect(report).toContain('| note | 15 |')

    // Список сделок — с products_count, товары спрашиваются только у сделок с товарами.
    const dealLists = run.fake.requests.filter((r) => r.path === '/api/v2/deals')
    expect(dealLists.length).toBeGreaterThan(0)
    for (const r of dealLists)
      expect(r.query.get('include_fields')).toBe('products_count,participants_count')
    const productRequests = run.fake.requests.filter((r) => r.path === '/api/v2/deals/products')
    expect(productRequests.map((r) => r.query.get('deal_ids'))).toEqual([
      '1001,1002,1003,1004,1005',
    ])
  })

  it('после load статистика базы свежая', async () => {
    expect(await dealStatistics()).toEqual({ tuples: DEALS.length, collected: expect.any(String) })
  })

  it('событий CRM нет: webhook_event и change_log пусты', async () => {
    const events = await owner.selectFrom('webhook_event').select('id').execute()
    expect(events).toEqual([])
    const changes = await owner.selectFrom('change_log').select('id').execute()
    expect(changes).toEqual([])
  })

  it('архив: папка 0700, файлы 0600, токена нет; итог без персональных данных', async () => {
    const dir = join(archive, '2026-12-14-2')
    expect(statSync(dir).mode & 0o777).toBe(0o700)
    const files = readdirSync(dir)
    expect(files).toContain('deals.jsonl')
    expect(files).toContain('notes.jsonl')
    expect(files.some((f) => f.endsWith('.tmp'))).toBe(false)
    for (const file of files) {
      const path = join(dir, file)
      expect(statSync(path).mode & 0o777).toBe(0o600)
      expect(readFileSync(path, 'utf8')).not.toContain(LOAD_TOKEN)
    }
    // Заметка с токеном в тексте попала в архив с *** вместо него.
    expect(readFileSync(join(dir, 'notes.jsonl'), 'utf8')).toContain('Таємна нотатка ***')
    const reportPath = join(archive, 'load-2026-12-14-2.md')
    expect(statSync(reportPath).mode & 0o777).toBe(0o600)
    const report = readFileSync(reportPath, 'utf8')
    const run = await load(['--dry-run'])
    for (const text of [report, run.output]) {
      expect(text).not.toContain(LOAD_TOKEN)
      for (const value of LOAD_PERSONAL) expect(text).not.toContain(value)
    }
  })

  it('второй load — числа строк во всех таблицах не меняются', async () => {
    const before = await rowCounts()
    const run = await load()
    expect(run.errors).toEqual([])
    expect(run.exit).toBe(0)
    expect(await rowCounts()).toEqual(before)
  })

  it('обрыв после сделок: следующий запуск продолжает с задач и не перечитывает сделки', async () => {
    const before = await rowCounts()
    const broken = await load([], fakeLoadPipedrive({ failPath: '/api/v2/activities' }))
    expect(broken.exit).toBe(1)
    expect(broken.output).toContain(
      'Загрузка остановлена: Pipedrive ответил 500 на GET /api/v2/activities',
    )
    expect(broken.output).toContain('продолжит загрузку с места остановки')
    expect(broken.fake.requests.some((r) => r.path === '/api/v2/deals')).toBe(true)

    const resumed = await load()
    expect(resumed.errors).toEqual([])
    expect(resumed.exit).toBe(0)
    expect(resumed.output).toContain('Продолжение загрузки')
    const paths = resumed.fake.requests.map((r) => r.path)
    expect(paths.slice(0, 2)).toEqual(['/v1/users/me', '/api/v2/activities'])
    expect(paths).not.toContain('/api/v2/deals')
    expect(paths).not.toContain('/api/v2/persons')
    expect(paths).not.toContain('/v1/users')
    expect(await rowCounts()).toEqual(before)
  })

  it('сделка идёт раньше своего контакта: досвязывание дочитывает контакт, сделка связана, PENDING_LINK нет', async () => {
    // Персона 999 создана в Pipedrive, пока шла выгрузка: в списке её нет, по id она есть.
    const late = {
      extraDeals: [
        deal(51, {
          person_id: 999,
          status: 'open',
          lost_reason: null,
          lost_time: null,
          close_time: null,
        }),
      ],
      latePersons: [person(999, { org_id: null })],
    }
    const broken = await load([], fakeLoadPipedrive({ ...late, failPath: '/api/v2/persons/999' }))
    expect(broken.exit).toBe(1)
    expect(broken.output).toContain('Pipedrive ответил 500 на GET /api/v2/persons/999')
    expect(await openIssues('PENDING_LINK')).toEqual([
      { entity: 'deal', pipedrive_id: '1051', project_id: alpi },
    ])

    // Маршрут добавили посреди загрузки: команда не продолжает и не обещает продолжить так же.
    expect((await cli(['route', 'set', '3', 'alpi'])).exit).toBe(0)
    const refused = await load([], fakeLoadPipedrive(late))
    expect(refused.exit).toBe(1)
    expect(refused.errors).toEqual([
      expect.stringContaining('воронка 3: было «без маршрута», стало «alpi, код pd-3»'),
    ])
    expect(refused.fake.requests).toEqual([])
    expect((await cli(['route', 'unset', '3'])).exit).toBe(0)

    // Следующий запуск: всё уже в архиве и записано — только досвязывание.
    const resumed = await load([], fakeLoadPipedrive(late))
    expect(resumed.errors).toEqual([])
    expect(resumed.exit).toBe(0)
    expect(resumed.fake.requests.map((r) => r.path)).toEqual([
      '/v1/users/me',
      '/api/v2/persons/999',
    ])
    expect(resumed.output).toContain('deal: в архиве 51; записано в прошлом запуске')
    expect(resumed.output).toContain('Досвязывание: проходов 1, дочитано 1, не найдено 0')
    expect(await openIssues('PENDING_LINK')).toEqual([])
    const linkedDeal = await withProject(owner, alpi, (trx) =>
      trx
        .selectFrom('deal')
        .innerJoin('external_link as dl', (j) =>
          j.on('dl.entity_type', '=', 'deal').on(sql<boolean>`dl.entity_id = deal.id::text`),
        )
        .innerJoin('external_link as cl', (j) =>
          j
            .on('cl.entity_type', '=', 'contact')
            .on(sql<boolean>`cl.entity_id = deal.primary_contact_id::text`),
        )
        .select(['dl.external_id as deal', 'cl.external_id as contact'])
        .where('dl.external_id', '=', '1051')
        .execute(),
    )
    expect(linkedDeal).toEqual([{ deal: '1051', contact: '999' }])
  })

  it('во время выгрузки завели персону, сделку, задачу и заметку: сделка — проход 1, персона — проход 2, задача и заметка связаны', async () => {
    // Сделки 1053 и персоны 996 нет в списках, задача и заметка сделки — есть (выгружены позже).
    const late = deal(53, {
      person_id: 996,
      status: 'open',
      lost_reason: null,
      lost_time: null,
      close_time: null,
    })
    const run = await load(
      [],
      fakeLoadPipedrive({
        lateDeals: [late],
        latePersons: [person(996, { org_id: null })],
        extraActivities: [{ ...ACTIVITIES[0], id: 3999, deal_id: 1053 }],
        extraNotes: [{ ...NOTES[1], id: 4999, deal_id: 1053 }],
      }),
    )
    expect(run.errors).toEqual([])
    expect(run.exit).toBe(0)
    expect(run.output).toContain('Досвязывание: проходов 2, дочитано 2, не найдено 0')
    expect(await openIssues('PENDING_LINK')).toEqual([])
    expect(await linked(alpi, 'deal')).toContain('1053')
    expect(await linked(alpi, 'task')).toContain('3999')
    expect(await linked(alpi, 'note')).toContain('4999')
  })

  it('досвязывание: записи нет в Pipedrive (404) — один запрос за запуск, не найдено 1, проход 1', async () => {
    // Персоны 998 нет ни в списке, ни по id: её удалили в Pipedrive, пока шла выгрузка.
    const gone = {
      extraDeals: [
        deal(52, {
          person_id: 998,
          status: 'open',
          lost_reason: null,
          lost_time: null,
          close_time: null,
        }),
      ],
    }
    const run = await load([], fakeLoadPipedrive(gone))
    // Контакт открытой сделки не найден, она не записана — данные неполные, код 1.
    expect(run.errors).toEqual([
      expect.stringMatching(/^Не записано, deals: PENDING_LINK — 1 \(id 1052\)\. /),
    ])
    expect(run.exit).toBe(1)
    // Остальное записано: статистика нужна и такой загрузке. Она — после отчёта, итога и потерь.
    const at = (text: string) => run.screen.findIndex((line) => line.includes(text))
    expect(at('Итог: ')).toBeGreaterThan(-1)
    expect(at('Сделки: Pipedrive')).toBeGreaterThan(at('Итог: '))
    expect(at('Не записано, deals')).toBeGreaterThan(at('Сделки: Pipedrive'))
    expect(at('Собираю статистику базы')).toBeGreaterThan(at('Не записано, deals'))
    expect(run.screen.at(-1)).toMatch(/^Статистика базы собрана за /)
    const byId = run.fake.requests.filter((r) => /^\/api\/v2\/persons\/\d+$/.test(r.path))
    // 996 и 999 живы в CRM, а в списке их нет: загрузка проверяет их по id (тикет 39).
    const unlisted = ['/api/v2/persons/996', '/api/v2/persons/999']
    expect(byId.map((r) => r.path)).toEqual([...unlisted, '/api/v2/persons/998'])
    expect(run.output).toContain('Досвязывание: проходов 1, дочитано 0, не найдено 1')
    expect(await openIssues('PENDING_LINK')).toEqual([
      { entity: 'deal', pipedrive_id: '1052', project_id: franch },
    ])

    // Сделка 1054 дочитана на проходе 1, её персона — на 2, проход 3 ничего не дочитал; 998 — один раз.
    const twoPasses = await load(
      [],
      fakeLoadPipedrive({
        ...gone,
        lateDeals: [
          deal(54, {
            person_id: 995,
            status: 'open',
            lost_reason: null,
            lost_time: null,
            close_time: null,
          }),
        ],
        latePersons: [person(995, { org_id: null })],
        extraActivities: [{ ...ACTIVITIES[0], id: 3998, deal_id: 1054 }],
      }),
    )
    expect(twoPasses.errors).toHaveLength(1)
    expect(twoPasses.exit).toBe(1)
    const again = twoPasses.fake.requests.filter((r) => /^\/api\/v2\/persons\/\d+$/.test(r.path))
    expect(again.map((r) => r.path).sort()).toEqual(
      ['/api/v2/persons/995', '/api/v2/persons/998', ...unlisted].sort(),
    )
    expect(twoPasses.output).toContain('Досвязывание: проходов 3, дочитано 2, не найдено 1')
    expect(await openIssues('PENDING_LINK')).toEqual([
      { entity: 'deal', pipedrive_id: '1052', project_id: franch },
    ])
  })

  /** Запросы, кроме чтения по id: копии CRM, которых в архиве нет, загрузка проверяет по одной. */
  const listed = (run: Awaited<ReturnType<typeof load>>) =>
    run.fake.requests
      .map((r) => r.path)
      .filter((path) => !/\/\d+$/.test(path) && path !== '/v1/users/me')

  it('задача pg-boss проекта в очереди — запись не начинается, архив остаётся для повтора', async () => {
    await sql`select pgboss.create_queue('bulk-job', '{"policy":"standard"}'::jsonb)`.execute(owner)
    const { id } = (await owner
      .insertInto('pgboss.job' as never)
      .values({
        name: 'bulk-job',
        data: JSON.stringify({ projectId: franch, bulkJobId: 'x' }),
      } as never)
      .returning('id' as never)
      .executeTakeFirstOrThrow()) as { id: string }
    const before = await rowCounts()
    const run = await load()
    expect(run.exit).toBe(1)
    expect(run.output).toContain('В очереди 1 фоновых задач проектов')
    expect(run.output).not.toContain('Запись: user')
    expect(await rowCounts()).toEqual(before)
    // Законченная задача загрузке не мешает; повтор продолжает с записи — архив уже выгружен.
    await sql`update pgboss.job set state = 'completed' where id = ${id}`.execute(owner)
    const after = await load(['--dry-run'])
    expect(after.exit).toBe(0)
    expect(after.output).toContain('Продолжение загрузки')
    expect(listed(after)).toEqual([])
  })

  it('--from-archive: пишет из папки архива без запросов к спискам; путь вне архива — код 2', async () => {
    const outside = await load(['--from-archive', '../2026-12-14'])
    expect(outside.exit).toBe(2)
    expect(outside.fake.requests).toHaveLength(0)
    const before = await rowCounts()
    const run = await load(['--from-archive', '2026-12-14-2'])
    expect(run.errors).toEqual([])
    expect(run.exit).toBe(0)
    expect(listed(run)).toEqual([])
    expect(await rowCounts()).toEqual(before)
  })

  it('вторая загрузка одновременно с первой не начинается', async () => {
    await owner.connection().execute(async (conn) => {
      await sql`select pg_advisory_lock(hashtext('alpi.pipedrive-sync.load'))`.execute(conn)
      try {
        const run = await load(['--dry-run'])
        expect(run.exit).toBe(1)
        expect(run.output).toContain('Загрузка уже идёт в другом процессе')
        expect(run.fake.requests).toHaveLength(0)
      } finally {
        await sql`select pg_advisory_unlock(hashtext('alpi.pipedrive-sync.load'))`.execute(conn)
      }
    })
  })

  it('курсор опроса: last_update_time каждой сущности — наибольший update_time архива', async () => {
    const rows = await owner
      .selectFrom('pipedrive_cursor')
      .select(['entity', 'last_update_time', 'backfill_state'])
      .orderBy('entity')
      .execute()
    const time = (entity: string) => rows.find((r) => r.entity === entity)?.last_update_time
    expect(new Date(String(time('deal'))).toISOString()).toBe('2025-04-02T09:30:00.000Z')
    expect(new Date(String(time('task'))).toISOString()).toBe('2025-05-03T10:45:00.000Z')
    expect(new Date(String(time('note'))).toISOString()).toBe('2025-05-03T10:45:00.000Z')
    expect(new Date(String(time('organization'))).toISOString()).toBe(
      ORGANIZATIONS[0]?.update_time.replace('Z', '.000Z'),
    )
    expect(rows.find((r) => r.entity === 'load')?.backfill_state).toBeNull()
  })

  it('заметок больше 1000 страниц v1 — список выгружен целиком, предел клиента не останавливает', async () => {
    const run = await load(
      ['--dry-run', '--entities', 'note'],
      fakeLoadPipedrive({ notePages: 1001 }),
    )
    expect(run.errors).toEqual([])
    expect(run.exit).toBe(0)
    const asked = run.fake.requests.filter((r) => r.path === '/v1/notes')
    expect(asked.filter((r) => !r.query.has('updated_since'))).toHaveLength(1001)
    // И один — за изменёнными, пока список читали (тикет 49).
    expect(asked).toHaveLength(1002)
    expect(run.output).toContain('note: в архиве 1001')

    // Pipedrive, который всё время отвечает «есть ещё», останавливается на LOAD_MAX_PAGES.
    const endless = await load(
      ['--dry-run', '--entities', 'note'],
      fakeLoadPipedrive({ notePages: LOAD_MAX_PAGES + 1 }),
    )
    expect(endless.exit).toBe(1)
    expect(endless.output).toContain('Слишком много страниц: GET /v1/notes')
    expect(endless.fake.requests.filter((r) => r.path === '/v1/notes')).toHaveLength(LOAD_MAX_PAGES)
  })
})

describe('статистика базы собралась не вся', () => {
  it('код выхода и итог load прежние, в выводе — таблица и код ошибки без её текста', async () => {
    const healthy = await load()
    expect(healthy.output).toContain('Статистика базы собрана за ')
    // ANALYZE считает выражение индекса и падает вместе с его функцией.
    const brokenKey = (body: string) =>
      sql`create or replace function broken_key(int) returns int immutable language plpgsql
        as ${sql.lit(`begin ${body}; end`)}`.execute(owner)
    await brokenKey('return $1')
    await sql`create table broken as select 1 as v`.execute(owner)
    await sql`create index on broken (broken_key(v))`.execute(owner)
    await brokenKey("raise exception 'вигадана помилка'")
    const run = await load()
    await sql`drop table broken`.execute(owner)
    expect(run.output).toContain('Не собрана: broken (ошибка базы P0001). ')
    expect(run.output).not.toContain('вигадана помилка')
    expect(run.exit).toBe(healthy.exit)
    expect(run.errors).toEqual(healthy.errors)
    expect(run.output).toContain('Сделки: Pipedrive 50')
  })
})

describe('запись только в проекты загрузки и --dry-run изнутри', () => {
  let appDb: Kysely<Database>
  beforeAll(() => {
    appDb = createDb(appUrl)
  })
  afterAll(async () => {
    await appDb?.destroy()
  })

  it('сделка воронки, чей маршрут ведёт не в проект загрузки, не пишется (outside)', async () => {
    // Только ALPI — проект загрузки; «Франч» вне её, хотя маршрут воронки 2 ведёт туда.
    const result = await withDryRun(appDb, (dry) =>
      entityDef('deal').write(
        createLoadContext(dry, new Set([alpi]), (name) => readList(archive, '2026-12-14-2', name)),
      ),
    )
    expect(result.outcomes.outside).toBe(DEALS.filter((d) => d.pipeline_id === 2).length)
    expect(result.outcomes.unchanged).toBe(DEALS.filter((d) => d.pipeline_id === 1).length)
  })

  it('копия контакта в проекте вне загрузки не пишется (outside)', async () => {
    // Только ALPI — проект загрузки; чётные персоны живут во «Франче» (их сделки там).
    const result = await withDryRun(appDb, (dry) =>
      entityDef('contact').write(
        createLoadContext(dry, new Set([alpi]), (name) => readList(archive, '2026-12-14-2', name)),
      ),
    )
    expect(result.outcomes.outside).toBe(PERSONS.filter((p) => p.id % 2 === 0).length)
    expect(result.failed).toEqual([])
  })

  it('соединение блокировки оборвалось за время загрузки — результат и ошибка загрузки не теряются', async () => {
    const killLock = () =>
      sql`
        select pg_terminate_backend(pid) from pg_locks
        where locktype = 'advisory' and granted and pid <> pg_backend_pid()
      `.execute(owner)
    // Каждая загрузка — свой процесс CLI и своё подключение служебной роли.
    const withService = async <T>(fn: (serviceDb: Kysely<Database>) => Promise<T>) => {
      const serviceDb = createDb(ownerUrl)
      try {
        return await fn(serviceDb)
      } finally {
        await serviceDb.destroy()
      }
    }
    const done = await withService((serviceDb) =>
      withLoadLock(serviceDb, async () => {
        await killLock()
        return 'итог'
      }),
    )
    expect(done).toBe('итог')
    const failed = await withService((serviceDb) =>
      withLoadLock(serviceDb, async () => {
        await killLock()
        throw new LoadError('исходная ошибка')
      }),
    ).catch((error: unknown) => error)
    expect(failed).toBeInstanceOf(LoadError)
    expect((failed as Error).message).toBe('исходная ошибка')
  })

  it('--dry-run: после транзакции модуля проект и флаг синхронизации сброшены, всё откатывается', async () => {
    const seen = await withDryRun(appDb, async (dry) => {
      await withProject(dry, alpi, async (trx) => {
        await sql`select set_config('app.sync_source', 'pipedrive', true)`.execute(trx)
        await trx
          .insertInto('contact')
          .values({ project_id: alpi, first_name: 'Тимчасова', last_name: 'Особа' })
          .execute()
      })
      const { rows } = await sql<{ project: string | null; source: string | null }>`
        select current_setting('app.project_id', true) as project,
          current_setting('app.sync_source', true) as source
      `.execute(dry)
      return rows[0]
    })
    expect(seen?.project ?? '').toBe('')
    expect(seen?.source ?? '').toBe('')
    const left = await owner
      .selectFrom('contact')
      .select('id')
      .where('first_name', '=', 'Тимчасова')
      .execute()
    expect(left).toEqual([])
  })
})
