import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDb, type Database, migrateToLatest, withProject } from '@alpi/db'
import { startTestDatabase, type TestDatabase } from '@alpi/db/testing'
import { parseFilter } from '@alpi/shared'
import { type Kysely, sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { runPipedriveSyncCli } from '../cli/pipedrive-sync.ts'
import { MAX_TITLE_LENGTH } from '../deals/store.ts'
import { compileFilter } from '../filters/compile.ts'
import { createPipedriveClient, type PipedriveClient } from '../pipedrive-filters/client.ts'
import { zonesOf } from '../time-zone/zones.ts'
import { withSyncProject } from './context.ts'
import { guardRepeatedPages } from './entities.ts'
import {
  fetchChangelog,
  HISTORY_FAILURE_STREAK,
  HISTORY_MAX_ROWS,
  type HistoryJobOptions,
  PipedriveNotResponding,
  runHistory,
  syncedUsers,
} from './history.ts'
import {
  HISTORY_MAX_ATTEMPTS,
  HISTORY_RETRY_LIMIT,
  HISTORY_STATE_ENTITY,
  historyState,
  queueDealHistory,
  updateState,
} from './history-state.ts'
import { CITY_KEY, deal, LOAD_TOKEN } from './load-fake.ts'
import { runPoll } from './poll.ts'
import { runReconcile } from './reconcile.ts'
import { fakeSyncPipedrive, type SyncFake } from './sync-fake.ts'

// История сделок из changelog Pipedrive (тикет crm-pipedrive-sync/19): настоящий PostgreSQL,
// первичная загрузка командой `pipedrive-sync load` против поддельного Pipedrive (sync-fake.ts),
// поверх него — changelog сделок. Запись — ролью приложения; проверки — служебным подключением.
// Данные выдуманные. Тесты идут по порядку и продолжают состояние базы.

const NOW = new Date('2026-12-14T09:00:00Z')
const NEXT_DAY = new Date('2026-12-15T09:00:00Z')
/** Ключ пользовательского поля-варианта (его поле и варианты тест заводит в CRM сам). */
const VARIANT_KEY = `v${'3'.padStart(39, '0')}`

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
/** changelog сделок фейка: id Pipedrive → строки; нет — пустой. */
const changelogs = new Map<number, unknown[]>()
/** Сделки, на чей changelog Pipedrive отвечает 500. */
const failing = new Set<number>()
/**
 * Сделки, на чей changelog Pipedrive не отвечает как надо: 200 не того вида (тот же курсор, не
 * список, не JSON), молчит до таймаута клиента, 502.
 */
type Broken =
  | 'same-cursor'
  | 'not-list'
  | 'not-json'
  | 'timeout'
  | 'http-502'
  | 'http-403'
  | 'http-404'
const brokenChangelogs = new Map<number, Broken>()
/** Так Pipedrive отвечает на changelog всех сделок (null — как обычно). */
let allBroken: Broken | null = null
/** Так Pipedrive отвечает на `GET /v1/users` (проверочный запрос после серии; null — как обычно). */
let usersBroken: Broken | null = null
/** Запросов `GET /v1/users` (в начале запуска и проверочных). */
let usersRequests = 0
/** Сделки, чей changelog запрошен проверочным запросом после серии отказов (одна страница). */
const checkRequests: number[] = []
/** id сделок, чей changelog запрошен, по порядку. */
const changelogRequests: number[] = []
/** Что сделать, когда запрошен changelog сделки (до ответа). */
let onChangelog: ((id: number) => Promise<void>) | null = null

const headers = { 'content-type': 'application/json' }

/** Ответ Pipedrive вида `broken` (кроме тех, что зависят от данных changelog); null — нет такого. */
function brokenAnswer(broken: Broken | null, init?: RequestInit): Promise<Response> | null {
  if (broken === 'timeout') {
    return new Promise<Response>((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
    })
  }
  if (broken === 'http-502') return Promise.resolve(new Response('{}', { status: 502, headers }))
  if (broken === 'http-403') return Promise.resolve(new Response('{}', { status: 403, headers }))
  if (broken === 'http-404') return Promise.resolve(new Response('{}', { status: 404, headers }))
  if (broken === 'not-json') {
    return Promise.resolve(new Response('<html>шлюз</html>', { status: 200, headers }))
  }
  return null
}

const fetchWithChangelog = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input))
  if (url.pathname === '/v1/users') {
    usersRequests++
    return brokenAnswer(usersBroken, init) ?? fake.fetch(input, init)
  }
  const match = /^\/v1\/deals\/(\d+)\/changelog$/.exec(url.pathname)
  if (!match) return fake.fetch(input, init)
  const id = Number(match[1])
  // Проверочный запрос задачи после серии отказов — одна страница (limit=1).
  if (url.searchParams.get('limit') === '1') {
    checkRequests.push(id)
    const answer = brokenAnswer(brokenChangelogs.get(id) ?? allBroken, init)
    if (answer !== null) return answer
    return new Response(JSON.stringify({ success: true, data: [] }), { status: 200, headers })
  }
  changelogRequests.push(id)
  await onChangelog?.(id)
  if (failing.has(id)) return new Response('{}', { status: 500 })
  const broken = brokenChangelogs.get(id) ?? allBroken
  const answer = brokenAnswer(broken, init)
  if (answer !== null) return answer
  return new Response(
    JSON.stringify({
      success: true,
      data: broken === 'not-list' ? { not: 'a list' } : (changelogs.get(id) ?? []),
      additional_data: { next_cursor: broken === 'same-cursor' ? 'same' : null },
    }),
    { status: 200, headers },
  )
}) as typeof globalThis.fetch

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
  await sql`create role history_app login password ${sql.lit(password)} in role alpi_app`.execute(
    owner,
  )
  const url = new URL(ownerUrl)
  url.username = 'history_app'
  url.password = password
  appUrl = url.href
  app = createDb(appUrl)
  archive = mkdtempSync(join(tmpdir(), 'pipedrive-history-'))
  alpi = await newProject('alpi')
  franch = await newProject('franch')
  fake = fakeSyncPipedrive()

  const cli = (args: string[]) =>
    runPipedriveSyncCli(args, {
      env: {
        PIPEDRIVE_API_TOKEN: LOAD_TOKEN,
        DATABASE_URL: appUrl,
        MIGRATION_DATABASE_URL: ownerUrl,
        PIPEDRIVE_SYNC_ARCHIVE_DIR: archive,
      },
      cwd: archive,
      out: { log: () => {}, error: (m) => logs.push(m) },
      fetch: fake.fetch,
      now: () => NOW,
      sleep: async () => {},
    })
  expect(await cli(['route', 'set', '1', 'alpi'])).toBe(0)
  expect(await cli(['route', 'set', '2', 'franch'])).toBe(0)
  expect(
    await cli(['load', '--project', `alpi=${alpi}`, '--project', `franch=${franch}`]),
    logs.join('\n'),
  ).toBe(0)
})

afterAll(async () => {
  await app?.destroy()
  await owner?.destroy()
  await testDb?.stop()
})

/** Параметры задачи истории: клиент фейка с пределом токенов задачи. */
function options(extra: Partial<HistoryJobOptions> = {}): HistoryJobOptions {
  return {
    db: app,
    client: (maxTokens) =>
      guardRepeatedPages(
        createPipedriveClient({
          token: LOAD_TOKEN,
          fetch: fetchWithChangelog,
          sleep: async () => {},
          now: () => (extra.now ?? (() => NOW))().getTime(),
          timeoutMs: 50,
          maxTokens,
        }),
      ),
    share: 100,
    dailyTokens: 1_000_000,
    now: () => NOW,
    log: (m) => logs.push(m),
    ...extra,
  }
}

/** id записи CRM по ссылке Pipedrive в проекте (служебной ролью). */
async function linked(projectId: string, entity: string, externalId: string | number) {
  const row = await owner
    .selectFrom('external_link')
    .select('entity_id')
    .where('project_id', '=', projectId)
    .where('entity_type', '=', entity)
    .where('source', '=', 'pipedrive')
    .where('external_id', '=', String(externalId))
    .executeTakeFirstOrThrow()
  return row.entity_id
}

const account = async (email: string) =>
  (await owner.selectFrom('user').select('id').where('email', '=', email).executeTakeFirstOrThrow())
    .id

/** Строки истории сделки CRM по порядку (без id и времени вставки). */
async function historyOf(dealId: string) {
  const rows = await owner
    .selectFrom('change_log')
    .select(['occurred_at', 'actor_id', 'field', 'before', 'after', 'source', 'operation_id'])
    .where('entity_type', '=', 'deal')
    .where('entity_id', '=', dealId)
    .orderBy('occurred_at')
    .orderBy('field')
    .execute()
  return rows.map((r) => ({ ...r, occurred_at: new Date(r.occurred_at).toISOString() }))
}

async function stageEntries(dealId: string) {
  const rows = await owner
    .selectFrom('deal_stage_entry')
    .select(['stage_id', 'entered_at'])
    .where('deal_id', '=', dealId)
    .orderBy('entered_at')
    .execute()
  return rows.map((r) => ({ stageId: r.stage_id, at: new Date(r.entered_at).toISOString() }))
}

/** Сделки проекта, которые находит условие «Етап — був» с этапом `stageId`. */
async function stageWas(projectId: string, stageId: string): Promise<string[]> {
  const parsed = parseFilter('deals', { and: [{ field: 'stage', op: 'was', value: [stageId] }] })
  expect(parsed.ok).toBe(true)
  if (!parsed.ok) return []
  const where = compileFilter('deals', parsed.filter, {
    actorId: null,
    zones: zonesOf('Europe/Kyiv', null),
  })
  const rows = await withProject(app, projectId, (trx) =>
    trx.selectFrom('deal').select('deal.id as id').where(where).execute(),
  )
  return rows.map((r) => r.id).sort()
}

describe('история сделок из changelog Pipedrive', () => {
  let dealA: string
  let stage11: string
  let stage12: string
  let cityCode: string
  let options12: { a: string; b: string }

  it('смены этапа, суммы и пользовательских полей — строки change_log со временем и автором из Pipedrive, этапы — со временем входа', async () => {
    dealA = await linked(alpi, 'deal', 1001)
    stage11 = await linked(alpi, 'stage', 11)
    stage12 = await linked(alpi, 'stage', 12)
    const cityField = await linked(alpi, 'field', CITY_KEY)
    const field = await owner
      .selectFrom('field_definition')
      .select(['code', 'group_id'])
      .where('id', '=', cityField)
      .executeTakeFirstOrThrow()
    cityCode = field.code
    // Поле-вариант со ссылками поля и вариантов (как их заводит тикет 08).
    const variant = await owner
      .insertInto('field_definition')
      .values({
        project_id: alpi,
        entity: 'deal',
        group_id: field.group_id,
        code: 'variant_pd',
        name_uk: 'Варіант',
        type: 'single_option',
        first_value_at: null,
        archived_at: null,
        purge_requested_at: null,
        converting_to: null,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
    const opts = await owner
      .insertInto('field_option')
      .values([
        { project_id: alpi, field_id: variant.id, name_uk: 'А', position: 1, archived_at: null },
        { project_id: alpi, field_id: variant.id, name_uk: 'Б', position: 2, archived_at: null },
      ])
      .returning(['id', 'position'])
      .execute()
    options12 = {
      a: opts.find((o) => o.position === 1)?.id ?? '',
      b: opts.find((o) => o.position === 2)?.id ?? '',
    }
    await owner
      .insertInto('external_link')
      .values([
        {
          project_id: alpi,
          entity_type: 'field',
          entity_id: variant.id,
          source: 'pipedrive',
          external_id: VARIANT_KEY,
        },
        {
          project_id: alpi,
          entity_type: 'field_option',
          entity_id: options12.a,
          source: 'pipedrive',
          external_id: `${VARIANT_KEY}:1`,
        },
        {
          project_id: alpi,
          entity_type: 'field_option',
          entity_id: options12.b,
          source: 'pipedrive',
          external_id: `${VARIANT_KEY}:2`,
        },
      ])
      .execute()

    changelogs.set(1001, [
      {
        field_key: 'stage_id',
        old_value: '11',
        new_value: '12',
        time: '2025-03-05 10:00:00',
        actor_user_id: 601,
      },
      {
        field_key: 'stage_id',
        old_value: 12,
        new_value: 11,
        time: '2025-03-20 09:00:00',
        actor_user_id: 601,
      },
      {
        field_key: 'value',
        old_value: '10',
        new_value: '25',
        time: '2025-04-01 12:00:00',
        actor_user_id: 603,
      },
      {
        field_key: CITY_KEY,
        old_value: 'Одеса-Тест',
        new_value: 'Київ-Тест',
        time: '2025-04-02 09:30:00',
        actor_user_id: 602,
      },
      {
        field_key: VARIANT_KEY,
        old_value: '1',
        new_value: '2',
        time: '2025-04-02 09:31:00',
        actor_user_id: 601,
      },
      // Без пары в CRM, значение без места в CRM и строка без времени — пропускаются.
      {
        field_key: 'label',
        old_value: null,
        new_value: '5',
        time: '2025-04-03 09:00:00',
        actor_user_id: 601,
      },
      {
        field_key: 'status',
        old_value: 'open',
        new_value: 'deleted',
        time: '2025-04-04 09:00:00',
        actor_user_id: 601,
      },
      { field_key: 'title', old_value: 'А', new_value: 'Б' },
    ])

    // До истории сделка на этапе 11 «на 12 не бывала».
    expect(await stageWas(alpi, stage12)).not.toContain(dealA)

    const result = await runHistory(options())
    expect(result.status).toBe('done')
    expect(result.deals).toEqual({ written: 50 })
    expect(result.skipped).toEqual({ no_field: 1, unmapped_value: 1, bad_entry: 1 })

    const ownerId = await account('vlasnyk@example.test')
    const creator = await account('tvorets@example.test')
    const disabled = await account('vymknenyi@example.test')
    const row = (at: string, actor: string, field: string, before: unknown, after: unknown) => ({
      occurred_at: at,
      actor_id: actor,
      field,
      before,
      after,
      source: 'pipedrive',
      operation_id: null,
    })
    expect(await historyOf(dealA)).toEqual([
      row('2025-03-05T10:00:00.000Z', ownerId, 'stageId', stage11, stage12),
      row('2025-03-20T09:00:00.000Z', ownerId, 'stageId', stage12, stage11),
      row('2025-04-01T12:00:00.000Z', creator, 'amount', 10, 25),
      row('2025-04-02T09:30:00.000Z', disabled, `custom.${cityCode}`, 'Одеса-Тест', 'Київ-Тест'),
      row('2025-04-02T09:31:00.000Z', ownerId, 'custom.variant_pd', options12.a, options12.b),
    ])
    // Отключённый в Pipedrive автор — участник проекта, отключённый (ADR 0008).
    const member = await owner
      .selectFrom('project_member')
      .select('disabled_at')
      .where('project_id', '=', alpi)
      .where('user_id', '=', disabled)
      .executeTakeFirstOrThrow()
    expect(member.disabled_at).not.toBeNull()

    expect(await stageEntries(dealA)).toEqual([
      { stageId: stage11, at: '2025-03-01T08:00:00.000Z' },
      { stageId: stage12, at: '2025-03-05T10:00:00.000Z' },
      { stageId: stage11, at: '2025-03-20T09:00:00.000Z' },
    ])
    // Фильтр «Етап — був „12“» находит сделку, которая сейчас на этапе 11.
    expect(await stageWas(alpi, stage12)).toContain(dealA)

    // Ход и итог запуска — для страницы состояния (тикет 21): пройдены все 50 сделок.
    const state = await historyState(app)
    expect(state).toMatchObject({
      after: 1001,
      complete: true,
      retry: [],
      inFlight: null,
      done: 50,
      total: 50,
      lastRun: expect.objectContaining({ status: 'done', deals: { written: 50 }, failed: 0 }),
    })
  })

  it('повтор по той же сделке — те же строки без дублей; свои строки CRM не тронуты', async () => {
    const before = await historyOf(dealA)
    const entries = await stageEntries(dealA)
    // Своя строка CRM (не из Pipedrive) той же сделки — служебной ролью, как пишет recordChanges.
    await owner
      .insertInto('change_log')
      .values({
        project_id: alpi,
        entity_type: 'deal',
        entity_id: dealA,
        field: 'title',
        before: JSON.stringify('Стара'),
        after: JSON.stringify('Нова'),
        occurred_at: '2026-01-01T00:00:00Z',
      })
      .execute()

    expect(await queueDealHistory(app, [1001])).toBe(1)
    changelogRequests.length = 0
    const result = await runHistory(options())
    expect(result.status).toBe('done')
    expect(changelogRequests).toEqual([1001])
    expect(result.deals).toEqual({ written: 1 })

    const after = await historyOf(dealA)
    expect(after.filter((r) => r.source === 'pipedrive')).toEqual(before)
    expect(after.filter((r) => r.source === null)).toEqual([
      expect.objectContaining({ field: 'title', before: 'Стара', after: 'Нова' }),
    ])
    expect(await stageEntries(dealA)).toEqual(entries)
  })

  it('опрос и сверка ставят на повтор только сделки, уже пройденные историей и изменённые позже', async () => {
    // Состояние: проход прошёл всё — сделка 1003, изменённая в Pipedrive, в очереди повтора.
    // Курсор сделок — после времени загрузки: опрос видит только изменённые позже.
    await owner
      .updateTable('pipedrive_cursor')
      .set({ last_update_time: '2025-12-01T00:00:00Z' })
      .where('entity', '=', 'deal')
      .execute()
    const changed = '2026-01-10T10:00:00Z'
    fake.state.deals.set(1003, deal(3, { title: 'Змінена', update_time: changed }))
    const runPollNow = () =>
      runPoll({
        db: app,
        client: guardRepeatedPages(
          createPipedriveClient({ token: LOAD_TOKEN, fetch: fake.fetch, sleep: async () => {} }),
        ),
        now: () => NOW,
        log: (m) => logs.push(m),
      })
    expect((await runPollNow()).status).toBe('done')
    expect((await historyState(app)).retry).toEqual([1003])
    // Сделка, изменённая в ту же секунду, что курсор (после прошлого опроса), — тоже на повтор.
    fake.state.deals.set(1007, deal(7, { title: 'Та ж секунда', update_time: changed }))
    expect((await runPollNow()).status).toBe('done')
    expect((await historyState(app)).retry).toEqual([1003, 1007])

    // Сверка: у сделки 1002 время изменения в Pipedrive другое, но старше курсора опроса (опрос
    // её не видит) — переписана сверкой и тоже на повтор.
    fake.state.deals.set(
      1002,
      deal(2, { title: 'Розійшлась', update_time: '2025-04-02T09:31:00Z' }),
    )
    const reconcile = await runReconcile({
      db: app,
      client: guardRepeatedPages(
        createPipedriveClient({ token: LOAD_TOKEN, fetch: fake.fetch, sleep: async () => {} }),
      ),
      now: () => NOW,
      log: (m) => logs.push(m),
    })
    expect(reconcile.status).toBe('done')
    expect((await historyState(app)).retry).toEqual([1003, 1007, 1002])

    // Проход не начинался — опрос ничего не ставит (история прочитается проходом).
    await owner.deleteFrom('pipedrive_cursor').where('entity', '=', HISTORY_STATE_ENTITY).execute()
    expect(await queueDealHistory(app, [1003])).toBe(0)
    expect(await historyState(app)).toMatchObject({ after: null, retry: [] })

    // Проход идёт (дошёл до 1048, не закончен): ставится только пройденная 1049, а 1047 проход
    // прочитает сам.
    await updateState(app, (s) => ({ ...s, after: 1048, complete: false, retry: [] }))
    expect(await queueDealHistory(app, [1049, 1047])).toBe(1)
    expect((await historyState(app)).retry).toEqual([1049])

    // Очередь не длиннее HISTORY_RETRY_LIMIT: лишние не ставятся.
    await updateState(app, (s) => ({ ...s, complete: true, retry: [] }))
    const many = Array.from({ length: HISTORY_RETRY_LIMIT + 5 }, (_, i) => 100_000 + i)
    const lines: string[] = []
    expect(await queueDealHistory(app, many, (m) => lines.push(m))).toBe(HISTORY_RETRY_LIMIT)
    expect((await historyState(app)).retry).toHaveLength(HISTORY_RETRY_LIMIT)
    // Не поставленные не теряются молча: их число — в журнале.
    expect(lines).toEqual([
      `История Pipedrive: очередь повтора полна (${HISTORY_RETRY_LIMIT}) — не поставлено сделок: 5`,
    ])
    expect(await queueDealHistory(app, [200_000], (m) => lines.push(m))).toBe(0)
    expect(lines).toHaveLength(2)
    expect(lines[1]).toMatch(/не поставлено сделок: 1$/)
  })

  it('предел доли суток: задача останавливается и при следующем запуске продолжает со следующей сделки', async () => {
    await owner.deleteFrom('pipedrive_cursor').where('entity', '=', HISTORY_STATE_ENTITY).execute()
    // Пользователи (10) и описания полей (10) — 20 токенов, changelog — 20 за сделку: доля в
    // 80 токенов — три сделки.
    changelogRequests.length = 0
    const first = await runHistory(options({ dailyTokens: 160, share: 50 }))
    expect(first.status).toBe('budget')
    expect(first.spent).toBe(80)
    expect(changelogRequests).toEqual([1050, 1049, 1048])
    // Сделка, на которой кончилась доля, — первая в очереди повтора.
    // Пройдено — сделки с id не меньше места остановки, кроме стоящей на повторе: 1050…1048.
    expect(await historyState(app)).toMatchObject({
      after: 1047,
      retry: [1047],
      inFlight: null,
      day: '2026-12-14',
      spent: 80,
      done: 3,
      total: 50,
      lastRun: expect.objectContaining({ status: 'budget', spent: 80 }),
    })
    // Остановка расхода — не вина сделки: попытка ей не считается.
    expect((await historyState(app)).failures).toEqual({})

    // Тот же день — доля уже израсходована: ни одного запроса.
    changelogRequests.length = 0
    fake.mark()
    const again = await runHistory(options({ dailyTokens: 160, share: 50 }))
    expect(again.status).toBe('budget')
    expect(fake.paths()).toEqual([])
    expect(changelogRequests).toEqual([])

    // Следующий день — продолжение с прерванной сделки, пройденные не читаются заново.
    const next = await runHistory(options({ dailyTokens: 160, share: 50, now: () => NEXT_DAY }))
    expect(next.status).toBe('budget')
    expect(changelogRequests).toEqual([1047, 1046, 1045])
    expect(await historyState(app)).toMatchObject({
      after: 1044,
      retry: [1044],
      day: '2026-12-15',
      spent: 80,
    })
  })

  it('отказ Pipedrive по сделке — в итоге и на повтор следующим запуском, проход идёт дальше', async () => {
    await owner.deleteFrom('pipedrive_cursor').where('entity', '=', HISTORY_STATE_ENTITY).execute()
    failing.add(1049)
    changelogRequests.length = 0
    const result = await runHistory(options())
    expect(result.status).toBe('done')
    expect(result.failed).toEqual([{ entity: 'deal', id: 1049, code: 'HTTP_500' }])
    expect(changelogRequests.slice(0, 3)).toEqual([1050, 1049, 1048])
    expect((await historyState(app)).failures).toEqual({
      '1049': { code: 'HTTP_500', attempts: 1 },
    })

    failing.delete(1049)
    changelogRequests.length = 0
    const retry = await runHistory(options())
    expect(retry.deals).toEqual({ written: 1 })
    expect(changelogRequests).toEqual([1049])
    expect(await historyState(app)).toMatchObject({ failures: {}, retry: [] })
  })

  it('смена этапа с несопоставленной стороной не рвёт цепочку входов; сумма, название и U+0000 — по правилам сделки', async () => {
    const d5 = await linked(alpi, 'deal', 1005)
    const s11 = await linked(alpi, 'stage', 11)
    const s12 = await linked(alpi, 'stage', 12)
    const long = `${'Д'.repeat(MAX_TITLE_LENGTH - 1)} хвіст`
    const at = (day: string) => `2025-${day} 10:00:00`
    changelogs.set(1005, [
      // Этапа 99 в CRM нет (удалён в Pipedrive): стороны 12 и 11 — свои входы.
      {
        field_key: 'stage_id',
        old_value: 12,
        new_value: 99,
        time: at('03-10'),
        actor_user_id: null,
      },
      {
        field_key: 'stage_id',
        old_value: 99,
        new_value: 11,
        time: at('04-10'),
        actor_user_id: null,
      },
      // Сумма больше MAX_AMOUNT — 0, как у сделки (toDeal); пустое название — «Pipedrive <id>»,
      // длинное — обрезано; U+0000 в старом значении (jsonb его не принимает) — убран.
      {
        field_key: 'value',
        old_value: '50',
        new_value: '1e15',
        time: at('04-11'),
        actor_user_id: null,
      },
      {
        field_key: 'title',
        old_value: '',
        new_value: long,
        time: at('04-12'),
        actor_user_id: null,
      },
      {
        field_key: 'currency',
        old_value: 'U\u0000AH',
        new_value: 'EUR',
        time: at('04-13'),
        actor_user_id: null,
      },
    ])
    expect(await stageWas(alpi, s12)).not.toContain(d5)
    expect(await queueDealHistory(app, [1005])).toBe(1)

    const result = await runHistory(options())
    expect(result.failed).toEqual([])
    expect(result.skipped).toEqual({ unmapped_value: 2 })
    expect(await stageEntries(d5)).toEqual([
      { stageId: s12, at: '2025-03-01T08:00:00.000Z' },
      { stageId: s11, at: '2025-04-10T10:00:00.000Z' },
    ])
    expect(await stageWas(alpi, s12)).toContain(d5)
    const rows = (await historyOf(d5)).filter((r) => r.source === 'pipedrive')
    expect(rows.map((r) => [r.field, r.before, r.after])).toEqual([
      ['amount', 50, 0],
      ['title', 'Pipedrive 1005', long.slice(0, MAX_TITLE_LENGTH).trimEnd()],
      ['currency', 'UAH', 'EUR'],
    ])
  })

  it('ошибка базы по одной сделке — в итоге с кодом DB_…, запуск идёт дальше; после HISTORY_MAX_ATTEMPTS запусков сделка не повторяется', async () => {
    const poison = await linked(franch, 'deal', 1030)
    const d3 = await linked(alpi, 'deal', 1003)
    await sql`
      create function history_poison() returns trigger language plpgsql as $$
      begin
        if new.entity_id = ${sql.lit(poison)}::uuid then raise exception 'отравлено'; end if;
        return new;
      end $$
    `.execute(owner)
    await sql`
      create trigger history_poison before insert on change_log
      for each row execute function history_poison()
    `.execute(owner)
    const value = (before: string, after: string) => [
      { field_key: 'value', old_value: before, new_value: after, time: '2025-04-20 12:00:00' },
    ]
    changelogs.set(1030, value('1', '2'))
    changelogs.set(1003, value('30', '31'))
    const day = (n: number) => new Date(`2026-12-2${n}T09:00:00Z`)
    try {
      expect(await queueDealHistory(app, [1030, 1003])).toBe(2)
      const failure = [{ entity: 'deal', id: 1030, code: 'DB_P0001' }]
      for (let n = 1; n <= HISTORY_MAX_ATTEMPTS; n++) {
        changelogRequests.length = 0
        const run = await runHistory(options({ now: () => day(n) }))
        expect(run.status).toBe('done')
        expect(run.failed).toEqual(failure)
        expect(changelogRequests[0]).toBe(1030)
        expect((await historyState(app)).failures).toEqual({
          '1030': { code: 'DB_P0001', attempts: n },
        })
        // Следующая сделка очереди записана в том же запуске.
        if (n === 1) {
          expect(run.deals).toEqual({ written: 1 })
          expect(
            (await historyOf(d3)).some((r) => r.source === 'pipedrive' && r.after === 31),
          ).toBe(true)
        }
      }
      // Попытки исчерпаны: сделка больше не запрашивается.
      changelogRequests.length = 0
      const after = await runHistory(options({ now: () => day(HISTORY_MAX_ATTEMPTS + 1) }))
      expect(after.failed).toEqual([])
      expect(changelogRequests).toEqual([])
    } finally {
      await sql`drop trigger history_poison on change_log`.execute(owner)
      await sql`drop function history_poison()`.execute(owner)
    }
  })

  it.each([
    ['тот же курсор', 'same-cursor', 1030, '2026-10-0', 'PD_PROTOCOL'],
    ['не список', 'not-list', 1011, '2026-10-1', 'PD_PROTOCOL'],
    ['не JSON', 'not-json', 1007, '2026-10-2', 'PD_PROTOCOL'],
    ['таймаут', 'timeout', 1009, '2026-09-0', 'PD_TIMEOUT'],
    ['502', 'http-502', 1013, '2026-09-1', 'HTTP_502'],
  ] as const)(
    'одна сделка, на которую Pipedrive не отвечает (%s), среди живых — отказ с кодом, запуск идёт дальше; после HISTORY_MAX_ATTEMPTS запусков сделка не повторяется и не считается пройденной',
    async (_name, kind, bad, days, code) => {
      const d3 = await linked(alpi, 'deal', 1003)
      const mark = {
        'same-cursor': 41,
        'not-list': 42,
        'not-json': 43,
        timeout: 45,
        'http-502': 46,
      }[kind]
      await updateState(app, (s) => ({
        ...s,
        complete: true,
        retry: [],
        inFlight: null,
        failures: {},
      }))
      changelogs.set(bad, [
        { field_key: 'value', old_value: '1', new_value: '2', time: '2025-04-20 12:00:00' },
      ])
      changelogs.set(1003, [
        {
          field_key: 'value',
          old_value: '30',
          new_value: String(mark),
          time: '2025-04-20 12:00:00',
        },
      ])
      brokenChangelogs.set(bad, kind)
      const day = (n: number) => () => new Date(`${days}${n}T09:00:00Z`)
      try {
        expect(await queueDealHistory(app, [bad, 1003])).toBe(2)
        const failure = [{ entity: 'deal', id: bad, code }]
        for (let n = 1; n <= HISTORY_MAX_ATTEMPTS; n++) {
          changelogRequests.length = 0
          const run = await runHistory(options({ now: day(n) }))
          expect(run.status).toBe('done')
          expect(run.failed).toEqual(failure)
          expect(changelogRequests[0]).toBe(bad)
          const state = await historyState(app)
          expect(state.failures).toEqual({ [String(bad)]: { code, attempts: n } })
          // Сделка в отказах — не пройдена: история не записана.
          expect(state.done).toBe(state.total - 1)
          // Соседняя сделка очереди записана в том же запуске.
          if (n === 1) {
            expect(run.deals).toEqual({ written: 1 })
            expect(
              (await historyOf(d3)).some((r) => r.source === 'pipedrive' && r.after === mark),
            ).toBe(true)
          }
        }
        // Попытки исчерпаны: сделка больше не запрашивается.
        changelogRequests.length = 0
        const after = await runHistory(options({ now: day(HISTORY_MAX_ATTEMPTS + 1) }))
        expect(after.status).toBe('done')
        expect(after.failed).toEqual([])
        expect(changelogRequests).toEqual([])
      } finally {
        brokenChangelogs.delete(bad)
      }
    },
  )

  it.each([
    ['таймаут', 'timeout', 'PD_TIMEOUT'],
    ['502', 'http-502', 'HTTP_502'],
  ] as const)(
    'Pipedrive не отвечает на все сделки и на проверочный запрос (%s) — после HISTORY_FAILURE_STREAK подряд запуск обрывается, попытки серии не засчитаны, место прохода не сдвинуто; следующей ночью всё записано',
    async (_name, kind, code) => {
      await owner
        .deleteFrom('pipedrive_cursor')
        .where('entity', '=', HISTORY_STATE_ENTITY)
        .execute()
      const night = (n: number) => () => new Date(`2026-08-0${n}T09:00:00Z`)
      allBroken = kind
      // Pipedrive падает после начала запуска: проверочный GET /v1/users тоже не отвечает.
      onChangelog = async () => {
        if (allBroken !== null) usersBroken = kind
      }
      try {
        // Ночь 1 — проход с начала: оборван после серии и проверки, сделки серии не в отказах.
        changelogRequests.length = 0
        usersRequests = 0
        await expect(runHistory(options({ now: night(1) }))).rejects.toBeInstanceOf(
          PipedriveNotResponding,
        )
        expect(changelogRequests).toEqual([1050, 1049, 1048, 1047, 1046])
        expect(changelogRequests).toHaveLength(HISTORY_FAILURE_STREAK)
        // В начале запуска и один проверочный.
        expect(usersRequests).toBe(2)
        const down = await historyState(app)
        expect(down).toMatchObject({ after: null, complete: false, retry: [], inFlight: null })
        expect(down.failures).toEqual({})
        expect(down.done).toBe(0)
        expect(down.lastRun).toMatchObject({ status: 'error', failed: 0 })

        // Ночь 2 — Pipedrive ожил: проход с той же сделки, все записаны, отказов нет.
        allBroken = null
        usersBroken = null
        changelogRequests.length = 0
        const up = await runHistory(options({ now: night(2) }))
        expect(up.status).toBe('done')
        expect(up.failed).toEqual([])
        expect(changelogRequests.slice(0, 5)).toEqual([1050, 1049, 1048, 1047, 1046])
        const healed = await historyState(app)
        expect(healed).toMatchObject({ complete: true, failures: {}, retry: [] })
        expect(healed.done).toBe(healed.total)

        // Сделки из очереди повтора: серия возвращается в её начало, попытки не засчитаны.
        const queued = [1001, 1003, 1005, 1007, 1009, 1011]
        expect(await queueDealHistory(app, queued)).toBe(queued.length)
        await updateState(app, (s) => ({ ...s, failures: { '1001': { code, attempts: 1 } } }))
        allBroken = kind
        changelogRequests.length = 0
        await expect(runHistory(options({ now: night(3) }))).rejects.toBeInstanceOf(
          PipedriveNotResponding,
        )
        expect(changelogRequests).toEqual(queued.slice(0, HISTORY_FAILURE_STREAK))
        const again = await historyState(app)
        expect(again.retry).toEqual(queued)
        expect(again.failures).toEqual({ '1001': { code, attempts: 1 } })
        expect(again.complete).toBe(true)
        // Сделки в очереди повтора не считаются пройденными.
        expect(again.done).toBe(again.total - queued.length)
        usersBroken = null

        // Серию прерывает удачная сделка или отказ другого рода (403): отказы вперемешку с ними —
        // запуск идёт до конца, каждой сделке попытка. Первые пять отказов разделены удачными,
        // следующие четыре и два — отказом 403.
        allBroken = null
        const bad = [1001, 1005, 1009, 1013, 1017, 1021, 1023, 1025, 1027, 1029]
        for (const id of bad) brokenChangelogs.set(id, kind)
        brokenChangelogs.set(1015, 'http-403')
        const mixed = [
          ...[1001, 1003, 1005, 1007, 1009, 1011, 1013, 1019],
          ...[1017, 1021, 1023, 1025, 1015, 1027, 1029],
        ]
        await updateState(app, (s) => ({ ...s, retry: mixed, failures: {} }))
        usersRequests = 0
        const run = await runHistory(options({ now: night(4) }))
        expect(run.status).toBe('done')
        // Серия не набралась: проверочного запроса не было.
        expect(usersRequests).toBe(1)
        expect(run.failed.map((f) => f.id)).toEqual(mixed.filter((id) => brokenChangelogs.has(id)))
        expect(run.failed.find((f) => f.id === 1015)?.code).toBe('HTTP_403')
        expect(Object.keys((await historyState(app)).failures)).toHaveLength(bad.length + 1)
      } finally {
        allBroken = null
        usersBroken = null
        onChangelog = null
        for (const id of [1001, 1005, 1009, 1013, 1015, 1017, 1021, 1023, 1025, 1027, 1029]) {
          brokenChangelogs.delete(id)
        }
        await updateState(app, (s) => ({ ...s, retry: [], failures: {} }))
      }
    },
  )

  it.each([
    ['пять сделок подряд в начале прохода', [1050, 1049, 1048, 1047, 1046], '2026-07-0'],
    [
      'пять разрозненных сделок, на повторе встающих подряд',
      [1049, 1045, 1040, 1035, 1030],
      '2026-07-1',
    ],
  ] as const)(
    'Pipedrive жив, но не отвечает на changelog отдельных сделок (%s) — проверочный запрос проходит, попытки засчитываются, проход идёт дальше; через HISTORY_MAX_ATTEMPTS ночей эти сделки в отказах, остальные записаны',
    async (_name, bad, days) => {
      await owner
        .deleteFrom('pipedrive_cursor')
        .where('entity', '=', HISTORY_STATE_ENTITY)
        .execute()
      for (const id of bad) brokenChangelogs.set(id, 'timeout')
      const night = (n: number) => () => new Date(`${days}${n}T09:00:00Z`)
      let lastGood: number | null = null
      try {
        for (let n = 1; n <= HISTORY_MAX_ATTEMPTS; n++) {
          changelogRequests.length = 0
          checkRequests.length = 0
          usersRequests = 0
          const run = await runHistory(options({ now: night(n) }))
          expect(run.status).toBe('done')
          expect(run.failed.map((f) => f.id).sort()).toEqual([...bad].sort())
          const state = await historyState(app)
          expect(state.complete).toBe(true)
          expect(state.failures).toEqual(
            Object.fromEntries(bad.map((id) => [String(id), { code: 'PD_TIMEOUT', attempts: n }])),
          )
          expect(state.done).toBe(state.total - bad.length)
          if (n === 1) {
            // Первая ночь — весь проход: остальные сделки записаны. Серия в самом начале первого
            // запуска (живой сделки ещё нет) проверяется через GET /v1/users.
            expect(changelogRequests).toHaveLength(50)
            expect(checkRequests).toEqual([])
            expect(usersRequests).toBe(bad[0] === 1050 ? 2 : 1)
            // Дальше проверка — changelog последней живой сделки; она удалена в Pipedrive (404) —
            // метод всё равно ответил.
            lastGood = state.lastGoodDeal
            expect(lastGood).not.toBeNull()
            if (lastGood !== null) brokenChangelogs.set(lastGood, 'http-404')
          } else {
            expect(checkRequests).toEqual([lastGood])
            expect(usersRequests).toBe(1)
          }
        }
        changelogRequests.length = 0
        const after = await runHistory(options({ now: night(HISTORY_MAX_ATTEMPTS + 1) }))
        expect(after.status).toBe('done')
        expect(changelogRequests).toEqual([])
      } finally {
        for (const id of bad) brokenChangelogs.delete(id)
        if (lastGood !== null) brokenChangelogs.delete(lastGood)
        await updateState(app, (s) => ({ ...s, retry: [], failures: {} }))
      }
    },
  )

  it.each([
    ['502', 'http-502', 'HTTP_502'],
    ['таймаут', 'timeout', 'PD_TIMEOUT'],
  ] as const)(
    'GET /users жив, а changelog всех сделок не отвечает (%s) — проверка бьёт в changelog живой сделки, запуск обрывается без попыток; следующей ночью всё записано',
    async (_name, kind, code) => {
      const queued = [1001, 1003, 1005, 1007, 1009, 1011]
      await updateState(app, (s) => ({
        ...s,
        complete: true,
        retry: queued,
        inFlight: null,
        failures: {},
        lastGoodDeal: 1013,
      }))
      allBroken = kind
      const night = (n: number) => () => new Date(`2026-06-0${n}T09:00:00Z`)
      try {
        changelogRequests.length = 0
        checkRequests.length = 0
        usersRequests = 0
        const failure = await runHistory(options({ now: night(1) })).catch((e: unknown) => e)
        expect(failure).toBeInstanceOf(PipedriveNotResponding)
        expect(changelogRequests).toEqual(queued.slice(0, HISTORY_FAILURE_STREAK))
        expect(checkRequests).toEqual([1013])
        // GET /users — только в начале запуска: он жив, но проверка его не спрашивает.
        expect(usersRequests).toBe(1)
        const down = await historyState(app)
        expect(down.retry).toEqual(queued)
        expect(down.failures).toEqual({})
        expect(down.lastRun).toMatchObject({ status: 'error', failed: 0 })
        expect(String(failure)).toContain(code)

        allBroken = null
        changelogRequests.length = 0
        const up = await runHistory(options({ now: night(2) }))
        expect(up.status).toBe('done')
        expect(up.failed).toEqual([])
        expect(changelogRequests).toEqual(queued)
        expect(await historyState(app)).toMatchObject({
          retry: [],
          failures: {},
          lastGoodDeal: 1011,
        })
      } finally {
        allBroken = null
        await updateState(app, (s) => ({ ...s, retry: [], failures: {} }))
      }
    },
  )

  it('обрыв запуска по сети до Pipedrive не засчитывает попытку сделке в работе: она первая в очереди, пока сеть не вернётся', async () => {
    const d3 = await linked(alpi, 'deal', 1003)
    await updateState(app, (s) => ({
      ...s,
      complete: true,
      retry: [],
      inFlight: null,
      failures: {},
    }))
    changelogs.set(1003, [
      { field_key: 'value', old_value: '30', new_value: '44', time: '2025-04-20 12:00:00' },
    ])
    // fetch до Pipedrive не доходит — только для 1030.
    onChangelog = async (id) => {
      if (id === 1030) throw new TypeError('fetch failed')
    }
    const day = (n: number) => () => new Date(`2026-11-0${n}T09:00:00Z`)
    try {
      expect(await queueDealHistory(app, [1030, 1003])).toBe(2)
      for (let n = 1; n <= HISTORY_MAX_ATTEMPTS + 1; n++) {
        changelogRequests.length = 0
        await expect(runHistory(options({ now: day(n + 3) }))).rejects.toThrow(
          'Pipedrive недоступен',
        )
        expect(changelogRequests).toEqual([1030])
        const state = await historyState(app)
        expect(state.failures).toEqual({})
        expect(state.inFlight).toBeNull()
        expect(state.retry).toEqual([1030, 1003])
      }
      // Сеть вернулась: обе сделки записаны.
      onChangelog = null
      changelogRequests.length = 0
      const after = await runHistory(options({ now: day(9) }))
      expect(after.status).toBe('done')
      expect(after.failed).toEqual([])
      expect(changelogRequests).toEqual([1030, 1003])
      expect((await historyOf(d3)).some((r) => r.source === 'pipedrive' && r.after === 44)).toBe(
        true,
      )
    } finally {
      onChangelog = null
    }
  })

  it('неожиданная ошибка между сделками — попытка сделке в работе; после HISTORY_MAX_ATTEMPTS она не ставится в начало очереди', async () => {
    // Чтение списка проектов зеркала перед сделкой падает, как только запрошен первый changelog.
    let failProjects = false
    const flaky = app.withPlugin({
      transformQuery({ node }) {
        if (
          failProjects &&
          node.kind === 'SelectQueryNode' &&
          JSON.stringify(node).includes('"name":"project"')
        ) {
          throw new Error('сбой чтения проектов')
        }
        return node
      },
      async transformResult({ result }) {
        return result
      },
    })
    await updateState(app, (s) => ({
      ...s,
      complete: true,
      retry: [1003],
      inFlight: null,
      failures: { '1005': { code: 'ERROR', attempts: HISTORY_MAX_ATTEMPTS - 1 } },
    }))
    onChangelog = async () => {
      failProjects = true
    }
    try {
      changelogRequests.length = 0
      await expect(
        runHistory(options({ db: flaky, now: () => new Date('2026-11-20T09:00:00Z') })),
      ).rejects.toThrow('сбой чтения проектов')
      expect(changelogRequests.at(-1)).toBe(1003)
      const state = await historyState(app)
      expect(state.failures['1005']).toEqual({ code: 'ERROR', attempts: HISTORY_MAX_ATTEMPTS })
      expect(state.retry).not.toContain(1005)
      expect(state.inFlight).toBeNull()
    } finally {
      onChangelog = null
      await updateState(app, (s) => ({ ...s, retry: [], failures: {} }))
    }
  })

  it('проект вышел из зеркала во время запуска — его сделки больше не пишутся, функция отказывает', async () => {
    const before = { history: await historyOf(dealA), entries: await stageEntries(dealA) }
    changelogs.set(1001, [
      { field_key: 'stage_id', old_value: 11, new_value: 12, time: '2025-05-01 10:00:00' },
    ])
    const mirror = (on: boolean) =>
      owner.updateTable('project').set({ pipedrive_mirror: on }).where('id', '=', alpi).execute()
    // Переход (тикет 22): проект ALPI выходит из зеркала, пока задача читает changelog 1001.
    onChangelog = async (id) => {
      if (id === 1001) await mirror(false)
    }
    try {
      expect(await queueDealHistory(app, [1001, 1003])).toBe(2)
      changelogRequests.length = 0
      const result = await runHistory(options({ now: () => new Date('2026-12-30T09:00:00Z') }))
      expect(result.failed).toEqual([{ entity: 'deal', id: 1001, code: 'DB_42501' }])
      // 1003 — тоже сделка ALPI: копии в зеркале нет, changelog не запрашивается.
      expect(result.deals).toEqual({ no_copy: 1 })
      expect(changelogRequests).toEqual([1001])
      expect(await historyOf(dealA)).toEqual(before.history)
      expect(await stageEntries(dealA)).toEqual(before.entries)
    } finally {
      onChangelog = null
      await mirror(true)
      await owner
        .deleteFrom('pipedrive_cursor')
        .where('entity', '=', HISTORY_STATE_ENTITY)
        .execute()
    }
  })

  it('changelog — не больше 100 страниц (ровно 100 — не обрезан); автор по email без учёта регистра', async () => {
    const pages = (n: number) =>
      ({
        async *getAllCursor() {
          for (let i = 0; i < n; i++) {
            yield [
              { field_key: 'title', old_value: 'а', new_value: 'б', time: '2025-01-01 00:00:00' },
            ]
          }
        },
      }) as unknown as Parameters<typeof fetchChangelog>[0]
    expect(await fetchChangelog(pages(100), 1)).toMatchObject({ truncated: false, bad: 0 })
    const over = await fetchChangelog(pages(101), 1)
    expect(over.truncated).toBe(true)
    expect(over.entries).toHaveLength(100)

    const id = randomUUID()
    await owner
      .insertInto('user')
      .values({ id, name: 'Автор', email: 'Avtor.Mixed@Example.test' })
      .execute()
    let email = 'avtor.mixed@example.test'
    const client = {
      get: async () => [{ id: 777, email, name: 'Автор', active_flag: true }],
    } as unknown as PipedriveClient
    expect((await syncedUsers(app, client)).get(777)?.userId).toBe(id)

    // Email сменили в CRM (тикет crm-build/31): автора находит прежняя связь.
    const { id: linkProject } = await owner
      .selectFrom('project')
      .select('id')
      .limit(1)
      .executeTakeFirstOrThrow()
    await owner
      .insertInto('external_link')
      .values({
        project_id: linkProject,
        source: 'pipedrive',
        entity_type: 'user',
        external_id: '777',
        entity_id: id,
        source_email: email,
      })
      .execute()
    await owner
      .updateTable('user')
      .set({ email: 'avtor-new@example.test' })
      .where('id', '=', id)
      .execute()
    expect((await syncedUsers(app, client)).get(777)?.userId).toBe(id)
    // Освободившийся email — у другого человека: автор прежний.
    const other = { id: randomUUID(), name: 'Інший', email }
    await owner.insertInto('user').values(other).execute()
    expect((await syncedUsers(app, client)).get(777)?.userId).toBe(id)
    // Email сменили в Pipedrive: на этом месте может быть уже другой человек.
    email = 'novyi@example.test'
    expect((await syncedUsers(app, client)).has(777)).toBe(false)
    // Он же у связанной учётной записи — тот же человек.
    email = 'avtor-new@example.test'
    expect((await syncedUsers(app, client)).get(777)?.userId).toBe(id)
  })
})

describe('функции истории Pipedrive в базе (миграция 0061)', () => {
  const replaceHistory = (trx: Kysely<Database>, dealId: string, rows: unknown[]) =>
    sql`select pipedrive_replace_deal_history(${dealId}::uuid, ${JSON.stringify(rows)}::jsonb)`.execute(
      trx,
    )
  const replaceEntries = (trx: Kysely<Database>, dealId: string, entries: unknown[]) =>
    sql`select pipedrive_replace_stage_entries(${dealId}::uuid, ${JSON.stringify(entries)}::jsonb)`.execute(
      trx,
    )
  const counts = async (dealId: string) => ({
    history: (await historyOf(dealId)).length,
    entries: (await stageEntries(dealId)).length,
  })
  const historyRow = {
    occurred_at: '2025-01-01T00:00:00Z',
    actor_id: null,
    field: 'title',
    before: 'а',
    after: 'б',
  }

  it('сделка другого проекта: вызов в контексте проекта B с id сделки проекта A — ошибка без изменений', async () => {
    const dealA = await linked(alpi, 'deal', 1001)
    const before = await counts(dealA)
    await expect(
      withSyncProject(app, franch, (trx) => replaceHistory(trx, dealA, [historyRow])),
    ).rejects.toThrow(/не связана с Pipedrive в текущем проекте/)
    await expect(
      withSyncProject(app, franch, (trx) => replaceEntries(trx, dealA, [])),
    ).rejects.toThrow(/не связана с Pipedrive в текущем проекте/)
    expect(await counts(dealA)).toEqual(before)
  })

  it('без флага синхронизации и с описанием операции истории — ошибка; без проекта — ошибка', async () => {
    const dealA = await linked(alpi, 'deal', 1001)
    const before = await counts(dealA)
    await expect(withProject(app, alpi, (trx) => replaceHistory(trx, dealA, []))).rejects.toThrow(
      /только в транзакции синхронизации/,
    )
    await expect(withProject(app, alpi, (trx) => replaceEntries(trx, dealA, []))).rejects.toThrow(
      /только в транзакции синхронизации/,
    )
    await expect(
      withSyncProject(app, alpi, async (trx) => {
        await sql`select set_config('app.history_operation', ${JSON.stringify({ id: randomUUID(), kind: 'bulk' })}, true)`.execute(
          trx,
        )
        return replaceHistory(trx, dealA, [])
      }),
    ).rejects.toThrow(/не операция истории/)
    await expect(
      app.transaction().execute(async (trx) => {
        await sql`select set_config('app.sync_source', 'pipedrive', true)`.execute(trx)
        return replaceHistory(trx, dealA, [])
      }),
    ).rejects.toThrow(/проект не выставлен/)
    // Проект вне зеркала (после перехода) — обе функции отказывают.
    const mirror = (on: boolean) =>
      owner.updateTable('project').set({ pipedrive_mirror: on }).where('id', '=', alpi).execute()
    await mirror(false)
    try {
      await expect(
        withSyncProject(app, alpi, (trx) => replaceHistory(trx, dealA, [])),
      ).rejects.toThrow(/не в зеркале Pipedrive/)
      await expect(
        withSyncProject(app, alpi, (trx) => replaceEntries(trx, dealA, [])),
      ).rejects.toThrow(/не в зеркале Pipedrive/)
    } finally {
      await mirror(true)
    }
    expect(await counts(dealA)).toEqual(before)
  })

  it('автор — не участник проекта, больше предела строк, этап чужого проекта — ошибка без изменений', async () => {
    const dealA = await linked(alpi, 'deal', 1001)
    const before = await counts(dealA)
    const stranger = randomUUID()
    await owner
      .insertInto('user')
      .values({ id: stranger, name: 'Чужий', email: 'chuzhyi@example.test' })
      .execute()
    await expect(
      withSyncProject(app, alpi, (trx) =>
        replaceHistory(trx, dealA, [{ ...historyRow, actor_id: stranger }]),
      ),
    ).rejects.toThrow(/не участник текущего проекта/)
    await expect(
      withSyncProject(app, alpi, (trx) =>
        replaceHistory(
          trx,
          dealA,
          Array.from({ length: HISTORY_MAX_ROWS + 1 }, () => historyRow),
        ),
      ),
    ).rejects.toThrow(/больше 10000 строк/)
    const franchStage = await linked(franch, 'stage', 21)
    await expect(
      withSyncProject(app, alpi, (trx) =>
        replaceEntries(trx, dealA, [{ stage_id: franchStage, entered_at: '2025-01-01T00:00:00Z' }]),
      ),
    ).rejects.toThrow(/deal_stage_entry_stage_fkey/)
    expect(await counts(dealA)).toEqual(before)
  })

  it('роль приложения не может удалить строку change_log, вставить строку Pipedrive и вход в этап', async () => {
    const dealA = await linked(alpi, 'deal', 1001)
    const before = await counts(dealA)
    await expect(
      withProject(app, alpi, (trx) =>
        trx.deleteFrom('change_log').where('entity_id', '=', dealA).execute(),
      ),
    ).rejects.toThrow(/permission denied/)
    await expect(
      withProject(app, alpi, (trx) =>
        sql`insert into change_log (project_id, entity_type, entity_id, field, source)
          values (${alpi}, 'deal', ${dealA}, 'title', 'pipedrive')`.execute(trx),
      ),
    ).rejects.toThrow(/permission denied/)
    const stage = await linked(alpi, 'stage', 12)
    await expect(
      withProject(app, alpi, (trx) =>
        trx
          .insertInto('deal_stage_entry')
          .values({ project_id: alpi, deal_id: dealA, stage_id: stage, entered_at: '2025-01-01' })
          .execute(),
      ),
    ).rejects.toThrow(/permission denied/)
    // Своя строка CRM пишется по-прежнему (без столбца source).
    await withProject(app, alpi, (trx) =>
      trx
        .insertInto('change_log')
        .values({
          project_id: alpi,
          entity_type: 'deal',
          entity_id: dealA,
          field: 'title',
          before: JSON.stringify('а'),
          after: JSON.stringify('б'),
        })
        .execute(),
    )
    expect(await counts(dealA)).toEqual({ ...before, history: before.history + 1 })
  })
})
