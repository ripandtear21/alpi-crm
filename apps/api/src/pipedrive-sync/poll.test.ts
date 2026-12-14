import { randomBytes } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDb, type Database, migrateToLatest } from '@alpi/db'
import { startTestDatabase, type TestDatabase } from '@alpi/db/testing'
import { type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { runPipedriveSyncCli } from '../cli/pipedrive-sync.ts'
import {
  createPipedriveClient,
  PipedriveBlocked,
  PipedriveError,
  PipedriveUnavailable,
} from '../pipedrive-filters/client.ts'
import { purgeProjectTrash } from '../trash/purge.ts'
import { TRASH_PURGERS } from '../trash/purgers.ts'
import { trySyncLock } from './context.ts'
import { guardRepeatedPages, LOAD_MAX_PAGES } from './entities.ts'
import { deal, LOAD_TOKEN } from './load-fake.ts'
import {
  oneRecord,
  PIPEDRIVE_QUEUES,
  type PollResult,
  pipedriveEndsPass,
  requestRefresh,
  runPoll,
  runRefresh,
  runSyncJob,
  SyncBusy,
  type SyncOptions,
} from './poll.ts'
import { fakeSyncPipedrive, type SyncFake } from './sync-fake.ts'

// Опрос изменений Pipedrive (тикет crm-pipedrive-sync/16): настоящий PostgreSQL, первичная
// загрузка командой `pipedrive-sync load`, затем опросы ролью приложения против изменяемого
// поддельного Pipedrive (sync-fake.ts). Данные выдуманные. Тесты идут по порядку и продолжают
// состояние базы и фейка.

const NOW = new Date('2026-12-14T09:00:00Z')
const T4 = '2026-01-10T10:00:00Z'
const T5 = '2026-02-10T10:00:00Z'
const T6 = '2026-03-10T10:00:00Z'
const T7 = '2026-04-10T10:00:00Z'
const T8 = '2026-05-10T10:00:00Z'
const T9 = '2026-06-10T10:00:00Z'
const T10 = '2026-07-10T10:00:00Z'

let testDb: TestDatabase
let owner: Kysely<Database>
let app: Kysely<Database>
let ownerUrl: string
let appUrl: string
let archive: string
let alpi: string
let franch: string
let fake: SyncFake
const logs: string[] = []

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
  await sql`create role poll_app login password ${sql.lit(password)} in role alpi_app`.execute(
    owner,
  )
  const url = new URL(ownerUrl)
  url.username = 'poll_app'
  url.password = password
  appUrl = url.href
  app = createDb(appUrl)
  archive = mkdtempSync(join(tmpdir(), 'pipedrive-poll-'))
  alpi = await newProject('alpi')
  franch = await newProject('franch')
  fake = fakeSyncPipedrive()
})

afterAll(async () => {
  await app?.destroy()
  await owner?.destroy()
  await testDb?.stop()
})

async function cli(args: string[]) {
  const lines: string[] = []
  const exit = await runPipedriveSyncCli(args, {
    env: {
      PIPEDRIVE_API_TOKEN: LOAD_TOKEN,
      DATABASE_URL: appUrl,
      MIGRATION_DATABASE_URL: ownerUrl,
      PIPEDRIVE_SYNC_ARCHIVE_DIR: archive,
    },
    cwd: archive,
    out: { log: (m) => lines.push(m), error: (m) => lines.push(m) },
    fetch: fake.fetch,
    now: () => NOW,
    sleep: async () => {},
  })
  return { exit, output: lines.join('\n') }
}

/** Параметры опроса: новый клиент на каждый запуск (свой счёт расхода, как у задачи pg-boss). */
function options(): SyncOptions {
  return {
    db: app,
    client: guardRepeatedPages(
      createPipedriveClient({
        token: LOAD_TOKEN,
        fetch: fake.fetch,
        sleep: async () => {},
        now: () => NOW.getTime(),
        maxPages: LOAD_MAX_PAGES,
      }),
    ),
    now: () => NOW,
    log: (m) => logs.push(m),
  }
}

/** Сделка Pipedrive №`n` в фейке (load-fake.ts, `deal`) с изменениями `extra`. */
function setDeal(n: number, extra: Record<string, unknown>) {
  fake.state.deals.set(1000 + n, deal(n, extra))
}

type Linked = 'deal' | 'task' | 'note' | 'contact' | 'organization' | 'deal_product'

/** Копия записи Pipedrive в проекте (по ссылке), служебной ролью; нет — null. */
async function copy(entity: Linked, projectId: string, pipedriveId: number) {
  const { rows } = await sql<Record<string, unknown>>`
    select t.* from external_link l join ${sql.table(entity)} t on t.id::text = l.entity_id
    where l.project_id = ${projectId} and l.entity_type = ${entity} and l.source = 'pipedrive'
      and l.external_id = ${String(pipedriveId)}
  `.execute(owner)
  return rows[0] ?? null
}

async function cursor(entity: string): Promise<string | null> {
  const row = await owner
    .selectFrom('pipedrive_cursor')
    .select('last_update_time')
    .where('entity', '=', entity)
    .executeTakeFirst()
  return row?.last_update_time ? new Date(row.last_update_time).toISOString() : null
}

async function cursors() {
  const rows = await owner
    .selectFrom('pipedrive_cursor')
    .select(['entity', 'last_update_time'])
    .orderBy('entity')
    .execute()
  return rows.map((r) => [r.entity, r.last_update_time && new Date(r.last_update_time).getTime()])
}

/**
 * Столбцы, которые опрос без изменений меняет законно: `pipedrive_cursor.last_poll_at` — время
 * последнего опроса сущности.
 */
const VOLATILE: Readonly<Record<string, readonly string[]>> = {
  pipedrive_cursor: ['last_poll_at'],
}

/**
 * Что изменилось в базе: каждая таблица схемы public — число строк и md5 всех строк (без
 * столбцов VOLATILE). Тикет 16, ревью круга 1: справочники пишутся, только когда изменились.
 */
async function snapshot() {
  const { rows: tables } = await sql<{ name: string }>`
    select table_name as name from information_schema.tables
    where table_schema = 'public' and table_type = 'BASE TABLE'
    order by table_name
  `.execute(owner)
  const out: Record<string, unknown> = {}
  for (const { name } of tables) {
    const skip = sql`${`{${(VOLATILE[name] ?? []).join(',')}}`}::text[]`
    const { rows } = await sql<{ n: number; hash: string }>`
      select count(*)::int as n,
        md5(coalesce(string_agg(r, ',' order by r), '')) as hash
      from (select (to_jsonb(t) - ${skip})::text as r from ${sql.table(name)} t) s
    `.execute(owner)
    out[name] = rows[0]
  }
  return out
}

/** Исходы записи всех сущностей опроса: исход → сколько. */
function outcomes(result: PollResult, name: string): Record<string, number> {
  return result.entities.find((e) => e.name === name)?.result.outcomes ?? {}
}

async function openIssues(code: string) {
  return owner
    .selectFrom('pipedrive_issue')
    .select(['pipedrive_id', 'project_id'])
    .where('code', '=', code)
    .where('resolved_at', 'is', null)
    .orderBy('pipedrive_id')
    .execute()
}

async function inbox(entity: string, pipedriveId: number | string, metaId: string) {
  await owner
    .insertInto('pipedrive_inbox')
    .values({
      meta_id: metaId,
      entity,
      action: 'change',
      pipedrive_id: String(pipedriveId),
      received_at: NOW,
    })
    .execute()
}

describe('опрос Pipedrive', () => {
  it('без проекта в зеркале опрос ничего не читает и не пишет', async () => {
    expect((await cli(['route', 'set', '1', 'alpi'])).exit).toBe(0)
    expect((await cli(['route', 'set', '2', 'franch'])).exit).toBe(0)
    fake.mark()
    const result = await runPoll(options())
    expect(result.status).toBe('no-mirror')
    expect(fake.paths()).toEqual([])
    const refresh = await runRefresh(options(), { entity: 'deal', pipedriveId: 1001 })
    expect(refresh).toBe('no-mirror')
    expect(fake.paths()).toEqual([])
  })

  it('после первичной загрузки опрос идёт, а без изменений ничего не пишет', async () => {
    const load = await cli(['load', '--project', `alpi=${alpi}`, '--project', `franch=${franch}`])
    expect(load.exit, load.output).toBe(0)
    const before = await snapshot()
    const result = await runPoll(options())
    expect(result.status).toBe('done')
    expect(await snapshot()).toEqual(before)
  })

  it('изменённая сделка после опроса — в CRM, курсор сдвинулся; второй опрос ничего не пишет', async () => {
    setDeal(3, { title: 'Угода змінена', update_time: T4 })
    const first = await runPoll(options())
    expect(first.status).toBe('done')
    expect((await copy('deal', alpi, 1003))?.title).toBe('Угода змінена')
    expect(await cursor('deal')).toBe(T4.replace('Z', '.000Z'))

    const before = await snapshot()
    fake.mark()
    const second = await runPoll(options())
    expect(second.status).toBe('done')
    expect(await snapshot()).toEqual(before)
    // Pipedrive отдал только сделку не раньше курсора — она не новее копии.
    expect(outcomes(second, 'deal')).toEqual({ unchanged: 1 })
    const since = fake.requests
      .slice(-fake.paths().length)
      .find((r) => r.path === '/api/v2/deals')
      ?.query.get('updated_since')
    expect(since).toBe(T4)
  })

  it('событие со старым update_time после нового — CRM хранит новое', async () => {
    setDeal(5, { title: 'Нова версія', update_time: T5 })
    await runPoll(options())
    expect((await copy('deal', alpi, 1005))?.title).toBe('Нова версія')
    // Опоздавшее событие: Pipedrive (реплика) отдаёт по id прежнюю версию.
    setDeal(5, { title: 'Стара версія', update_time: T4 })
    await inbox('deal', 1005, 'meta-old-1005')
    const result = await runPoll(options())
    expect(result.inbox).toBe(1)
    expect((await copy('deal', alpi, 1005))?.title).toBe('Нова версія')
    // Перечитывание задачей pg-boss — то же.
    expect(await runRefresh(options(), { entity: 'deal', pipedriveId: 1005 })).toBe('written')
    expect((await copy('deal', alpi, 1005))?.title).toBe('Нова версія')
    setDeal(5, { title: 'Нова версія', update_time: T5 })
  })

  it('перечитанная задача пишется: типы задач в контексте до очереди и перечитывания', async () => {
    fake.state.activities.set(3005, {
      ...fake.state.activities.get(3005),
      subject: 'Задача змінена',
      update_time: T5,
    })
    expect(await runRefresh(options(), { entity: 'task', pipedriveId: 3005 })).toBe('written')
    expect((await copy('task', alpi, 3005))?.subject).toBe('Задача змінена')
    expect(await openIssues('PENDING_LINK')).toEqual([])
  })

  it('oneRecord: в failed — только ошибка Pipedrive с HTTP-кодом, кроме 401 и 429; остальное обрывает проход (общий предикат с историей сделок)', async () => {
    const http = (status: number) => new PipedriveError(`Pipedrive ответил ${status} на GET /x`)
    const ends = [
      new PipedriveBlocked('блокировка'),
      new PipedriveUnavailable('Pipedrive недоступен: GET /x'),
      http(401),
      http(429),
    ]
    for (const error of ends) expect(pipedriveEndsPass(error)).toBe(true)
    // Без HTTP-кода (не JSON, тот же курсор) предикат не обрывает — это решает вызывающий.
    const statusless = new PipedriveError('Pipedrive прислал не JSON: GET /x')
    expect(pipedriveEndsPass(statusless)).toBe(false)
    expect(pipedriveEndsPass(http(500))).toBe(false)
    expect(pipedriveEndsPass(new Error('база'))).toBe(false)

    const failed: Parameters<typeof oneRecord>[0] = []
    for (const error of [...ends, statusless, new Error('база')]) {
      await expect(
        oneRecord(failed, 'deal', 1, async () => {
          throw error
        }),
      ).rejects.toBe(error)
    }
    expect(failed).toEqual([])
    expect(
      await oneRecord(failed, 'deal', 7, async () => {
        throw http(403)
      }),
    ).toBeNull()
    expect(failed).toEqual([{ entity: 'deal', id: 7, code: 'HTTP_403' }])
  })

  it('отказ Pipedrive по одной записи (500) — в итоге и журнале, опрос идёт дальше; строка очереди с сущностью constructor или __proto__ только отмечается', async () => {
    await inbox('deal', 1011, 'meta-1011-fail')
    await inbox('constructor', 1, 'meta-constructor')
    await inbox('__proto__', 2, 'meta-proto')
    setDeal(13, { title: 'Після відмови', update_time: T5 })
    fake.failPath = '/api/v2/deals/1011'
    logs.length = 0
    fake.mark()
    try {
      const result = await runPoll(options())
      expect(result.status).toBe('done')
      expect(result.inbox).toBe(3)
      expect(result.failed).toEqual([{ entity: 'deal', id: 1011, code: 'HTTP_500' }])
      expect(logs.join('\n')).toContain(
        'Опрос Pipedrive: deal по id — не записано 1 (1011 HTTP_500)',
      )
      // Опрос прошёл дальше: изменённая сделка записана.
      expect((await copy('deal', alpi, 1013))?.title).toBe('Після відмови')
      expect((await copy('deal', alpi, 1011))?.deleted_at).toBeNull()
      expect(fake.paths().filter((p) => /constructor|proto/.test(p))).toEqual([])
      const pending = await owner
        .selectFrom('pipedrive_inbox')
        .select('meta_id')
        .where('processed_at', 'is', null)
        .execute()
      expect(pending).toEqual([])
    } finally {
      fake.failPath = null
    }
  })

  it('ответ 401 (токен отозван) на запись по id обрывает опрос: курсоры не сдвинуты, строка очереди не отмечена (тикет 16, ревью круга 2)', async () => {
    await inbox('deal', 1011, 'meta-1011-401')
    setDeal(15, { title: 'Після 401', update_time: T6 })
    const before = await cursors()
    fake.failPath = '/api/v2/deals/1011'
    fake.failStatus = 401
    try {
      await expect(runPoll(options())).rejects.toThrow(/401/)
      expect(await cursors()).toEqual(before)
      expect((await copy('deal', alpi, 1015))?.title).not.toBe('Після 401')
      const pending = await owner
        .selectFrom('pipedrive_inbox')
        .select('meta_id')
        .where('processed_at', 'is', null)
        .execute()
      expect(pending).toEqual([{ meta_id: 'meta-1011-401' }])
    } finally {
      fake.failPath = null
      fake.failStatus = 500
    }
    // Токен снова принят: следующий опрос дописывает и строку очереди, и сделку.
    await runPoll(options())
    expect((await copy('deal', alpi, 1015))?.title).toBe('Після 401')
  })

  it('одна запись синхронизации за раз: пока блокировку держит загрузка, опрос пропускается, перечитывание ждёт (долг 9)', async () => {
    const held = await trySyncLock(owner, async () => {
      fake.mark()
      const poll = await runPoll(options())
      await expect(runRefresh(options(), { entity: 'deal', pipedriveId: 1003 })).rejects.toThrow(
        SyncBusy,
      )
      return { poll, paths: fake.paths() }
    })
    expect(held).toEqual({
      locked: true,
      value: { poll: { status: 'busy', inbox: 0, entities: [], failed: [] }, paths: [] },
    })
    expect(logs.join('\n')).toContain('Опрос Pipedrive пропущен: идёт загрузка')
  })

  it('строка pipedrive_inbox обработана один раз, processed_at проставлен', async () => {
    // Сделку 1007 (с её задачей и заметкой) удалили в Pipedrive: два события о ней и одно о
    // сущности, которую синхронизация не пишет.
    fake.state.deals.delete(1007)
    fake.state.activities.delete(3007)
    fake.state.notes.delete(4007)
    await inbox('deal', 1007, 'meta-1007-a')
    await inbox('deal', 1007, 'meta-1007-b')
    await inbox('product', 501, 'meta-product-501')
    fake.mark()
    const first = await runPoll(options())
    expect(first.inbox).toBe(3)
    expect(fake.paths().filter((p) => p === '/api/v2/deals/1007')).toHaveLength(1)
    const rows = await owner.selectFrom('pipedrive_inbox').selectAll().execute()
    expect(rows.every((r) => r.processed_at !== null)).toBe(true)
    // Удалённая в Pipedrive — в корзине CRM, не стёрта (В4).
    const trashed = await copy('deal', alpi, 1007)
    expect(trashed).not.toBeNull()
    expect(trashed?.deleted_at).not.toBeNull()

    fake.mark()
    const second = await runPoll(options())
    expect(second.inbox).toBe(0)
    expect(fake.paths()).not.toContain('/api/v2/deals/1007')
  })

  it('PipedriveBlocked — задача завершается с записью в журнал, курсор не сдвинут', async () => {
    setDeal(9, { title: 'Після блокування', update_time: T6 })
    const before = await cursors()
    fake.blockPath = '/api/v2/activities'
    logs.length = 0
    await expect(
      runSyncJob(
        'pipedrive-poll',
        () => runPoll(options()),
        LOAD_TOKEN,
        (m) => logs.push(m),
      ),
    ).resolves.toBeUndefined()
    expect(logs.join('\n')).toMatch(/pipedrive-poll: Pipedrive остановил расход — PipedriveBlocked/)
    expect(await cursors()).toEqual(before)
    expect((await copy('deal', alpi, 1009))?.title).toBe('Угода 9')

    fake.blockPath = null
    await runPoll(options())
    expect((await copy('deal', alpi, 1009))?.title).toBe('Після блокування')
    expect(await cursor('deal')).toBe(T6.replace('Z', '.000Z'))
    expect(logs.join('\n')).not.toContain(LOAD_TOKEN)
  })

  it('PipedriveBlocked на товарах сделок (после записи сделок) — курсор сделок не сдвинут, следующий опрос дописывает строку товара', async () => {
    const later = '2026-03-20T10:00:00Z'
    const before = await cursor('deal')
    setDeal(1, { update_time: later })
    fake.state.dealProducts.set(7001, {
      ...fake.state.dealProducts.get(7001),
      quantity: 7,
      update_time: later,
    })
    fake.blockPath = '/api/v2/deals/products'
    try {
      await expect(
        runSyncJob(
          'pipedrive-poll',
          () => runPoll(options()),
          LOAD_TOKEN,
          (m) => logs.push(m),
        ),
      ).resolves.toBeUndefined()
      expect(await cursor('deal')).toBe(before)
      expect(Number((await copy('deal_product', alpi, 7001))?.quantity)).toBe(1)
    } finally {
      fake.blockPath = null
    }
    await runPoll(options())
    expect(Number((await copy('deal_product', alpi, 7001))?.quantity)).toBe(7)
    expect(await cursor('deal')).toBe(later.replace('Z', '.000Z'))
  })

  it('другая ошибка задачи — без токена и без DETAIL базы', async () => {
    const fail = (error: unknown) => () => Promise.reject(error)
    await expect(
      runSyncJob('pipedrive-poll', fail(new Error(`збій ${LOAD_TOKEN}`)), LOAD_TOKEN, () => {}),
    ).rejects.toThrow('pipedrive-poll: Error: збій ***')
    const dbError = Object.assign(new Error('duplicate key'), {
      code: '23505',
      detail: 'Key (title)=(Угода клієнта) already exists.',
    })
    const thrown = await runSyncJob('pipedrive-poll', fail(dbError), LOAD_TOKEN, () => {}).catch(
      (error: Error) => error.message,
    )
    expect(thrown).toBe('pipedrive-poll: ошибка базы 23505')
  })

  it('сделка перенесена в другой проект: её контакт, задачи и заметки идут за ней (долг 4)', async () => {
    // Сделка 1001 (ALPI, персона 901 с организацией 801, задача 3001, заметка 4001) — во «Франч».
    // Версии персоны, организации, задачи и заметки в Pipedrive не меняются, а курсоры задач и
    // заметок уже позже них (изменились другие задача и заметка): изменёнными они не придут.
    fake.state.activities.set(3002, { ...fake.state.activities.get(3002), update_time: T6 })
    fake.state.notes.set(4002, {
      ...fake.state.notes.get(4002),
      update_time: '2026-03-10 10:00:00',
    })
    // То же у персон и организаций.
    fake.state.persons.set(930, { ...fake.state.persons.get(930), update_time: T6 })
    fake.state.organizations.set(805, { ...fake.state.organizations.get(805), update_time: T6 })
    await runPoll(options())
    expect(await cursor('task')).toBe(T6.replace('Z', '.000Z'))
    expect(await cursor('note')).toBe(T6.replace('Z', '.000Z'))
    setDeal(1, { pipeline_id: 2, stage_id: 21, update_time: T7 })
    const result = await runPoll(options())
    expect(result.status).toBe('done')
    const moved = await copy('deal', franch, 1001)
    expect(moved?.deleted_at).toBeNull()
    expect((await copy('deal', alpi, 1001))?.deleted_at).not.toBeNull()
    expect((await copy('contact', franch, 901))?.deleted_at).toBeNull()
    expect((await copy('organization', franch, 801))?.deleted_at).toBeNull()
    expect((await copy('task', franch, 3001))?.deleted_at).toBeNull()
    expect((await copy('note', franch, 4001))?.deleted_at).toBeNull()
    expect((await copy('task', alpi, 3001))?.deleted_at).not.toBeNull()
    expect((await copy('note', alpi, 4001))?.deleted_at).not.toBeNull()
    expect(await openIssues('PENDING_LINK')).toEqual([])
    // Курсор персон не сдвинут перечитанной персоной: двигают только изменённые.
    expect(await cursor('contact')).toBe(T6.replace('Z', '.000Z'))
  })

  it('вытесненная сделка (OPEN_DEAL_CONFLICT) открывается, когда соперницу закрыли', async () => {
    // Сделки 1003 и 1033 — у персоны 903 в воронке ALPI; 1033 снова открыли.
    setDeal(33, {
      status: 'open',
      won_time: null,
      close_time: null,
      update_time: T8,
      add_time: T8,
    })
    await runPoll(options())
    const conflicts = await openIssues('OPEN_DEAL_CONFLICT')
    expect(conflicts).toEqual([{ pipedrive_id: '1003', project_id: alpi }])
    expect((await copy('deal', alpi, 1003))?.archived_at).not.toBeNull()

    // Пока соперница открыта, опрос вытесненную не перечитывает: запрос по id тратил бы лимит
    // на каждую такую сделку каждый опрос (тикет 16, ревью круга 1).
    fake.mark()
    await runPoll(options())
    expect(fake.paths()).not.toContain('/api/v2/deals/1003')

    // 1033 снова выиграна — 1003 не менялась в Pipedrive, но опрос её перечитывает.
    setDeal(33, { update_time: T9 })
    fake.mark()
    await runPoll(options())
    expect(fake.paths()).toContain('/api/v2/deals/1003')
    expect(await openIssues('OPEN_DEAL_CONFLICT')).toEqual([])
    expect((await copy('deal', alpi, 1003))?.archived_at).toBeNull()
  })

  it('запись удалена, стёрта очисткой корзины и восстановлена в Pipedrive — создаётся заново', async () => {
    const original = fake.state.deals.get(1025)
    fake.state.deals.delete(1025)
    await inbox('deal', 1025, 'meta-1025-deleted')
    await runPoll(options())
    const trashed = await copy('deal', alpi, 1025)
    expect(trashed?.deleted_at).not.toBeNull()
    await purgeProjectTrash(app, alpi, TRASH_PURGERS, new Date('2030-01-01T00:00:00Z'))
    expect(await copy('deal', alpi, 1025)).toBeNull()
    // Ссылка на стёртую запись осталась (у entity_id нет внешнего ключа).
    const link = await owner
      .selectFrom('external_link')
      .select('entity_id')
      .where('project_id', '=', alpi)
      .where('entity_type', '=', 'deal')
      .where('external_id', '=', '1025')
      .executeTakeFirst()
    expect(link?.entity_id).toBe(trashed?.id)

    fake.state.deals.set(1025, { ...original, update_time: T10 })
    const result = await runPoll(options())
    expect(result.entities.find((e) => e.name === 'deal')?.result.failed).toEqual([])
    const restored = await copy('deal', alpi, 1025)
    expect(restored?.deleted_at).toBeNull()
    expect(restored?.id).not.toBe(trashed?.id)
  })

  it('requestRefresh ставит одну задачу перечитывания на запись', async () => {
    const sent: unknown[][] = []
    const boss = {
      send: async (...args: unknown[]) => {
        sent.push(args)
        return 'job-1'
      },
    }
    expect(await requestRefresh(boss as never, 'deal', 1001)).toBe('job-1')
    expect(sent).toEqual([
      [
        PIPEDRIVE_QUEUES.refresh,
        { entity: 'deal', pipedriveId: 1001 },
        { singletonKey: 'deal:1001' },
      ],
    ])
    await expect(requestRefresh(boss as never, 'deal', 0)).rejects.toThrow()
    await expect(requestRefresh(boss as never, 'lead' as never, 1)).rejects.toThrow()
  })

  it('пользователь, отключённый в Pipedrive, теряет участия и сессии (долг 2)', async () => {
    const user = await owner
      .selectFrom('user')
      .select('id')
      .where('email', '=', 'vlasnyk@example.test')
      .executeTakeFirstOrThrow()
    const members = () =>
      owner
        .selectFrom('project_member')
        .select(['project_id', 'disabled_at'])
        .where('user_id', '=', user.id)
        .orderBy('project_id')
        .execute()
    expect((await members()).length).toBe(2)
    expect((await members()).every((m) => m.disabled_at === null)).toBe(true)
    await owner
      .insertInto('session')
      .values({
        id: 'session-poll-1',
        token: 'session-token-poll-1',
        expires_at: new Date('2027-01-01T00:00:00Z'),
        user_id: user.id,
        created_at: NOW,
        updated_at: NOW,
      })
      .execute()

    const owner601 = fake.state.users.find((u) => u.id === 601)
    if (owner601) owner601.active_flag = false
    await runPoll(options())
    expect((await members()).every((m) => m.disabled_at !== null)).toBe(true)
    const sessions = await owner
      .selectFrom('session')
      .select('id')
      .where('user_id', '=', user.id)
      .execute()
    expect(sessions).toEqual([])
  })
})
